/**
 * What a server says about a turn it could not run, made fit to show under
 * the prompt (#831).
 */

/** A thrown error as a server passes it on: its class name, then its stack. */
export function carriesStack(message: string): boolean {
  return /\n\s+at\s/.test(message)
}

/** The first line of a server's error, without the class name it may lead with. */
export function sessionErrorText(message: string): string {
  const line = (message.split("\n")[0] ?? "").trim()
  return line.replace(/^[A-Za-z]*Error:\s+(?=\S)/, "")
}

/**
 * A 1.x server answers a model it does not list with other models' names
 * ("Did you mean: ..."), which reads as if the name had been mistyped. The
 * choice was saved while the model was there, so this says that it no longer
 * is. Only when the server's own words name the model and the list is known.
 */
export function unlistedModelNote(
  said: string,
  chosen: { modelProviderID?: string; modelID?: string },
  listed: ReadonlyArray<{ providerID: string; modelID: string }> | undefined,
): string | undefined {
  const { modelProviderID, modelID } = chosen
  if (!modelProviderID || !modelID || !listed?.length) return undefined
  if (!said.includes(modelID)) return undefined
  if (listed.some((model) => model.providerID === modelProviderID && model.modelID === modelID)) return undefined
  return `${modelProviderID}/${modelID} is not available on this opencode server. Pick another model and send again.`
}
