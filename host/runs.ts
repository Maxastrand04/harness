import { listMachines, loadConfig, readWorktrees } from "../engine/config.ts";
import type { ListResult, LoadedConfig, WorktreesResult } from "../engine/config.ts";
import { messageOf } from "../engine/message.ts";
import { Engine } from "../engine/run.ts";
import type { FolderRun } from "../engine/run.ts";
import type { RunFolder, RunSnapshot } from "../engine/snapshot.ts";
import type { RunnerTable } from "../runner/runner.ts";
import { runnerTable } from "../runner/table.ts";
import { VERSION_CONTROLS, openWorktree } from "../vc/table.ts";
import type { Worktree } from "../vc/vc.ts";
import { ConfigProblemsError } from "./errors/config-problems.ts";
import { MissingBranchError } from "./errors/missing-branch.ts";
import { WorktreesOffError } from "./errors/worktrees-off.ts";
import type { Host } from "./host.ts";

/** What the user or the main agent asks for when starting a run, from the run command, the start form or the start tool. */
export interface RunRequest {
  /** The state machine's name in the config. */
  readonly machine: string;
  /** The branch the run works on. `undefined` or empty when none was named. */
  readonly branch: string | undefined;
  /** The run's inputs, keyed by input name. */
  readonly inputs: Readonly<Record<string, string>>;
}

/**
 * The one way into the engine for everything in a host that starts, answers,
 * retries, recovers, takes over or ends a run, such as a command, the agent tools
 * and the pane. Holds the session's one engine (ADR-0024).
 */
export class Runs {
  private readonly host: Host;
  private readonly projectFolder: string;
  private readonly tell: (text: string) => Promise<void>;
  private readonly engine: Engine;

  /**
   * Build the way in for a session. Call it once, when the session starts.
   *
   * @param host The session's host, which the engine runs every run through.
   * @param projectFolder The absolute path of the folder the session started in.
   * @param tell Sends the main agent a message, once the chat is idle.
   */
  constructor(host: Host, projectFolder: string, tell: (text: string) => Promise<void>) {
    this.host = host;
    this.projectFolder = projectFolder;
    this.tell = tell;
    this.engine = new Engine(host, VERSION_CONTROLS);
  }

  /**
   * Start a run, in a worktree on the named branch when the project's repo
   * config turns worktrees on, and in the project folder when it does not
   * (ADR-0039). Leaves its stations working in the background, and tells the
   * main agent if its snapshot can't be saved later.
   *
   * @param request The state machine, the branch and the inputs.
   * @returns The new run's id, while its first station works.
   * @throws {WorktreesOffError} A branch is named while worktrees are off.
   * @throws {MissingBranchError} No branch is named while worktrees are on.
   * @throws {NoRepoError} Worktrees are on and the project folder is in no repo.
   * @throws {UnknownBranchError} The branch exists neither locally nor on the remote.
   * @throws {BranchInUseError} The branch is checked out in a folder the harness did not make.
   * @throws {WorktreeFailedError} The worktree could not be made.
   * @throws {ConfigProblemsError} The config has problems, or defines no state machine with this name.
   * @throws {RunInProgressError} This session owns a run in the project folder that has not ended.
   * @throws {RunOwnedElsewhereError} Another session owns a run in the project folder that has not ended.
   * @throws {OwnerGoneError} The project folder's run has not ended and its owner is gone.
   * @throws {UnidentifiedSessionError} The process this session runs in could not be identified.
   * @throws {MissingInputError} A required input has no value.
   * @throws {UnknownInputError} The state machine does not declare one of the inputs.
   */
  async start({ machine, branch, inputs }: RunRequest): Promise<string> {
    const setting = await this.worktrees();
    if (!setting.ok) throw new ConfigProblemsError(setting.problems);
    const named = branch === "" ? undefined : branch;
    if (!setting.worktrees) {
      if (named !== undefined) throw new WorktreesOffError(named);
      return this.startIn({ path: this.projectFolder, worktree: undefined }, machine, inputs);
    }
    if (named === undefined) throw new MissingBranchError();
    return this.startOnBranch(named, machine, inputs);
  }

  /**
   * Start a run in the branch's worktree, and take a new worktree back when the
   * start is refused, unless another start's run works there by then. The caller
   * gets that refusal, also when taking it back fails.
   */
  private async startOnBranch(branch: string, machine: string, inputs: RunRequest["inputs"]): Promise<string> {
    const worktree = await openWorktree(this.host, this.projectFolder, branch);
    try {
      return await this.startIn({ path: worktree.folder, worktree: worktree.name }, machine, inputs);
    } catch (error) {
      await this.takeBack(worktree).catch(() => {});
      throw error;
    }
  }

  private async takeBack(worktree: Worktree): Promise<void> {
    const unfinished = await this.host.loadUnfinished();
    if (unfinished?.folder.path !== worktree.folder) await worktree.undo();
  }

  /** Start a run in a folder, on the config as that folder has it. */
  private async startIn(folder: RunFolder, machine: string, inputs: RunRequest["inputs"]): Promise<string> {
    const config = await this.configFor(machine, folder.path);
    const active = await this.engine.start({
      machine: config.machine,
      inputs,
      folder,
      runners: runnerTable(config.runners),
    });
    this.watch(active.finished);
    return active.id;
  }

  /**
   * Give a halted run the user's answer. Reads the runner settings from the
   * config again (ADR-0027), then leaves the run working in the background.
   *
   * @param id The halted run's id.
   * @param answer The user's answer.
   * @returns Resolves once the run is working again.
   * @throws {NoHaltedRunError} No run has this id, or it is not waiting for an answer.
   * @throws {RunOwnedElsewhereError} Another session owns the run.
   * @throws {OwnerGoneError} The run's owner is gone, and it has to be taken over first.
   * @throws {UnidentifiedSessionError} The process this session runs in could not be identified.
   * @throws {RunFolderMissingError} The folder the run works in no longer exists.
   * @throws {ConfigProblemsError} The config has problems, or no longer defines the run's state machine.
   */
  async answer(id: string, answer: string): Promise<void> {
    const active = await this.engine.answer({
      id,
      answer,
      loadRunners: (machine, folder) => this.runnersFor(machine, folder),
    });
    this.watch(active.finished);
  }

  /**
   * Repeat the step a paused run broke on. Reads the runner settings from the
   * config again (ADR-0027), then leaves the run working in the background.
   *
   * @param id The paused run's id.
   * @param startOver Whether to run the station in a new session, which the user has to have agreed to.
   * @returns Resolves once the run is working again.
   * @throws {NoPausedRunError} No run has this id, or it is not paused.
   * @throws {RunOwnedElsewhereError} Another session owns the run.
   * @throws {OwnerGoneError} The run's owner is gone, and it has to be taken over first.
   * @throws {UnidentifiedSessionError} The process this session runs in could not be identified.
   * @throws {RunFolderMissingError} The folder the run works in no longer exists.
   * @throws {ConfigProblemsError} The config has problems, or no longer defines the run's state machine.
   */
  async retry(id: string, startOver: boolean): Promise<void> {
    const active = await this.engine.retry({
      id,
      startOver,
      loadRunners: (machine, folder) => this.runnersFor(machine, folder),
    });
    this.watch(active.finished);
  }

  /**
   * Take over the project folder's run when its owner is gone, and carry it on
   * when one of its stations was cut off. Call it once, when the session starts.
   * Reads the runner settings from the config again (ADR-0027), then leaves the
   * run working in the background.
   *
   * @returns Resolves once the run is working again or paused, or at once when there is nothing to recover.
   * @throws {UnidentifiedSessionError} The run's owner is gone, and the process this session runs in could not be identified.
   */
  async recover(): Promise<void> {
    const active = await this.engine.recover({ loadRunners: (machine, folder) => this.runnersFor(machine, folder) });
    if (active !== undefined) this.watch(active.finished);
  }

  /**
   * End a run the user no longer wants, whether it is working, halted or paused.
   *
   * @param id The run's id.
   * @returns Resolves once the run's processes have exited and it is saved as stopped.
   * @throws {NoUnfinishedRunError} No run has this id, or it has already ended.
   * @throws {RunOwnedElsewhereError} Another session owns the run.
   * @throws {OwnerGoneError} The run's owner is gone, and it has to be taken over first.
   * @throws {UnidentifiedSessionError} The process this session runs in could not be identified.
   */
  async end(id: string): Promise<void> {
    await this.engine.end(id);
  }

  /**
   * Take over a run whose owner is gone, for the pane's button and the main
   * agent's tool. Leaves a cut-off run working in the background, and a halted
   * or paused one waiting.
   *
   * @param id The run's id.
   * @returns The run as it stands once this session owns it.
   * @throws {NoUnfinishedRunError} No run has this id, or it has already ended.
   * @throws {RunOwnedElsewhereError} Another session owns the run, or took it over first.
   * @throws {UnidentifiedSessionError} The process this session runs in could not be identified.
   */
  async takeOver(id: string): Promise<RunSnapshot> {
    const { run, recovering } = await this.engine.takeOver({
      id,
      loadRunners: (machine, folder) => this.runnersFor(machine, folder),
    });
    if (recovering !== undefined) this.watch(recovering.finished);
    return run;
  }

  /**
   * Look up the folder's unfinished run and who owns it, for the pane.
   *
   * @returns The run and its ownership, or `undefined` when the folder has no unfinished run.
   */
  async folderRun(): Promise<FolderRun | undefined> {
    return this.engine.folderRun();
  }

  /**
   * List the state machines in the config, for a form that starts a run.
   *
   * @returns Every state machine, or the problems that keep the config from being read.
   */
  async machines(): Promise<ListResult> {
    return listMachines(this.host);
  }

  /**
   * Find out whether the project's runs work in worktrees, for a form that
   * starts a run and has to ask for a branch when they do.
   *
   * @returns Whether worktrees are on, or the problems that keep the repo config from being read.
   */
  async worktrees(): Promise<WorktreesResult> {
    return readWorktrees(this.host, this.projectFolder);
  }

  /** Build the runner table from the config as it is now, or throw the config's problems. */
  private async runnersFor(machine: string, folder: string): Promise<RunnerTable> {
    return runnerTable((await this.configFor(machine, folder)).runners);
  }

  /** Load the config for a state machine, with the repo config of `folder`, or throw its problems. */
  private async configFor(machine: string, folder: string): Promise<LoadedConfig> {
    const loaded = await loadConfig({
      machine,
      repoRoot: folder,
      host: this.host,
      runners: runnerTable({}),
      versionControls: VERSION_CONTROLS,
    });
    if (!loaded.ok) throw new ConfigProblemsError(loaded.problems);
    return loaded.config;
  }

  /** Tell the main agent when the run breaks. A halt, a pause or an end is reported through the host's progress instead. */
  private watch(finished: Promise<unknown>): void {
    void finished.catch((error) => {
      void this.tell(`Run failed because its state could not be saved: ${messageOf(error)}`).catch(() => {});
    });
  }
}
