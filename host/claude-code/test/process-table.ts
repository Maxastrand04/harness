import type { On } from "claude-code";

/** The process the mod runs in, unless a test says otherwise. */
export const THIS_PROCESS = 4200;
/** When it started, in UTC as `ps` prints it. */
export const THIS_START = "Fri Jan  1 10:00:00 2027";

/** The processes of a made-up computer, as `ps` sees them. */
export class ProcessTable {
  /** When each process started, in UTC as `ps` prints it, keyed by process id. */
  readonly started = new Map<number, string>([[THIS_PROCESS, THIS_START]]);
  /** When set, `ps` can't be run. */
  broken = false;
}

/** What the mod asks to have run. */
interface Command {
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Answer a `ps` the mod spawned from a process table, whether it runs `ps`
 * itself or through `sh -c`, where `$PPID` is the mod's own process. It knows
 * the columns `pid` and `lstart`. Outside UTC, `lstart` comes an hour late, as
 * it would in another time zone. Without `LC_ALL=C` it comes in Swedish, since
 * the `ps` on macOS spells it in the session's language. Gives `undefined` for
 * any other command.
 */
export function spawnedPs(command: Command, table: ProcessTable) {
  const answer = psAnswer(command.argv, command.env, table);
  return answer === undefined ? undefined : printing(answer);
}

async function* printing(answer: PsAnswer | "broken") {
  if (answer === "broken") throw new Error(NO_PS);
  if (answer.text !== "") yield { stream: "stdout" as const, text: answer.text };
  return { value: { code: answer.code, signal: null } };
}

/** Answer a `ps` the mod runs through `$.process.run`, as `spawnedPs` does for a spawned one. */
export function answerRunPs(on: On, table: ProcessTable): void {
  on("process.run", (_, e, next) => {
    const answer = psAnswer(e.argv, (e as Command).env, table);
    if (answer === undefined) return next(e);
    if (answer === "broken") return { deny: NO_PS };
    const cut = { isStdoutTruncated: false, isStderrTruncated: false };
    return { value: { exitCode: answer.code, stdout: answer.text, stderr: "", ...cut } };
  });
}

const NO_PS = 'failed to start: ENOENT: Executable not found in $PATH: "ps"';

interface PsAnswer {
  readonly text: string;
  readonly code: number;
}

function psAnswer(
  argv: readonly string[],
  environment: Readonly<Record<string, string | undefined>> | undefined,
  table: ProcessTable,
): PsAnswer | "broken" | undefined {
  const line = argv.join(" ");
  if (!/(^|[\s/;&(])ps\s/.test(line) && !line.includes("$PPID")) return undefined;
  if (table.broken) return "broken";

  const script = line.replaceAll(/\$\{?PPID\}?/g, String(THIS_PROCESS)).replaceAll(/["']/g, "");
  const zone = /\bTZ=(\S*)/.exec(script)?.[1] ?? environment?.["TZ"];
  const language = /\bLC_ALL=(\S*)/.exec(script)?.[1] ?? environment?.["LC_ALL"];
  const printed: string[] = [];
  let code = 0;
  for (const command of script.split(/;|&&|\n/)) {
    const echoed = /\becho\s+(.*)/.exec(command)?.[1];
    if (echoed !== undefined) printed.push(echoed);
    if (!/(^|[\s/])ps\s/.test(command)) continue;
    const id = Number(/-p\s*(\d+)/.exec(command)?.[1]);
    const start = table.started.get(id);
    code = start === undefined ? 1 : 0;
    if (start === undefined) continue;
    const columns = [...command.matchAll(/-o\s*(\S+)/g)].flatMap(([, names = ""]) => names.split(","));
    const cells: Record<string, string> = { "pid=": String(id), "lstart=": `${inLanguage(inZone(start, zone), language)}    ` };
    printed.push(columns.map((name) => cells[name] ?? "").join(" "));
  }
  return { text: printed.map((text) => `${text}\n`).join(""), code };
}

function inLanguage(start: string, language: string | undefined): string {
  return language === "C" ? start : start.replace("Fri Jan", "Fre Jan");
}

function inZone(start: string, zone: string | undefined): string {
  if (zone === "UTC" || zone === "UTC0") return start;
  return start.replace(/ (\d\d):/, (_, hour: string) => ` ${String(Number(hour) + 1).padStart(2, "0")}:`);
}
