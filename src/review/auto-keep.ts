import * as vscode from "vscode"

const SETTING = "review.autoKeep"
/** The setting as a configuration change names it. */
export const AUTO_KEEP = `opencui.${SETTING}`
export const AUTO_KEEP_ON = "opencui.review.autoKeepOn"
export const AUTO_KEEP_OFF = "opencui.review.autoKeepOff"

/** Whether what opencode changes is kept with no review (#872). */
export function autoKeep(): boolean {
  return vscode.workspace.getConfiguration("opencui").get<boolean>(SETTING) === true
}

/**
 * Flips the setting from a command. Where the workspace sets it the
 * workspace's value is the one that counts, so that is the one flipped;
 * anywhere else it is the user's.
 */
export async function setAutoKeep(on: boolean): Promise<void> {
  const config = vscode.workspace.getConfiguration("opencui")
  const inWorkspace = config.inspect<boolean>(SETTING)?.workspaceValue !== undefined
  await config.update(SETTING, on, inWorkspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global)
  vscode.window.setStatusBarMessage(
    on ? "OpenCode Panel: Auto keep is on, changes are kept without a review." : "OpenCode Panel: Auto keep is off, the review starts with your next prompt.",
    4000,
  )
}
