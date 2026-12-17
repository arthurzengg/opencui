/** A family of tools the context manifest can name as available. */
export type ToolFamily =
  | "opencode"
  | "shell"
  | "lsp"
  | "omo"
  | "semantic"
  | "external"

/**
 * Discover the tool families the host expects to be available given the
 * active config mode. In `isolated` mode opencode only sees its built-ins
 * (shell + LSP + the opencode catchall). In `user` mode any installed
 * plugin's tools are *potentially* available — we can't enumerate them
 * pre-flight, so we surface a generic "plugins active" hint.
 */
export function expectedToolFamilies(
  configMode: "isolated" | "user",
): ToolFamily[] {
  if (configMode === "isolated") return ["opencode", "shell", "lsp"]
  return ["opencode", "shell", "lsp", "omo", "semantic"]
}
