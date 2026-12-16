// An in-memory GitHub repo behind a fake host (PCR-0003), answering the `gh`
// and `git` calls gate and setup make. State lives in values each test builds
// (PCR-0002). A command it does not know throws, such as `git checkout`.

import type { RunSnapshot } from "../engine/snapshot.ts";
import type { Host, HostProcess } from "../host/host.ts";

export interface FakeIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  comments: string[];
}

export interface FakePr {
  number: number;
  head: string;
  base: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  draft: boolean;
  title: string;
  body: string;
  comments: string[];
}

export interface FakeCommit {
  subject: string;
  body: string;
  parent: string | undefined;
  tree: string;
}

export const REPO_URL = "https://github.com/someone/project";

export class FakeGitHub implements Host {
  issue: FakeIssue = {
    number: 9,
    title: "feat: (1.7) Port the gate",
    body: "## Goal\n\nPort it.\n\n## Spec\n\n- A gate\n\n## Branch\n\nImplement on `<this issue's number>-gate-port`.\n",
    labels: ["epic:task", "effort:minor"],
    comments: [],
  };
  prs: FakePr[] = [];
  readonly commits = new Map<string, FakeCommit>();
  /** The branches on origin, each name to its head commit. */
  readonly branches = new Map<string, string>();
  /** Every command started, as one line. */
  readonly calls: string[] = [];
  /** Commands starting with `prefix` print `lines` and exit 1. */
  failure: { prefix: string; lines: string[] } | undefined;
  /** Lines printed ahead of every successful command's own, as a warning on stderr is. */
  warnings: string[] = [];

  constructor() {
    this.addBranch("main", ["docs: initial commit"]);
  }

  /** Put a branch on origin with `subjects`, oldest first, on top of `from`. */
  addBranch(name: string, subjects: string[], from?: string): void {
    let head = from === undefined ? undefined : this.branches.get(from);
    for (const subject of subjects) head = this.addCommit({ subject, body: "", parent: head, tree: `tree of ${subject}` });
    if (head !== undefined) this.branches.set(name, head);
  }

  addPr(head: string, state: FakePr["state"]): FakePr {
    const pr: FakePr = {
      number: 20 + this.prs.length,
      head,
      base: "main",
      state,
      draft: true,
      title: this.issue.title,
      body: "",
      comments: [],
    };
    this.prs.push(pr);
    return pr;
  }

  url(pr: FakePr): string {
    return `${REPO_URL}/pull/${pr.number}`;
  }

  /** Subjects on a branch that the default branch lacks, newest first. */
  ownSubjects(branch: string): string[] {
    return this.log(`origin/main..origin/${branch}`).map((commit) => commit.subject);
  }

  startProcess(command: string, args: readonly string[]): HostProcess {
    const line = [command, ...args].join(" ");
    this.calls.push(line);
    if (this.failure !== undefined && line.startsWith(this.failure.prefix)) return ended(this.failure.lines, 1);
    const { lines, exitCode } = command === "gh" ? this.gh(args) : this.git(command, args);
    return ended(exitCode === 0 ? [...this.warnings, ...lines] : lines, exitCode);
  }

  private gh(args: readonly string[]): { lines: string[]; exitCode: number } {
    const verb = args.slice(0, 2).join(" ");
    const flag = (name: string): string => {
      const at = args.indexOf(name);
      const value = args[at + 1];
      if (at < 0 || value === undefined) throw new Error(`gh ${verb} lacks ${name}`);
      return value;
    };
    const json = (value: unknown) => ({ lines: [JSON.stringify(value)], exitCode: 0 });
    const prNamed = (name: string): FakePr => {
      const found = this.prs.find((pr) => this.url(pr) === name || String(pr.number) === name || pr.head === name);
      if (found === undefined) throw new Error(`no PR ${name}`);
      return found;
    };

    switch (verb) {
      case "issue view": {
        if (args[2] !== String(this.issue.number)) {
          return { lines: ["GraphQL: Could not resolve to an issue.", "more detail"], exitCode: 1 };
        }
        const { number, title, body, labels, comments } = this.issue;
        const all: Record<string, unknown> = {
          number,
          title,
          body,
          labels: labels.map((name) => ({ name })),
          comments: comments.map((text) => ({ body: text })),
        };
        return json(Object.fromEntries(flag("--json").split(",").map((field) => [field, all[field]])));
      }
      case "pr list": {
        const state = args.includes("--state") ? flag("--state") : "open";
        const found = this.prs.filter(
          (pr) => pr.head === flag("--head") && (state === "all" || pr.state === state.toUpperCase()),
        );
        return json(found.map((pr) => ({ number: pr.number, state: pr.state, url: this.url(pr) })));
      }
      case "repo view":
        return json({ defaultBranchRef: { name: "main" } });
      case "issue comment":
        this.issue.comments.push(flag("--body"));
        return { lines: [`${REPO_URL}/issues/${this.issue.number}#issuecomment-1`], exitCode: 0 };
      case "pr create": {
        const head = flag("--head");
        if (!this.branches.has(head)) return { lines: [`no branch ${head}`], exitCode: 1 };
        const pr = this.addPr(head, "OPEN");
        pr.draft = args.includes("--draft");
        pr.base = flag("--base");
        pr.title = flag("--title");
        pr.body = flag("--body");
        return { lines: [this.url(pr)], exitCode: 0 };
      }
      case "pr view":
        return json({ comments: prNamed(args[2] ?? "").comments.map((body) => ({ body })) });
      case "pr comment": {
        const pr = prNamed(args[2] ?? "");
        pr.comments.push(flag("--body"));
        return { lines: [`${this.url(pr)}#issuecomment-2`], exitCode: 0 };
      }
      default:
        throw new Error(`the fake GitHub does not run "gh ${args.join(" ")}"`);
    }
  }

  private git(command: string, args: readonly string[]): { lines: string[]; exitCode: number } {
    const unknown = new Error(`the fake GitHub does not run "${command} ${args.join(" ")}"`);
    if (command !== "git") throw unknown;
    const last = args.at(-1) ?? "";
    switch (args[0]) {
      case "fetch":
        return { lines: [], exitCode: 0 };
      case "rev-parse": {
        const head = this.branches.get(last.replace(/^origin\//, ""));
        return head === undefined ? { lines: [], exitCode: 1 } : { lines: [head], exitCode: 0 };
      }
      case "log": {
        const format = args.find((arg) => arg.startsWith("--format="))?.slice("--format=".length);
        if (format === undefined) throw unknown;
        return { lines: this.log(last).map((commit) => format.replace("%s", commit.subject)), exitCode: 0 };
      }
      case "commit-tree": {
        const tree = this.commitAt((args[1] ?? "").replace("^{tree}", "")).tree;
        const parent = this.hashOf(args[args.indexOf("-p") + 1] ?? "");
        const messages = args.flatMap((arg, at) => (arg === "-m" ? [args[at + 1] ?? ""] : []));
        const [subject = "", ...body] = messages;
        return { lines: [this.addCommit({ subject, body: body.join("\n\n"), parent, tree })], exitCode: 0 };
      }
      case "push": {
        const [hash = "", ref = ""] = last.split(":");
        const branch = ref.replace("refs/heads/", "");
        if (!this.commits.has(hash) || !ref.startsWith("refs/heads/")) throw unknown;
        this.branches.set(branch, hash);
        return { lines: [], exitCode: 0 };
      }
      default:
        throw unknown;
    }
  }

  private addCommit(commit: FakeCommit): string {
    const hash = (this.commits.size + 1).toString(16).padStart(40, "0");
    this.commits.set(hash, commit);
    return hash;
  }

  private hashOf(revision: string): string {
    const hash = this.commits.has(revision) ? revision : this.branches.get(revision.replace(/^origin\//, ""));
    if (hash === undefined) throw new Error(`unknown revision ${revision}`);
    return hash;
  }

  commitAt(revision: string): FakeCommit {
    const commit = this.commits.get(this.hashOf(revision));
    if (commit === undefined) throw new Error(`unknown revision ${revision}`);
    return commit;
  }

  /** The commits of `revision` or of `from..to`, newest first. */
  private log(range: string): FakeCommit[] {
    const [first = "", second] = range.split("..");
    const walk = (revision: string): FakeCommit[] => {
      const found: FakeCommit[] = [];
      for (let hash: string | undefined = this.hashOf(revision); hash !== undefined; ) {
        const commit = this.commitAt(hash);
        found.push(commit);
        hash = commit.parent;
      }
      return found;
    };
    if (second === undefined) return walk(first);
    const excluded = new Set(walk(first));
    return walk(second).filter((commit) => !excluded.has(commit));
  }

  async saveSnapshot(): Promise<void> {}

  async loadSnapshot(): Promise<RunSnapshot | undefined> {
    return undefined;
  }

  async headCommit(branch: string): Promise<string> {
    return this.hashOf(branch);
  }

  async sendProgress(): Promise<void> {}

  async readTextFile(): Promise<string> {
    throw new Error("the fake GitHub holds no files");
  }

  async environmentVariable(): Promise<string | undefined> {
    return undefined;
  }

  async homeFolder(): Promise<string> {
    return "/home/someone";
  }

  async wait(): Promise<void> {}
}

function ended(lines: readonly string[], exitCode: number): HostProcess {
  return {
    output: (async function* () {
      yield* lines;
    })(),
    exited: Promise.resolve(exitCode),
    stop: () => {},
  };
}
