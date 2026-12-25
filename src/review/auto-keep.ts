import * as vscode from "vscode"

const SETTING = "review.autoKeep"
/** The setting as a configuration change names it. */
export const AUTO_KEEP = `opencui.${SETTING}`

/** Whether what opencode changes is kept with no review (#872). */
export function autoKeep(): boolean {
  return vscode.workspace.getConfiguration("opencui").get<boolean>(SETTING) === true
}
