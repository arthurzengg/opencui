import { vi } from "vitest"

// Mock the vscode module so any test importing host code that does
// `import * as vscode from "vscode"` resolves to a minimal stub. The pure
// helpers we test never call into the API surface — class field initializers
// in ChatView do, but those only run on construction (not on import).
vi.mock("vscode", () => {
  // In-memory backing for workspace.fs so write/read/delete round-trip.
  // Exposed on the stub as __fsFiles for test assertions/seeding.
  const fsFiles = new Map<string, Uint8Array>()
  class Position {
    constructor(public line: number, public character: number) {}
  }
  class Range {
    public start: Position
    public end: Position
    constructor(
      startLineOrPos: number | Position,
      startCharOrEndPos: number | Position,
      endLine?: number,
      endChar?: number,
    ) {
      if (typeof startLineOrPos === "number" && typeof startCharOrEndPos === "number") {
        this.start = new Position(startLineOrPos, startCharOrEndPos)
        this.end = new Position(endLine ?? startLineOrPos, endChar ?? startCharOrEndPos)
      } else {
        this.start = startLineOrPos as Position
        this.end = startCharOrEndPos as Position
      }
    }
    isAfter(other: { line: number; character: number } | Range) {
      const o = "start" in other ? other.start : other
      if (this.start.line !== o.line) return this.start.line > o.line
      return this.start.character > o.character
    }
  }
  class Uri {
    // Left undefined when there is none, so a URI still equals one built
    // without it.
    private queryText?: string
    private constructor(public scheme: string, public fsPath: string, query?: string) {
      if (query) this.queryText = query
    }
    get path() { return this.fsPath }
    get query() { return this.queryText ?? "" }
    static file(p: string) { return new Uri("file", p) }
    static from(parts: { scheme: string; path?: string; query?: string }) {
      return new Uri(parts.scheme, parts.path ?? "", parts.query)
    }
    static joinPath(uri: Uri, ...parts: string[]) {
      return new Uri(uri.scheme, [uri.fsPath, ...parts].join("/"))
    }
    // The inverse of toString for a value this stub produced. Nothing is
    // encoded here, so only a URI that is not a file is read as having a
    // query: a file's path may hold a question mark.
    static parse(value: string) {
      const match = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(value)
      if (!match) return new Uri("untitled", value)
      const cut = match[1] === "file" ? -1 : match[2]!.indexOf("?")
      return cut < 0 ? new Uri(match[1]!, match[2]!) : new Uri(match[1]!, match[2]!.slice(0, cut), match[2]!.slice(cut + 1))
    }
    toString() { return `${this.scheme}://${this.fsPath}${this.queryText ? `?${this.queryText}` : ""}` }
  }
  class Selection extends Range {
    constructor(public anchor: Position, public active: Position) { super(anchor, active) }
    get isEmpty() { return this.start.line === this.end.line && this.start.character === this.end.character }
  }
  class FileSystemError extends Error {
    constructor(public code: string) { super(code) }
    static FileNotFound() { return new FileSystemError("FileNotFound") }
  }
  class WorkspaceEdit {
    private edits: Array<{ uri: Uri; range: Range; text: string }> = []
    replace(uri: Uri, range: Range, text: string) { this.edits.push({ uri, range, text }) }
    insert(uri: Uri, position: Position, text: string) {
      this.edits.push({ uri, range: new Range(position, position), text })
    }
    size() { return this.edits.length }
  }
  class MarkdownString {
    public value = ""
    public isTrusted = false
    public supportThemeIcons = false
    appendMarkdown(s: string) { this.value += s; return this }
    appendCodeblock(c: string, _l?: string) { this.value += `\n\`\`\`\n${c}\n\`\`\``; return this }
  }
  class ThemeColor {
    constructor(public id: string) {}
  }
  class Hover {
    constructor(public contents: MarkdownString) {}
  }
  class CodeLens {
    constructor(public range: Range, public command?: unknown) {}
  }
  class EventEmitter<T> {
    private listeners: Array<(e: T) => void> = []
    event = (l: (e: T) => void) => {
      this.listeners.push(l)
      return { dispose: () => { this.listeners = this.listeners.filter((x) => x !== l) } }
    }
    fire(value: T) { for (const l of this.listeners) l(value) }
    dispose() { this.listeners = [] }
  }
  const stub = {
    Position,
    Range,
    Selection,
    Uri,
    WorkspaceEdit,
    MarkdownString,
    ThemeColor,
    Hover,
    CodeLens,
    EventEmitter,
    DecorationRangeBehavior: { ClosedClosed: 0, OpenOpen: 1, OpenClosed: 2, ClosedOpen: 3 },
    OverviewRulerLane: { Left: 1, Center: 2, Right: 4, Full: 7 },
    TextEditorRevealType: { Default: 0, InCenterIfOutsideViewport: 2 },
    ViewColumn: { One: 1, Two: 2, Three: 3 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    QuickPickItemKind: { Separator: -1, Default: 0 },
    ProgressLocation: { SourceControl: 1, Window: 10, Notification: 15 },
    env: {
      clipboard: { writeText: vi.fn(), readText: vi.fn() },
      openExternal: vi.fn(),
    },
    workspace: {
      workspaceFolders: [{ uri: Uri.file("/workspace") }],
      textDocuments: [],
      getConfiguration: vi.fn(() => ({ get: vi.fn() })),
      openTextDocument: vi.fn(),
      applyEdit: vi.fn().mockResolvedValue(true),
      findFiles: vi.fn().mockResolvedValue([]),
      createFileSystemWatcher: vi.fn(() => ({
        onDidCreate: vi.fn(() => ({ dispose: vi.fn() })),
        onDidDelete: vi.fn(() => ({ dispose: vi.fn() })),
        onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
        dispose: vi.fn(),
      })),
      asRelativePath: vi.fn((uri: Uri | string) => {
        const fsPath = typeof uri === "string" ? uri : uri.fsPath
        return fsPath.replace(/^\/workspace\//, "").replace(/^\/workspace$/, "")
      }),
      fs: {
        stat: vi.fn().mockResolvedValue({}),
        // Map-backed so writeFile/readFile round-trip (attachment-store
        // tests). Unknown paths keep the legacy empty-buffer default;
        // per-test mockResolvedValueOnce overrides still win.
        readFile: vi.fn(async (uri: Uri) => fsFiles.get(uri.toString()) ?? new Uint8Array()),
        writeFile: vi.fn(async (uri: Uri, content: Uint8Array) => {
          fsFiles.set(uri.toString(), content)
        }),
        rename: vi.fn(async (source: Uri, target: Uri, options?: { overwrite?: boolean }) => {
          const bytes = fsFiles.get(source.toString())
          if (!bytes) throw new Error(`missing source ${source.toString()}`)
          if (fsFiles.has(target.toString()) && options?.overwrite === false) {
            throw new Error(`target exists ${target.toString()}`)
          }
          fsFiles.set(target.toString(), bytes)
          fsFiles.delete(source.toString())
        }),
        createDirectory: vi.fn(async () => {}),
        delete: vi.fn(async (uri: Uri) => {
          fsFiles.delete(uri.toString())
        }),
        readDirectory: vi.fn(async (uri: Uri) => {
          const prefix = uri.toString().replace(/\/$/, "") + "/"
          const names = new Map<string, number>()
          for (const key of fsFiles.keys()) {
            if (!key.startsWith(prefix)) continue
            const rest = key.slice(prefix.length)
            if (rest.includes("/")) continue
            names.set(rest, 1)
          }
          return [...names.entries()]
        }),
      },
      onDidChangeTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
      onDidCloseTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
      registerTextDocumentContentProvider: vi.fn(() => ({ dispose: vi.fn() })),
      onDidSaveTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
      onDidCreateFiles: vi.fn(() => ({ dispose: vi.fn() })),
      onDidDeleteFiles: vi.fn(() => ({ dispose: vi.fn() })),
      onDidRenameFiles: vi.fn(() => ({ dispose: vi.fn() })),
      onDidChangeWorkspaceFolders: vi.fn(() => ({ dispose: vi.fn() })),
      onDidChangeConfiguration: vi.fn(() => ({ dispose: vi.fn() })),
    },
    window: {
      activeTextEditor: undefined,
      activeTerminal: undefined,
      state: { focused: true },
      visibleTextEditors: [],
      tabGroups: { all: [] as Array<{ tabs: Array<{ input?: unknown }> }> },
      createTerminal: vi.fn(() => ({ show: vi.fn(), sendText: vi.fn(), dispose: vi.fn() })),
      createTextEditorDecorationType: vi.fn(() => ({ dispose: vi.fn() })),
      createWebviewPanel: vi.fn(),
      createOutputChannel: vi.fn(() => ({
        append: vi.fn(),
        appendLine: vi.fn(),
        clear: vi.fn(),
        show: vi.fn(),
        hide: vi.fn(),
        dispose: vi.fn(),
        replace: vi.fn(),
        name: "test",
      })),
      registerWebviewViewProvider: vi.fn(),
      onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
      onDidChangeTextEditorSelection: vi.fn(() => ({ dispose: vi.fn() })),
      onDidChangeVisibleTextEditors: vi.fn(() => ({ dispose: vi.fn() })),
      showWarningMessage: vi.fn(),
      showInformationMessage: vi.fn(),
      setStatusBarMessage: vi.fn(() => ({ dispose: vi.fn() })),
      showErrorMessage: vi.fn(),
      showTextDocument: vi.fn(),
      showQuickPick: vi.fn(),
      showInputBox: vi.fn(),
      // Run the progress task immediately and return its result (the SDK call).
      withProgress: vi.fn((_opts: unknown, task: (p: unknown, t: unknown) => unknown) =>
        task({ report: vi.fn() }, { isCancellationRequested: false, onCancellationRequested: vi.fn() }),
      ),
      createStatusBarItem: vi.fn((_align?: unknown, _priority?: number) => {
        const item: Record<string, unknown> = {
          text: "",
          tooltip: undefined,
          command: undefined,
          color: undefined,
          backgroundColor: undefined,
          name: undefined,
          accessibilityInformation: undefined,
          alignment: _align,
          priority: _priority,
          shown: false,
          show: vi.fn(() => {
            item.shown = true
          }),
          hide: vi.fn(() => {
            item.shown = false
          }),
          dispose: vi.fn(),
        }
        return item
      }),
    },
    commands: {
      executeCommand: vi.fn(),
      registerCommand: vi.fn(() => ({ dispose: vi.fn() })),
    },
    languages: {
      registerCodeLensProvider: vi.fn(() => ({ dispose: vi.fn() })),
      registerHoverProvider: vi.fn(() => ({ dispose: vi.fn() })),
      getDiagnostics: vi.fn(() => [] as Array<[Uri, unknown[]]>),
    },
    __fsFiles: fsFiles,
    FileSystemError,
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    SymbolKind: {
      File: 0, Module: 1, Namespace: 2, Package: 3, Class: 4, Method: 5,
      Property: 6, Field: 7, Constructor: 8, Enum: 9, Interface: 10,
      Function: 11, Variable: 12, Constant: 13, String: 14, Number: 15,
      Boolean: 16, Array: 17, Object: 18, Key: 19, Null: 20, EnumMember: 21,
      Struct: 22, Event: 23, Operator: 24, TypeParameter: 25,
    },
  }
  return {
    default: stub,
    ...stub,
  }
})
