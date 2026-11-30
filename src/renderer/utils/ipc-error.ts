/**
 * A main-process error as the user should read it: its message is written
 * for them, but Electron prefixes it with "Error invoking remote method …",
 * and the error's class name follows.
 */
export function userMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^(?:\w*Error):\s*/, '');
}
