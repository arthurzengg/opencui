/**
 * One file of a turn's diff. Both server lines send a patch that carries the
 * whole file as context (recorded from 1.18.30, 1.19.6 and 2.4.1), so the file
 * before and after the turn can both be rebuilt from it.
 */
export type TurnFileDiff = {
  file: string
  status: "added" | "deleted" | "modified"
  patch: string
  additions: number
  deletions: number
}

/**
 * What a turn changed in the working tree, by any means: edits, overwrites,
 * shell commands, subagents. Empty outside a git repository, and files git
 * ignores are left out.
 */
export type TurnDiff = {
  /** The folder `file` is relative to. It is the git root, not the workspace. */
  root: string
  files: TurnFileDiff[]
}

type Loose = { file?: unknown; patch?: unknown; status?: unknown; additions?: unknown; deletions?: unknown; more?: unknown }

/** Keeps the entries that can stand for a whole file: named, with a status, and not cut short. */
export function turnFiles(list: readonly unknown[] | undefined): TurnFileDiff[] {
  const out: TurnFileDiff[] = []
  for (const item of list ?? []) {
    const { file, patch, status, additions, deletions, more } = (item ?? {}) as Loose
    if (typeof file !== "string" || typeof patch !== "string") continue
    if (status !== "added" && status !== "deleted" && status !== "modified") continue
    // A 2.x server marks a patch it truncated; a cut patch is not the file.
    if (more) continue
    out.push({ file, status, patch, additions: Number(additions) || 0, deletions: Number(deletions) || 0 })
  }
  return out
}
