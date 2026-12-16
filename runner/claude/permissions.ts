import type { RunnerSettings } from "../../engine/config.ts";
import type { DeniedCall } from "../runner.ts";

/** The allow and deny rules and the extra folders a session runs under. */
export type Permissions = Omit<RunnerSettings, "budget">;

/** The folders a path in a rule or a call may be written relative to. */
export interface Folders {
  readonly home: string;
  readonly project: string;
}

/** The tools whose rules name a path. */
const PATH_TOOLS: readonly string[] = ["Read", "Glob", "Grep", "Edit", "Write", "NotebookEdit"];

const SECRET_PATHS = [
  "~/.ssh/**",
  "~/.aws/**",
  "~/.gnupg/**",
  "~/.config/gh/**",
  "./.env",
  "./.env.*",
  "./**/.env",
  "./**/.env.*",
];

/**
 * What every Claude session starts from, before the global config and the
 * station add to it (ADR-0002). It holds nothing specific to one user.
 */
export const BASE_PERMISSIONS: Permissions = {
  allow: [
    "Skill",
    "Agent",
    // Files in the project, and scratch files outside it.
    "Read(./**)",
    "Glob(./**)",
    "Grep(./**)",
    "Edit(./**)",
    "Write(./**)",
    "Edit(//tmp/**)",
    "Write(//tmp/**)",
    // Reading git.
    "Bash(git status:*)",
    "Bash(git log:*)",
    "Bash(git diff:*)",
    "Bash(git show:*)",
    "Bash(git blame:*)",
    "Bash(git branch:*)",
    "Bash(git rev-list:*)",
    "Bash(git rev-parse:*)",
    "Bash(git ls-tree:*)",
    "Bash(git fetch:*)",
    // Writing git.
    "Bash(git add:*)",
    "Bash(git commit:*)",
    "Bash(git push:*)",
    "Bash(git checkout:*)",
    "Bash(git restore:*)",
    "Bash(git worktree:*)",
    "Bash(git mv:*)",
    "Bash(git rm:*)",
    // Issues, pull requests and CI.
    "Bash(gh issue view:*)",
    "Bash(gh issue comment:*)",
    "Bash(gh pr view:*)",
    "Bash(gh pr list:*)",
    "Bash(gh pr checks:*)",
    "Bash(gh pr create:*)",
    "Bash(gh pr comment:*)",
    "Bash(gh pr edit:*)",
    "Bash(gh pr ready:*)",
    "Bash(gh pr reopen:*)",
    "Bash(gh repo view:*)",
    "Bash(gh run view:*)",
    // Common test runners and type checkers.
    "Bash(npm test:*)",
    "Bash(npm run test:*)",
    "Bash(npm run typecheck:*)",
    "Bash(pnpm test:*)",
    "Bash(node --test:*)",
    "Bash(pytest:*)",
    "Bash(python3 -m pytest:*)",
    "Bash(python3 -m unittest:*)",
    "Bash(uv run pytest:*)",
    "Bash(go test:*)",
    "Bash(cargo test:*)",
    "Bash(make test:*)",
    "Bash(claude plugin test:*)",
  ],
  deny: [
    "AskUserQuestion",
    "Bash(rm:*)",
    "Bash(git push --force:*)",
    "Bash(git push --force-with-lease:*)",
    "Bash(git push -f:*)",
    "Bash(git push --delete:*)",
    "Bash(git push -d:*)",
    "Bash(git push --mirror:*)",
    "Bash(git push --prune:*)",
    "Bash(git push * --force*)",
    "Bash(git push * -f*)",
    "Bash(git push * --delete*)",
    "Bash(git push * -d*)",
    "Bash(git push * --mirror*)",
    "Bash(git push * --prune*)",
    "Bash(git push * +*)",
    "Bash(git push * :*)",
    "Bash(git diff --no-index:*)",
    "Bash(git diff * --no-index*)",
    ...SECRET_PATHS.flatMap((path) => [`Read(${path})`, `Glob(${path})`, `Grep(${path})`]),
  ],
  extraFolders: ["~/.claude/skills", "/tmp"],
};

/**
 * Split a rule into its tool and what it narrows that tool to. Call it to read
 * a rule written in Claude's syntax, such as `Bash(git status:*)`.
 *
 * @param rule The rule, as an allow or deny list holds it.
 * @returns The tool's name, and the text in brackets or `undefined` when the rule names the whole tool.
 */
export function parseRule(rule: string): { readonly tool: string; readonly pattern: string | undefined } {
  const open = rule.indexOf("(");
  if (open === -1 || !rule.endsWith(")")) return { tool: rule, pattern: undefined };
  return { tool: rule.slice(0, open), pattern: rule.slice(open + 1, -1) };
}

/**
 * Check whether the lists already settle a call, so the user has no rule to
 * add for it. A deny rule matching any part of a shell command settles it.
 * Otherwise every part needs an allow rule.
 *
 * @param call The call the session was refused.
 * @param permissions The rules the session ran under.
 * @param folders The home and project folders the paths are relative to.
 * @returns `true` when a deny or allow rule covers the call.
 */
export function covered(call: DeniedCall, permissions: Permissions, folders: Folders): boolean {
  const { tool, target } = call;
  const targets = tool === "Bash" && target !== undefined ? commandsIn(target) : [target];
  const matched = (rules: readonly string[], part: string | undefined): boolean =>
    rules.some((rule) => matches(rule, tool, part, folders));
  return (
    targets.some((part) => matched(permissions.deny, part)) ||
    targets.every((part) => matched(permissions.allow, part))
  );
}

/**
 * Fill in the home folder of a path that starts with `~`.
 *
 * @param path The path, as a rule or a folder list spells it.
 * @param home The home folder's absolute path.
 * @returns The absolute path, or `undefined` when the path does not start at home.
 */
export function homePath(path: string, home: string): string | undefined {
  return path === "~" || path.startsWith("~/") ? home + path.slice(1) : undefined;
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
  return new RegExp(`^${wildcardSource(pattern)}$`, "s").test(target);
}

/**
 * Split a joined shell command into the commands Claude checks one by one. Call
 * it to write or match a Bash rule for each.
 *
 * @param command The shell command, which may join several with `&&`, `|` or `;`.
 * @returns Each single command, in order, with quoted and escaped text as it was.
 */
export function commandsIn(command: string): string[] {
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

/** Whether the `&` at this position belongs to a redirection, such as `2>&1` or `0<&3`. */
function redirects(command: string, at: number): boolean {
  const before = command.charAt(at - 1);
  return before === ">" || before === "<" || command.charAt(at + 1) === ">";
}

function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The regular expression text of a pattern where `*` stands for any text. */
function wildcardSource(pattern: string): string {
  return pattern.split("*").map(literal).join(".*");
}

/** A Bash rule's pattern. A final `:*` (not preceded by a space) or ` *` lets any arguments follow, or none. */
function commandPattern(pattern: string): RegExp {
  const open = (pattern.endsWith(":*") && !pattern.endsWith(" :*")) || pattern.endsWith(" *");
  const body = wildcardSource(open ? pattern.slice(0, -2) : pattern);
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
  return normalized(homePath(path, folders.home) ?? `${folders.project}/${path}`);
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
