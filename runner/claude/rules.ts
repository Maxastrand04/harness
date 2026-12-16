import type { DeniedCall } from "../runner.ts";

/** The folders a path in a rule or a call may be written relative to. */
export interface Folders {
  readonly home: string;
  readonly project: string;
}

/** The tools whose rules name a path. */
const PATH_TOOLS: readonly string[] = ["Read", "Glob", "Grep", "Edit", "Write", "NotebookEdit"];

/** The tool a rule is about, and what it narrows that tool to, if anything. */
export function parseRule(rule: string): { readonly tool: string; readonly pattern: string | undefined } {
  const open = rule.indexOf("(");
  if (open === -1 || !rule.endsWith(")")) return { tool: rule, pattern: undefined };
  return { tool: rule.slice(0, open), pattern: rule.slice(open + 1, -1) };
}

/**
 * Whether the lists already settle a call. A deny rule matching any part of a
 * shell command settles it. Otherwise every part needs an allow rule.
 */
export function covered(call: DeniedCall, allow: readonly string[], deny: readonly string[], folders: Folders): boolean {
  const { tool, target } = call;
  const targets = tool === "Bash" && target !== undefined ? commandsIn(target) : [target];
  const matched = (rules: readonly string[], part: string | undefined): boolean =>
    rules.some((rule) => matches(rule, tool, part, folders));
  return targets.some((part) => matched(deny, part)) || targets.every((part) => matched(allow, part));
}

function matches(rule: string, tool: string, target: string | undefined, folders: Folders): boolean {
  const parsed = parseRule(rule);
  if (parsed.tool !== tool) return false;
  const { pattern } = parsed;
  if (pattern === undefined) return true;
  if (target === undefined) return false;
  if (tool === "Bash") return commandPattern(pattern).test(target);
  if (PATH_TOOLS.includes(tool)) {
    const path = normalized(target.startsWith("/") ? target : `${folders.project}/${target}`);
    return pathPattern(pattern, folders).test(path);
  }
  if (pattern.startsWith("domain:")) return hostOf(target) === pattern.slice("domain:".length);
  return wildcard(pattern).test(target);
}

/** Split a shell command where a second command starts, taking quoted and escaped text as it is. */
function commandsIn(command: string): string[] {
  const parts: string[] = [];
  let part = "";
  let quote = "";
  for (let at = 0; at < command.length; at += 1) {
    const char = command.charAt(at);
    if (char === "\\" && quote !== "'") {
      part += char + command.charAt(at + 1);
      at += 1;
      continue;
    }
    if (quote !== "") {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (";|\n".includes(char) || (char === "&" && !redirects(command, at))) {
      parts.push(part);
      part = "";
      continue;
    }
    part += char;
  }
  parts.push(part);
  return parts.map((found) => found.trim()).filter((found) => found !== "");
}

/** Whether the `&` at this position belongs to a redirection, such as `2>&1`. */
function redirects(command: string, at: number): boolean {
  return command.charAt(at - 1) === ">" || command.charAt(at + 1) === ">";
}

function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A pattern where `*` stands for any text. */
function wildcard(pattern: string): RegExp {
  return new RegExp(`^${pattern.split("*").map(literal).join(".*")}$`, "s");
}

/** A Bash rule's pattern. A final `:*` or ` *` lets any arguments follow, or none. */
function commandPattern(pattern: string): RegExp {
  const open = pattern.endsWith(":*") || pattern.endsWith(" *");
  const body = (open ? pattern.slice(0, -2) : pattern).split("*").map(literal).join(".*");
  return new RegExp(`^${body}${open ? "(?:\\s.*)?" : ""}$`, "s");
}

/** A path rule's pattern, where `**` crosses folders and `*` does not. */
function pathPattern(pattern: string, folders: Folders): RegExp {
  const body = rooted(pattern, folders)
    .split(/(\/\*\*$|\*\*\/|\*\*|\*|\?)/)
    .map((piece) => {
      if (piece === "/**") return "(?:/.*)?";
      if (piece === "**/") return "(?:.*/)?";
      if (piece === "**") return ".*";
      if (piece === "*") return "[^/]*";
      if (piece === "?") return "[^/]";
      return literal(piece);
    })
    .join("");
  return new RegExp(`^${body}$`);
}

/** A rule's path as an absolute one: `//` starts at the filesystem's root, `~` at home, anything else in the project. */
function rooted(path: string, folders: Folders): string {
  if (path.startsWith("//")) return normalized(path);
  if (path === "~" || path.startsWith("~/")) return normalized(`${folders.home}${path.slice(1)}`);
  return normalized(`${folders.project}/${path}`);
}

/** Drop empty and `.` steps and follow `..`, so no path passes for one inside a folder it leaves. */
function normalized(path: string): string {
  const steps: string[] = [];
  for (const step of path.split("/")) {
    if (step === "..") steps.pop();
    else if (step !== "" && step !== ".") steps.push(step);
  }
  return `/${steps.join("/")}`;
}

function hostOf(url: string): string | undefined {
  return /^[a-z]+:\/\/(?:[^/?#@]*@)?([^/:?#]+)/i.exec(url)?.[1];
}
