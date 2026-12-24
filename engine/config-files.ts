import { MissingFileError } from "../host/errors/missing-file.ts";
import type { Host } from "../host/host.ts";
import { checkGlobal } from "./config-checks.ts";
import type { Check } from "./config-checks.ts";
import type { ConfigProblem, ConfigProblemKind } from "./config.ts";
import { messageOf } from "./message.ts";

export async function globalConfigPath(host: Host): Promise<string> {
  const override = await host.environmentVariable("HARNESS_CONFIG");
  if (override !== undefined && override !== "") return override;
  return `${withoutTrailingSlash(await host.homeFolder())}/.config/harness/config.json`;
}

export function withoutTrailingSlash(folder: string): string {
  return folder.replace(/\/+$/, "");
}

/** A config file's parsed value, `undefined` when there is none to check, and what went wrong reading it. */
export interface JsonFile {
  readonly value: unknown;
  readonly problems: readonly ConfigProblem[];
}

export type Presence = "required" | "optional";

/** Read the global config on its own and check it against the schema. A path that can't be worked out is a problem too. */
export async function readGlobalConfig(host: Host, presence: Presence): Promise<JsonFile> {
  let path: string;
  try {
    path = await globalConfigPath(host);
  } catch (error) {
    return { value: undefined, problems: [wholeFileProblem("missing-file", "", messageOf(error))] };
  }
  const { value, problems } = await readJson(host, path, presence);
  return { value, problems: [...problems, ...schemaProblems(path, value, checkGlobal)] };
}

/** Read and parse one config file. A missing file is a problem only when it is required. */
export async function readJson(host: Host, path: string, presence: Presence): Promise<JsonFile> {
  let text: string;
  try {
    text = await host.readTextFile(path);
  } catch (error) {
    if (error instanceof MissingFileError) {
      const missing = wholeFileProblem("missing-file", path, `No config file at ${path}`);
      return { value: undefined, problems: presence === "required" ? [missing] : [] };
    }
    const unreadable = wholeFileProblem("unreadable-file", path, `Could not read ${path}: ${messageOf(error)}`);
    return { value: undefined, problems: [unreadable] };
  }
  try {
    return { value: JSON.parse(text), problems: [] };
  } catch (error) {
    const invalid = wholeFileProblem("invalid-json", path, `${path} is not valid JSON: ${messageOf(error)}`);
    return { value: undefined, problems: [invalid] };
  }
}

function wholeFileProblem(kind: ConfigProblemKind, file: string, message: string): ConfigProblem {
  return { kind, file, pointer: "", message };
}

export function schemaProblems(file: string, value: unknown, check: Check): ConfigProblem[] {
  if (value === undefined) return [];
  return check(value, "").map((finding) => ({ kind: "schema", file, ...finding }));
}
