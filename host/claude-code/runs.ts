import { listMachines, loadConfig } from "../../engine/config.ts";
import type { ListResult, LoadedConfig } from "../../engine/config.ts";
import { NoHaltedRunError } from "../../engine/errors/no-halted-run.ts";
import { NoPausedRunError } from "../../engine/errors/no-paused-run.ts";
import { messageOf } from "../../engine/message.ts";
import { Engine } from "../../engine/run.ts";
import type { FolderRun } from "../../engine/run.ts";
import type { RunSnapshot } from "../../engine/snapshot.ts";
import type { RunnerTable } from "../../runner/runner.ts";
import { runnerTable } from "../../runner/table.ts";
import { VERSION_CONTROLS } from "../../vc/table.ts";
import { ConfigProblemsError } from "../errors/config-problems.ts";
import type { Host } from "../host.ts";

/**
 * The one way into the engine for everything in the mod that starts, answers,
 * retries, recovers, takes over or ends a run, such as the slash command, the agent tools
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
   * Start a run in the project folder. Loads the config, then leaves the run's
   * stations working in the background. If the run later breaks because its
   * snapshot can't be saved, the main agent gets a message saying so.
   *
   * @param machine The state machine's name in the config.
   * @param inputs The run's inputs, keyed by name.
   * @returns The new run's id, while its first station works.
   * @throws {ConfigProblemsError} The config has problems, or defines no state machine with this name.
   * @throws {RunInProgressError} This session owns a run in the project folder that has not ended.
   * @throws {RunOwnedElsewhereError} Another session owns a run in the project folder that has not ended.
   * @throws {OwnerGoneError} The project folder's run has not ended and its owner is gone.
   * @throws {UnidentifiedSessionError} The process this session runs in could not be identified.
   * @throws {MissingInputError} A required input has no value.
   * @throws {UnknownInputError} The state machine does not declare one of the inputs.
   */
  async start(machine: string, inputs: Readonly<Record<string, string>>): Promise<string> {
    const config = await this.configFor(machine);
    const active = await this.engine.start({
      machine: config.machine,
      inputs,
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
   * @throws {ConfigProblemsError} The config has problems, or no longer defines the run's state machine.
   */
  async answer(id: string, answer: string): Promise<void> {
    const run = await this.host.loadSnapshot(id);
    if (run?.status !== "halted") throw new NoHaltedRunError(id);
    const config = await this.configFor(run.machine.name);
    const active = await this.engine.answer({
      id,
      answer,
      runners: runnerTable(config.runners),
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
   * @throws {ConfigProblemsError} The config has problems, or no longer defines the run's state machine.
   */
  async retry(id: string, startOver: boolean): Promise<void> {
    const run = await this.host.loadSnapshot(id);
    if (run?.status !== "paused") throw new NoPausedRunError(id);
    const config = await this.configFor(run.machine.name);
    const active = await this.engine.retry({
      id,
      startOver,
      runners: runnerTable(config.runners),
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
    const active = await this.engine.recover({ loadRunners: (machine) => this.runnersFor(machine) });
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
      loadRunners: (machine) => this.runnersFor(machine),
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

  /** Build the runner table from the config as it is now, or throw the config's problems. */
  private async runnersFor(machine: string): Promise<RunnerTable> {
    return runnerTable((await this.configFor(machine)).runners);
  }

  /** Load the config for a state machine, or throw its problems. */
  private async configFor(machine: string): Promise<LoadedConfig> {
    const loaded = await loadConfig({
      machine,
      repoRoot: this.projectFolder,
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
