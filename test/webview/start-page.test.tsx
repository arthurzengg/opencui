import { readFileSync } from "node:fs"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render } from "@testing-library/react"
import App from "../../webview/src/App"
import { StartPage, startLineIndex, startLines } from "../../webview/src/components/StartPage"
import type { ChatMessage } from "../../webview/src/protocol"
import { fakeAnimations } from "./fake-animations"
import { post } from "./host-messages"

const css = readFileSync(path.resolve(__dirname, "../../webview/src/styles.css"), "utf8")
const plain = css.replace(/\/\*[\s\S]*?\*\//g, "")
const manifest = JSON.parse(readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const COUNT = startLines("Ctrl").length
/** A conversation id that shows the line at `index`. */
function idShowing(index: number): string {
  for (let i = 0; i < 1000; i++) if (startLineIndex(`c${i}`, COUNT) === index) return `c${i}`
  throw new Error(`no id found for line ${index}`)
}
const lineText = (container: HTMLElement) => container.querySelector(".start-line")?.textContent
const SAVED: ChatMessage[] = [{ id: "u1", role: "user", blocks: [{ type: "text", text: "Where is the stream set up?" }] }]
const list = (activeID: string) => ({
  type: "conversations" as const,
  conversations: [
    { id: "new", title: "New conversation", updatedAt: 2 },
    { id: "saved", title: "Stream setup", updatedAt: 1 },
  ],
  activeID,
})

// A new conversation shows the panel's mark, its name and one line about what
// the panel does, until its first message (#858).
describe("the start page of a new conversation", () => {
  it("shows once the host has restored an empty conversation, and leaves with the first message", async () => {
    const { container } = render(<App />)
    // The list names the open conversation before its transcript arrives: a
    // saved conversation has no messages yet at that moment either.
    await post(list("new"))
    expect(container.querySelector(".start-page")).toBeNull()

    await post({ type: "restore", conversationID: "new", messages: [] })
    expect(container.querySelector(".start-name")?.textContent).toBe("OpenCUI")
    expect(lineText(container)).toBeTruthy()

    await post({ type: "userMessage", id: "u1", text: "hello" })
    expect(container.querySelector(".start-page")).toBeNull()
  })

  it("keeps its own line until the next conversation's transcript arrives", async () => {
    const empty = idShowing(0)
    const other = idShowing(1)
    const { container } = render(<App />)
    await post({ type: "restore", conversationID: empty, messages: [] })
    const line = lineText(container)

    await post(list(other))
    expect(lineText(container)).toBe(line)

    await post({ type: "restore", conversationID: other, messages: SAVED })
    expect(container.querySelector(".start-page")).toBeNull()
  })

  // The stylesheet shows the page through this selector. Run against the real
  // panel, it also fails if the composer loses its placeholder or stops being
  // the scroller's earlier sibling.
  it("is shown by the stylesheet while the composer is empty and no header popover is open", async () => {
    const shown = css.match(/^(\.promptbox--top:has\(textarea:placeholder-shown\) ~ \.messages \.start-page:not\(\.is-covered\)) \{\n {2}opacity: 1;\n {2}visibility: visible;/m)?.[1]
    expect(shown).toBeTruthy()
    const atRest = css.match(/^\.start-page \{\n((?: {2}[^\n]*\n)*)\}/m)?.[1] ?? ""
    expect(atRest).toMatch(/^ {2}opacity: 0;$/m)
    expect(atRest).toMatch(/^ {2}visibility: hidden;$/m)
    expect(atRest).toMatch(/^ {2}pointer-events: none;$/m)

    const { container } = render(<App />)
    await post(list("new"), { type: "restore", conversationID: "new", messages: [] })
    expect(container.querySelector(shown!)).not.toBeNull()

    const textarea = container.querySelector(".promptbox--top textarea") as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: "h" } })
    expect(container.querySelector(".start-page")).not.toBeNull()
    expect(container.querySelector(shown!)).toBeNull()
    fireEvent.change(textarea, { target: { value: "" } })
    expect(container.querySelector(shown!)).not.toBeNull()

    fireEvent.click(container.querySelector('button[aria-label="Chat history"]')!)
    expect(container.querySelector(".history-popover")).not.toBeNull()
    expect(container.querySelector(shown!)).toBeNull()
  })

  // #857: a :has() on the app or the scroller is matched against the whole
  // transcript. Each of the page's sits on the composer an empty conversation
  // has, and looks no further than its textarea.
  it("never asks the stylesheet to search the transcript", () => {
    const selectors = [...plain.matchAll(/^([^\n{}@]*\.start-[^\n{}]*)[,{]\s*$/gm)].map((m) => m[1]!.trim())
    expect(selectors.length).toBeGreaterThan(5)
    const asking = selectors.filter((s) => s.includes(":has("))
    expect(asking.length).toBeGreaterThan(2)
    for (const selector of asking) {
      expect(selector).toMatch(/^\.promptbox--top(?::has\(textarea:[a-z-]+\)|:not\(:has\(textarea:[a-z-]+\)\)) ~ /)
      expect(selector.match(/:has\(/g)).toHaveLength(1)
    }
  })

  // #860: the block is the cursor. While the composer has it, the mark shows
  // the block's outline.
  it("gives the block's place to its outline while the composer has the cursor", async () => {
    const away = plain.match(/^(\.promptbox--top:has\(textarea:focus\) ~ \.messages \.start-mark-block) \{\n((?: *[^\n]*\n)*?)\}/m)
    const outline = plain.match(/^(\.promptbox--top:has\(textarea:focus\) ~ \.messages \.start-mark-ghost) \{\n {2}opacity: 1;/m)?.[1]
    expect(outline).toBeTruthy()
    // The arrival animates the block's opacity, and an animation outranks a
    // plain declaration. Switching the animation off instead would start it
    // again each time the cursor leaves.
    expect(away?.[2]).toMatch(/^ {2}opacity: 0 !important;$/m)
    expect(away?.[2]).not.toMatch(/animation/)

    const { container } = render(<App />)
    await post(list("new"), { type: "restore", conversationID: "new", messages: [] })
    expect(container.querySelector(away![1]!)).toBeNull()
    expect(container.querySelector(outline!)).toBeNull()

    const textarea = container.querySelector(".promptbox--top textarea") as HTMLTextAreaElement
    textarea.focus()
    expect(container.querySelector(away![1]!)).not.toBeNull()
    expect(container.querySelector(outline!)).not.toBeNull()
    textarea.blur()
    expect(container.querySelector(outline!)).toBeNull()
  })

  // #860. jsdom has no animations, so here the cursor moves with nothing in
  // the air, as it does in a panel that asks for reduced motion.
  it("takes one click, on the mark, which puts the cursor in the composer", async () => {
    const hit = plain.match(/^\.start-mark-hit \{\n((?: *[^\n]*\n)*?)\}/m)?.[1] ?? ""
    expect(hit).toMatch(/^ {2}pointer-events: auto;$/m)
    // The block leaves the mark at once: what travels starts where it stood.
    const leaving = plain.match(/^\.start-mark-hit\.is-handing \.start-mark-block \{\n((?: *[^\n]*\n)*?)\}/m)?.[1] ?? ""
    expect(leaving).toMatch(/^ {2}opacity: 0 !important;$/m)
    expect(leaving).toMatch(/^ {2}transition: none;$/m)

    const { container } = render(<App />)
    await post(list("new"), { type: "restore", conversationID: "new", messages: [] })
    const mark = container.querySelector(".start-mark-hit") as HTMLElement
    const textarea = container.querySelector(".promptbox--top textarea") as HTMLTextAreaElement
    // The mark is no stop for the keyboard: its one job is to send the cursor on.
    expect(mark.getAttribute("aria-hidden")).toBe("true")
    expect(container.querySelectorAll(".start-page [tabindex], .start-page button, .start-page a")).toHaveLength(0)

    fireEvent.mouseDown(mark, { button: 2 })
    expect(document.activeElement).not.toBe(textarea)
    // The press is cancelled: left alone it takes the cursor away again.
    expect(fireEvent.mouseDown(mark, { button: 0 })).toBe(false)
    expect(document.activeElement).toBe(textarea)
  })

  // The owner's call (#860): the block flies for a press in the composer as
  // it does for one on the mark. Animations are faked here so that a flight
  // is something to see: a layer in the air.
  describe("a press in the composer itself", () => {
    const inTheAir = () => document.querySelectorAll(".start-flight").length
    let animations: ReturnType<typeof fakeAnimations>
    beforeEach(() => {
      animations = fakeAnimations()
    })
    afterEach(() => {
      // Losing the cursor ends a flight and takes its layer away.
      ;(document.activeElement as HTMLElement | null)?.blur()
      animations.remove()
    })
    const open = async () => {
      const { container } = render(<App />)
      await post(list("new"), { type: "restore", conversationID: "new", messages: [] })
      return { container, textarea: container.querySelector(".promptbox--top textarea") as HTMLTextAreaElement }
    }

    it("sends the block from the mark, with the left button only", async () => {
      const { textarea } = await open()
      fireEvent.mouseDown(textarea, { button: 2 })
      expect(inTheAir()).toBe(0)
      // Not cancelled: the press goes on to place the caret.
      expect(fireEvent.mouseDown(textarea, { button: 0 })).toBe(true)
      expect(document.activeElement).toBe(textarea)
      expect(inTheAir()).toBe(1)
    })

    it("sends nothing for a press anywhere else, or for a cursor the keyboard brings", async () => {
      const { container, textarea } = await open()
      fireEvent.mouseDown(container.querySelector(".messages")!)
      fireEvent.mouseDown(container.querySelector(".promptbox--top .promptbox-row")!)
      textarea.focus()
      expect(inTheAir()).toBe(0)
    })

    // Then the page is not on screen: nothing could be seen leaving it.
    it("sends nothing while the composer holds text or a header popover covers the page", async () => {
      const { container, textarea } = await open()
      fireEvent.change(textarea, { target: { value: "h" } })
      fireEvent.mouseDown(textarea)
      expect(inTheAir()).toBe(0)

      fireEvent.change(textarea, { target: { value: "" } })
      fireEvent.click(container.querySelector('button[aria-label="Chat history"]')!)
      expect(container.querySelector(".start-page.is-covered")).not.toBeNull()
      fireEvent.mouseDown(textarea)
      expect(inTheAir()).toBe(0)
    })
  })

  it("moves only where motion is welcome", () => {
    const moving = [...plain.matchAll(/^([^\n{}]*\.start-[^\n{}]*)\{[^{}]*\}/gm)].filter((m) => /animation(-[a-z]+)?:/.test(m[0]))
    const welcome = plain.match(/@media \(prefers-reduced-motion: no-preference\) \{\n {2}\.start-mark-frame \{\n((?: {2}[^\n]*\n|\n)*)\}/)
    expect(welcome).not.toBeNull()
    expect(moving.length).toBeGreaterThanOrEqual(5)
    for (const rule of moving) expect(welcome![0]).toContain(rule[0])
  })

  // #860: each line of the mark is drawn by one dash as long as its path. A
  // stroke that does not scale measures its dashes on the screen instead, and
  // the drawing comes out in pieces.
  it("draws the mark's lines with one dash each as it arrives", () => {
    const section = css.slice(css.indexOf("/* ===== Start page"), css.indexOf("/* ===== Glass surfaces"))
    expect(section).toMatch(/@keyframes start-draw \{\n {2}from \{ stroke-dasharray: 1 2; stroke-dashoffset: 1\.04; \}\n {2}to \{ stroke-dasharray: 1 2; stroke-dashoffset: 0; \}/)
    expect(section).not.toMatch(/^ {2}vector-effect:/m)
    const { container } = render(<StartPage conversationID="c0" covered={false} />)
    const lines = [...container.querySelectorAll(".start-mark-frame")]
    expect(lines).toHaveLength(2)
    for (const line of lines) expect(line.getAttribute("pathLength")).toBe("1")
  })
})

describe("the line a start page shows", () => {
  it("is one conversation's own, and not the same for every conversation", () => {
    const seen = new Set<number>()
    for (let i = 0; i < 300; i++) {
      const index = startLineIndex(`conversation-${i}`, COUNT)
      expect(index).toBe(startLineIndex(`conversation-${i}`, COUNT))
      seen.add(index)
    }
    expect([...seen].sort()).toEqual([...Array(COUNT).keys()])
  })

  // The two lines that name a key must say what the manifest binds.
  it.each([
    ["opencui.inlineEdit", "in the editor edits the selection in place."],
    ["opencui.chat.focus", "brings you back to this panel."],
  ])("names the key the manifest binds to %s", (command, rest) => {
    const binding = manifest.contributes.keybindings.find((k: { command: string }) => k.command === command)
    const spoken = (keys: string, mod: string) => {
      const [modifier, key, ...more] = keys.split("+")
      expect([modifier, more.length]).toEqual([mod === "⌘" ? "cmd" : "ctrl", 0])
      return `${mod}${key!.toUpperCase()} ${rest}`
    }
    const texts = (mod: string) => startLines(mod).map((line) => render(<div>{line}</div>).container.textContent)
    expect(texts("⌘")).toContain(spoken(binding.mac, "⌘"))
    expect(texts("Ctrl")).toContain(spoken(binding.win, "Ctrl"))
    expect(binding.linux).toBe(binding.win)
  })

  it("shows Cmd on a Mac and Ctrl elsewhere", () => {
    const keyLine = idShowing(startLines("?").findIndex((line) => render(<div>{line}</div>).container.textContent?.startsWith("?K")))
    const platform = vi.spyOn(window.navigator, "platform", "get")
    platform.mockReturnValue("MacIntel")
    expect(lineText(render(<StartPage conversationID={keyLine} covered={false} />).container)).toMatch(/^⌘K /)
    cleanup()
    platform.mockReturnValue("Win32")
    expect(lineText(render(<StartPage conversationID={keyLine} covered={false} />).container)).toMatch(/^CtrlK /)
  })
})
