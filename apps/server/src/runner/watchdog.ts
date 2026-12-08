/**
 * Notices a connected runner that stopped answering (#703). The connection can stay open while
 * the runner answers nothing: its event loop blocked, or every command hanging inside it. Then
 * every command times out, sessions stay `running` and nothing recovers by itself.
 *
 * - **Silent:** a `ping` got no message back (not its `pong`, nor anything else) for
 *   `silentAfterMs`. The client drops the connection; reconnecting probes the runner's
 *   `/health`, and a runner that doesn't answer that either is replaced (§4.2), its cut-off
 *   sessions resumed.
 * - **Stuck:** it answers pings, but `stuckTimeouts` commands in a row timed out and none was
 *   answered for `stuckAfterMs`. A healthy runner answers something in that time, if only an
 *   error; the client restarts it.
 *
 * A computer that slept is not a runner that stopped answering: when a check or a timeout runs
 * well after it was due, everything starts over from then.
 */
export interface RunnerWatchdogOptions {
  /** How often the client pings the runner. Default 15 s. */
  pingEveryMs: number;
  /** A ping unanswered this long: silent. Default 90 s. */
  silentAfterMs: number;
  /** No command answered for this long, with `stuckTimeouts` timeouts since: stuck. Default 5 min. */
  stuckAfterMs: number;
  /** Command timeouts in a row, with no answer in between, before it counts as stuck. Default 3. */
  stuckTimeouts: number;
}

export const DEFAULT_RUNNER_WATCHDOG: RunnerWatchdogOptions = {
  pingEveryMs: 15_000,
  silentAfterMs: 90_000,
  stuckAfterMs: 5 * 60_000,
  stuckTimeouts: 3,
};

export type WatchdogVerdict = "silent" | "stuck";

/** A timer this much later than due means the process was suspended (the computer slept). */
const SUSPENDED_AFTER_MS = 30_000;

/** The watchdog's bookkeeping for one connection. Pure: the client owns the timers. */
export class RunnerWatchdog {
  private lastCheck = 0;
  /** When the oldest ping still waiting for any message from the runner was sent. */
  private waitingSince: number | null = null;
  private lastAnswer = 0;
  private timeouts = 0;

  constructor(
    readonly opts: RunnerWatchdogOptions,
    private readonly now: () => number = Date.now,
  ) {
    this.reset();
  }

  /** A new connection (or the computer woke up): nothing is overdue yet. */
  reset(): void {
    const now = this.now();
    this.lastCheck = now;
    this.waitingSince = null;
    this.lastAnswer = now;
    this.timeouts = 0;
  }

  /** Any message arrived from the runner. */
  heard(): void {
    this.waitingSince = null;
  }

  /** A command was answered (a result, success or error). */
  answered(): void {
    this.heard();
    this.lastAnswer = this.now();
    this.timeouts = 0;
  }

  /** A ping is about to go out. */
  pinged(): void {
    this.waitingSince ??= this.now();
  }

  /** The periodic check, before the next ping: "silent" once a ping went unanswered too long. */
  check(): WatchdogVerdict | null {
    const now = this.now();
    const late = now - this.lastCheck - this.opts.pingEveryMs;
    this.lastCheck = now;
    if (late > SUSPENDED_AFTER_MS) {
      this.reset();
      return null;
    }
    if (this.waitingSince !== null && now - this.waitingSince >= this.opts.silentAfterMs) {
      return "silent";
    }
    return null;
  }

  /**
   * A command timed out, `lateMs` after its deadline (its timer ran late when the computer slept:
   * then it doesn't count). "stuck" once enough timed out in a row with nothing answered for
   * `stuckAfterMs`.
   */
  timedOut(lateMs = 0): WatchdogVerdict | null {
    if (lateMs > SUSPENDED_AFTER_MS) {
      this.reset();
      return null;
    }
    this.timeouts += 1;
    const quiet = this.now() - this.lastAnswer;
    return this.timeouts >= this.opts.stuckTimeouts && quiet >= this.opts.stuckAfterMs
      ? "stuck"
      : null;
  }
}
