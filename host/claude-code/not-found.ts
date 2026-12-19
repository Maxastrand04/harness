import { messageOf } from "../../engine/message.ts";

/**
 * Tell a missing file or command from any other failure of the mod interface,
 * which has no error class for it. Call it on what `$.fs` or `$.process` threw.
 *
 * @param error The caught value.
 * @returns `true` when the file or command does not exist.
 */
export function isNotFound(error: unknown): boolean {
  return messageOf(error).includes("ENOENT");
}
