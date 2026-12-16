/** A machine's `start` or a station's `next` names a station the machine does not define. */
export class UnknownStationError extends Error {
  /** The station name the machine lacks. */
  readonly station: string;

  /**
   * Build the error for a missing station.
   *
   * @param station The station name the machine lacks.
   */
  constructor(station: string) {
    super(`No station named "${station}" in the state machine`);
    this.name = "UnknownStationError";
    this.station = station;
  }
}
