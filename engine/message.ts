/**
 * Read the message out of whatever a `catch` caught, for putting it into text for the user.
 *
 * @param error The caught value, which may not be an `Error`.
 * @returns The error's message, or the value as text.
 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
