import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  CODEDEN_VERSION,
  HOME_RUNNER_ID,
  RUNNER_PROTOCOL_VERSION,
  type RunnerCommand,
  type RunnerCommandName,
  type RunnerCommandOf,
  type RunnerCommandResult,
  RunnerCommandResults,
  type RunnerConnectionStatus,
  type RunnerEventMessage,
  type RunnerStream,
  RunnerToServerMessage,
  type RunnerWelcome,
  type ServerToRunnerMessage,
} from "@codeden/contracts";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { runnerState } from "../db/schema";
import { ingestRunnerEvent } from "../events/ingest";
import type { EventStore } from "../events/store";
import type { McpHandler } from "../mcp/endpoint";
import { journalIdRefusal } from "./identity";
import type { RunnerLaunchConfig, RunnerStartTimeouts } from "./launcher";
import { isProcessAlive } from "./lock";
import { McpLinkServer } from "./mcp-link";
import type { RunnerTransport, RunnerTransportHandlers } from "./transport";
import { type ExecLinkConfig, openExecTransport } from "./transport-exec";
import { findOrStartRunner, openLoopbackTransport } from "./transport-loopback";
import { UntrustedRunnerGuard } from "./untrusted";
import {
  DEFAULT_RUNNER_WATCHDOG,
  RunnerWatchdog,
  type RunnerWatchdogOptions,
  type WatchdogVerdict,
} from "./watchdog";

export interface RunnerClientOptions {
  /**
   * The runner's record id (`runners.id`), stamped on its `runner.*` events. Omitted: the home
   * runner, as in event logs from before several runners existed.
   */
  recordId?: string;
  /**
   * Names a runner other than the home runner in its errors, e.g. "Runner rn-1 (docker, runner
   * r-1)". Read when an error happens, so it can carry the journal id learned on connecting.
   */
  describe?: () => string;
  /**
   * The runner's messages are untrusted input: every runner but the home runner (a sandbox
   * runner shares its sandbox with an agent that has a shell). Its events and streams count only
   * for sessions routed to it and ptys the server opened on it, and its journal id must be new
   * on its first connection and the same on every later one (`identity.ts`, `untrusted.ts`).
   */
  untrusted?: boolean;
  /**
   * Reach the runner through an exec link (`codeden runner-link` next to it, `docs/remote-runners.md`
   * §6). Without one, the `loopback` transport finds it through `lockFile` (and `launch`).
   */
  link?: ExecLinkConfig;
  /** The runner's data directory (loopback: where a started runner lives and logs). */
  home: string;
  /** Loopback: the runner's lock file. */
  lockFile: string;
  db: Db;
  store: EventStore;
  /** Loopback: how to start a runner when none is live; `null` only attaches to one. */
  launch: RunnerLaunchConfig | null;
  /** Called on every connection status change. */
  onStatus?: (status: RunnerConnectionStatus) => void;
  /** Ephemeral stream data (terminal output, browser frames). */
  onStream?: (stream: RunnerStream) => void;
  log?: (message: string) => void;
  /**
   * How long to wait for a spawned runner's lock file. A live runner is waited for well past
   * `slowAfterMs` (default 20 s); only `timeoutMs` (default 5 minutes) gives up on it.
   */
  startTimeouts?: RunnerStartTimeouts;
  /**
   * The server's MCP endpoint (`http://127.0.0.1:<port>/mcp`). Pushed to the runner after
   * every handshake so its local proxy (§4.4) forwards there.
   */
  mcpUpstreamUrl?: string;
  /**
   * Instead, tunnel the runner's MCP proxy over this connection (`docs/remote-runners.md`
   * §11): the runner is configured with `mcpLink`, and its `mcp.request`s are answered here
   * with this handler (the one `/mcp` uses). For runners that can't reach the server's loopback.
   */
  mcpLink?: McpHandler;
  /** How long a version-mismatch drain may wait for running turns. Default 5 minutes. */
  drainTimeoutMs?: number;
  /**
   * No command gives up sooner than this, whatever deadline its caller set (tests on a busy
   * machine, where the runner answers slowly). Default: each command's own deadline.
   */
  requestTimeoutFloorMs?: number;
  /**
   * Notice a connected runner that stopped answering (`watchdog.ts`, #703): defaults, overrides
   * (tests), or `false` for none. Thresholds are never below the request floor's.
   */
  watchdog?: Partial<RunnerWatchdogOptions> | false;
  /**
   * Called once a current, non-draining runner is connected and configured (MCP proxy set),
   * e.g. to resume sessions interrupted by a runner restart.
   */
  onReady?: (runnerId: string) => void;
}

/** Where a runner runs, as its `welcome` reported it (each part absent from older runners). */
export type RunnerHostInfo = Pick<RunnerWelcome, "platform" | "arch" | "home" | "backend">;

interface Pending {
  name: RunnerCommandName;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** Error returned by the runner for a failed command. */
export class RunnerCommandError extends Error {
  constructor(
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "RunnerCommandError";
  }
}

/**
 * A command's result, checked against its schema: one over a cap (a file chunk past its size,
 * which keeps `fs.*` and `transfer.*` frames within `WORKSPACE_FS_MAX_FRAME_BYTES`) fails with
 * `too_large`, anything else malformed with `invalid_result`.
 */
export function commandResult<N extends RunnerCommandName>(
  name: N,
  raw: unknown,
): RunnerCommandResult<N> {
  const parsed = RunnerCommandResults[name].safeParse(raw);
  if (parsed.success) return parsed.data as RunnerCommandResult<N>;
  const tooLarge = parsed.error.issues.some((issue) => issue.code === "too_big");
  throw tooLarge
    ? new RunnerCommandError("too_large", `The runner's ${name} result is larger than it may be`)
    : new RunnerCommandError("invalid_result", `The runner's ${name} result is malformed`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Wait `ms`, or less when `signal` aborts first. */
const pause = (ms: number, signal: AbortSignal) =>
  delay(ms, undefined, { signal }).catch(() => undefined);

/**
 * Server side of the runner protocol (§4.3): reaches the runner over a `RunnerTransport`
 * (finding or starting a local one through its lock file, or opening an exec link), handshakes,
 * persists durable events (acking by seq after commit) and reconnects, resuming by seq.
 */
export class RunnerClient {
  private transport: RunnerTransport | undefined;
  private stopped = false;
  /** Aborted by `stop()`: cancels the connection attempt in flight (probe, start, handshake). */
  private abort = new AbortController();
  /** The connection attempt in flight, if any; `stop()` waits for it to settle. */
  private attempt: Promise<void> | undefined;
  private reconnectDelay = 250;
  private readonly pending = new Map<string, Pending>();
  private connectedWaiters: Array<() => void> = [];
  private runnerId: string | undefined;
  private lastAckedSeq = 0;
  private proxyUrl: string | null = null;
  private runnerPid: number | undefined;
  private where: RunnerHostInfo | null = null;
  private current: RunnerConnectionStatus = {
    state: "starting",
    runnerId: null,
    version: null,
    providers: [],
    lastError: null,
  };

  /** What an untrusted runner may send beyond its sessions' events; none for the home runner. */
  private readonly guard: UntrustedRunnerGuard | undefined;
  /** Connections let go because the runner stopped answering: nothing they bring counts. */
  private readonly dropped = new WeakSet<RunnerTransport>();
  /** The current connection's watchdog and its ping timer. */
  private watchdog: RunnerWatchdog | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  /** The runner process of the current connection, from its `welcome`. */
  private runnerProcess: { pid: number; startedAt: string } | undefined;
  /** The runner process last asked to restart because its commands were stuck. */
  private askedToRestart: { pid: number; startedAt: string } | undefined;

  constructor(private readonly opts: RunnerClientOptions) {
    this.guard = opts.untrusted ? new UntrustedRunnerGuard(opts.db) : undefined;
  }

  get status(): RunnerConnectionStatus {
    return this.current;
  }

  /** Agent-facing MCP proxy URL on the runner, once configured. */
  get mcpProxyUrl(): string | null {
    return this.proxyUrl;
  }

  /** Where the runner runs, from its last `welcome`; null before one (or from older runners). */
  get hostInfo(): RunnerHostInfo | null {
    return this.where;
  }

  /** The current exec link process's pid, when the link is a local child process. */
  get linkPid(): number | undefined {
    return this.transport?.linkPid;
  }

  /**
   * Ensure a runner is live and connect. Resolves once the handshake completed; rejects with
   * `runner_unavailable` when `stop()` comes first.
   */
  async start(): Promise<void> {
    this.stopped = false;
    this.abort = new AbortController();
    await this.connectLoop();
    if (this.current.state !== "connected") throw this.unavailable("was stopped while connecting");
  }

  /** Resolve when connected (immediately if already). */
  waitForConnection(): Promise<void> {
    if (this.current.state === "connected") return Promise.resolve();
    return new Promise((resolve) => this.connectedWaiters.push(resolve));
  }

  /** Send a command and await its typed result. */
  async request<N extends RunnerCommandName>(
    command: RunnerCommandOf<N>,
    timeoutMs = 30_000,
  ): Promise<RunnerCommandResult<N>> {
    const transport = this.transport;
    if (!transport || this.current.state !== "connected") {
      throw this.unavailable("is not connected");
    }
    const id = randomUUID();
    const deadlineMs = Math.max(timeoutMs, this.opts.requestTimeoutFloorMs ?? 0);
    const sentAt = Date.now();
    const result = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RunnerCommandError("timeout", `Runner command ${command.name} timed out`));
        this.timedOut(transport, Date.now() - sentAt - deadlineMs);
      }, deadlineMs);
      this.pending.set(id, { name: command.name, resolve, reject, timer });
    });
    this.guard?.sending(command as RunnerCommand);
    try {
      transport.send({ type: "command", id, command: command as RunnerCommand });
    } catch (error) {
      // Too large for the link: fail now rather than at the timeout.
      const pending = this.pending.get(id);
      this.pending.delete(id);
      if (pending) clearTimeout(pending.timer);
      pending?.reject(new RunnerCommandError("too_large", (error as Error).message));
    }
    return commandResult(command.name as N, await result);
  }

  /**
   * Disconnect without stopping the runner (it keeps agents alive across server restarts). A
   * connection attempt in flight is cancelled and awaited, so once this resolves the client
   * never connects, records `runner.connected` or answers commands again.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.stopWatchdog();
    this.abort.abort();
    const transport = this.transport;
    this.transport = undefined;
    await transport?.close("server stopping");
    await this.attempt;
    this.failPending("client stopped");
  }

  /** Ask the runner process to exit, then disconnect. */
  async shutdownRunner(timeoutMs = 10_000): Promise<void> {
    const pid = this.runnerPid;
    if (this.current.state === "connected") {
      await this.request({ name: "runner.shutdown" }, 5_000).catch(() => undefined);
    }
    await this.stop();
    // Resolve only once the process is gone, so callers can remove the home directory.
    const deadline = Date.now() + timeoutMs;
    while (pid !== undefined && isProcessAlive(pid) && Date.now() < deadline) await sleep(50);
  }

  // ---------------------------------------------------------------- connection

  /** Connect, retrying until connected or stopped; the running attempt is kept for `stop()`. */
  private connectLoop(): Promise<void> {
    this.attempt = this.runConnectLoop(this.abort.signal);
    return this.attempt;
  }

  private async runConnectLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.connect(signal);
        this.reconnectDelay = 250;
        return; // `onClosed` restarts the loop.
      } catch (error) {
        if (signal.aborted) return; // stopped: whatever failed was cancelled
        const message = error instanceof Error ? error.message : String(error);
        this.setStatus({ ...this.current, state: "disconnected", lastError: message });
        this.opts.log?.(`runner: ${message}; retrying in ${this.reconnectDelay}ms`);
        await pause(this.reconnectDelay, signal);
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, 5_000);
      }
    }
  }

  /**
   * Open a transport (finding or starting a local runner first), handshake, resume. `signal`
   * (`stop()`) cancels the attempt at any point: the probe, the start, opening the transport or
   * the handshake, which then drops the transport.
   */
  private async connect(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    let settle: (error?: Error) => void = () => undefined;
    const handshake = new Promise<void>((resolve, reject) => {
      let settled = false;
      settle = (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", cancel);
        if (error) reject(error);
        else resolve();
      };
    });
    handshake.catch(() => undefined); // awaited below; may settle before that
    // A transport let go after a failed handshake: its end changes nothing any more.
    let abandoned = false;
    let transport: RunnerTransport | undefined;
    // `stop()` during the handshake drops the transport; once connected it closes cleanly.
    const cancel = () => {
      settle(new Error("Runner connection cancelled"));
    };
    // Whether this connection's `welcome` was accepted: events count only after it.
    let welcomed = false;
    // Agents' MCP requests over this connection, when the runner's proxy tunnels them (§11).
    const mcp = this.opts.mcpLink && this.mcpLinkServer(this.opts.mcpLink, () => transport);
    const handlers: RunnerTransportHandlers = {
      onMessage: (raw) => {
        // A connection let go for not answering: whatever it still brings is too late.
        if (transport && this.dropped.has(transport)) return;
        if (transport && transport === this.transport) this.watchdog?.heard();
        try {
          const msg = RunnerToServerMessage.parse(raw);
          if (msg.type === "welcome") {
            // A handshake that completes after `stop()` is discarded, never recorded as
            // connected; a failed handshake closes the transport (below).
            if (signal.aborted) return void settle(new Error("stopped"));
            if (welcomed) return; // one handshake per connection
            // Refused: the connect loop shows the reason as the last error and retries.
            const refused = this.welcomeRefusal(msg);
            if (refused) return void settle(new Error(refused));
            welcomed = true;
          } else if ((msg.type === "event" || msg.type === "stream") && !welcomed) {
            return;
          }
          if (msg.type === "mcp.request" || msg.type === "mcp.cancel" || msg.type === "mcp.ack") {
            if (welcomed) mcp?.receive(msg);
            return;
          }
          this.handle(msg, settle);
        } catch (error) {
          this.opts.log?.(`runner: bad message: ${(error as Error).message}`);
        }
      },
      onClose: (detail) => {
        mcp?.close();
        settle(new Error(detail ?? "Runner connection closed during handshake"));
        if (!abandoned) this.onClosed(transport, detail);
      },
      log: this.opts.log,
    };
    transport = await this.openTransport(handlers, signal);
    this.transport = transport;
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    this.send({
      type: "hello",
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      serverVersion: CODEDEN_VERSION,
    });
    // A runner that takes the connection but never answers `hello` is tried again (#703).
    const silentAfterMs = this.watchdogSettings()?.silentAfterMs;
    const unanswered =
      silentAfterMs === undefined
        ? undefined
        : setTimeout(() => settle(new Error("The runner did not answer")), silentAfterMs);
    try {
      await handshake;
    } catch (error) {
      // Rejected, stopped, or the link ended before `welcome`: leave no socket or process behind.
      abandoned = true;
      if (this.transport === transport) this.transport = undefined;
      void transport.close("handshake failed");
      throw error;
    } finally {
      clearTimeout(unanswered);
    }
  }

  private async openTransport(
    handlers: RunnerTransportHandlers,
    signal: AbortSignal,
  ): Promise<RunnerTransport> {
    const link = this.opts.link;
    if (link) return openExecTransport(link, handlers);
    const lock = await findOrStartRunner({
      home: this.opts.home,
      lockFile: this.opts.lockFile,
      launch: this.opts.launch,
      startTimeouts: this.opts.startTimeouts,
      signal,
      log: this.opts.log,
      onStarting: () => {
        // A retry after a failed start keeps showing why the previous attempt failed.
        const previous = this.current.state === "disconnected" ? this.current.lastError : null;
        this.setStatus({ ...this.current, state: "starting", lastError: previous });
      },
      onSlow: () => {
        const lastError = "The runner is taking longer than usual to start";
        this.setStatus({ ...this.current, state: "starting", lastError });
      },
    });
    this.runnerPid = lock.pid;
    return openLoopbackTransport(lock, handlers, signal);
  }

  /**
   * A transport that completed its handshake (or was mid-handshake) ended, or was let go for not
   * answering (`reason`, recorded and shown as the last error).
   */
  private onClosed(
    transport: RunnerTransport | undefined,
    detail: string | undefined,
    reason?: string,
  ): void {
    // One let go already counted as closed when it was dropped.
    if (transport && this.dropped.has(transport) && reason === undefined) return;
    // A transport a newer one replaced changes nothing (`stop` clears it before closing).
    if (this.transport !== undefined && this.transport !== transport) return;
    const wasConnected = this.current.state === "connected";
    this.transport = undefined;
    this.stopWatchdog();
    if (wasConnected && this.runnerId) {
      this.opts.store.append([
        {
          type: "runner.disconnected",
          sessionId: null,
          payload: {
            ...this.recordRef(),
            runnerId: this.runnerId,
            reason: reason ?? (this.opts.link && detail ? detail : "connection closed"),
          },
        },
      ]);
    }
    this.failPending(reason === undefined ? "connection closed" : "stopped answering");
    if (this.current.state !== "incompatible") {
      const lastError = reason ?? this.current.lastError;
      this.setStatus({ ...this.current, state: "disconnected", lastError });
    }
    if (!this.stopped && wasConnected) void this.connectLoop();
  }

  private handle(msg: RunnerToServerMessage, settle: (error?: Error) => void): void {
    switch (msg.type) {
      case "welcome":
        this.onWelcome(msg);
        settle();
        return;
      case "reject":
        this.setStatus({ ...this.current, state: "incompatible", lastError: msg.message });
        settle(new Error(`Runner rejected the connection: ${msg.message}`));
        return;
      case "result": {
        this.watchdog?.answered();
        const pending = this.pending.get(msg.id);
        if (!pending) return;
        this.pending.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.ok) pending.resolve(msg.result);
        else pending.reject(new RunnerCommandError(msg.error.code, msg.error.message));
        return;
      }
      case "event":
        this.onEvent(msg);
        return;
      case "stream":
        // An untrusted runner's stream for a pty or session that isn't its own is dropped.
        if (this.guard && !this.guard.allowsStream(msg.stream, this.runnerId)) return;
        this.opts.onStream?.(msg.stream);
        return;
      case "providers":
        // Model lists found after the handshake (discovery, sessions); broadcast to the UI.
        this.setStatus({ ...this.current, providers: msg.providers });
        return;
      case "ping":
        this.send({ type: "pong", id: msg.id });
        return;
      case "pong":
        return;
    }
  }

  /** Why this runner's `welcome` is refused (its journal id isn't its own), or `null`. */
  private welcomeRefusal(msg: RunnerWelcome): string | null {
    const recordId = this.opts.recordId ?? HOME_RUNNER_ID;
    const reason = journalIdRefusal(this.opts.db, recordId, msg.runnerId, !!this.opts.untrusted);
    if (!reason) return null;
    const name = this.opts.describe?.() ?? "Runner";
    return `${name} was refused: ${reason}`;
  }

  private onWelcome(msg: RunnerWelcome): void {
    this.runnerId = msg.runnerId;
    this.runnerProcess = { pid: msg.pid, startedAt: msg.startedAt };
    const { platform, arch, home, backend } = msg;
    this.where = platform || arch || home || backend ? { platform, arch, home, backend } : null;
    const row = this.opts.db
      .select()
      .from(runnerState)
      .where(eq(runnerState.runnerId, msg.runnerId))
      .get();
    this.lastAckedSeq = row?.lastAckedSeq ?? 0;
    const versionNote =
      msg.runnerVersion === CODEDEN_VERSION
        ? null
        : `Runner version ${msg.runnerVersion} differs from server ${CODEDEN_VERSION}`;
    this.opts.store.append([
      {
        type: "runner.connected",
        sessionId: null,
        payload: {
          ...this.recordRef(),
          runnerId: msg.runnerId,
          version: msg.runnerVersion,
          protocolVersion: msg.protocolVersion,
        },
      },
    ]);
    this.setStatus({
      state: "connected",
      runnerId: msg.runnerId,
      version: msg.runnerVersion,
      providers: msg.providers,
      lastError: versionNote,
    });
    this.send({ type: "resume", lastAckedSeq: this.lastAckedSeq });
    if (this.transport) this.startWatchdog(this.transport);
    this.afterHandshake(msg);
    const waiters = this.connectedWaiters;
    this.connectedWaiters = [];
    for (const w of waiters) w();
  }

  /**
   * Push runtime config, and on a version mismatch ask the runner to drain and exit
   * (§4.2): it finishes or interrupts running turns, closes sessions (resumable through
   * their resume tokens) and exits; the reconnect loop then starts a current runner.
   */
  private afterHandshake(msg: RunnerWelcome): void {
    const log = this.opts.log;
    const mismatch = msg.runnerVersion !== CODEDEN_VERSION && this.opts.launch !== null;
    // The proxy tunnels over this connection, or forwards to the server's loopback `/mcp`.
    const mcpUpstreamUrl = this.opts.mcpLink ? null : this.opts.mcpUpstreamUrl;
    const configured =
      mcpUpstreamUrl !== undefined
        ? this.request({
            name: "runner.configure",
            mcpUpstreamUrl,
            ...(this.opts.mcpLink ? { mcpLink: true } : {}),
          })
            .then((r) => {
              this.proxyUrl = r.mcpProxyUrl;
            })
            .catch((error: unknown) => log?.(`runner: configure failed: ${String(error)}`))
        : Promise.resolve();
    if (!mismatch && !msg.draining) {
      void configured.then(() => {
        if (this.runnerId === msg.runnerId && this.current.state === "connected") {
          this.opts.onReady?.(msg.runnerId);
        }
      });
    }
    if (mismatch && !msg.draining) {
      log?.(`runner: version ${msg.runnerVersion} != ${CODEDEN_VERSION}; draining for restart`);
      this.request({
        name: "runner.drain",
        reason: `upgrade to ${CODEDEN_VERSION}`,
        exitWhenDrained: true,
        timeoutMs: this.opts.drainTimeoutMs,
      }).catch((error: unknown) => log?.(`runner: drain failed: ${String(error)}`));
    }
  }

  /** Persist a durable event and its ack position atomically, then ack. */
  private onEvent(msg: RunnerEventMessage): void {
    const runnerId = this.runnerId;
    if (!runnerId) return;
    if (msg.seq > this.lastAckedSeq) {
      try {
        const guard = this.guard;
        const { refused } = ingestRunnerEvent(this.opts.db, this.opts.store, runnerId, msg, {
          recordId: this.opts.recordId,
          untrusted: !!guard,
          ownsPty: guard && ((ptyId) => guard.ownsPty(ptyId)),
        });
        // Acked like any other, so the runner stops redelivering it, but never stored.
        if (refused) {
          this.opts.log?.(`runner: dropped event ${msg.seq} (${msg.event.kind}): ${refused}`);
        } else if (msg.event.kind === "pty.exited") {
          guard?.ptyExited(msg.event.ptyId);
        }
      } catch (error) {
        // Not acked: the runner keeps it journaled and redelivers it after a reconnect.
        this.opts.log?.(`runner: failed to store event ${msg.seq}: ${String(error)}`);
        return;
      }
      this.lastAckedSeq = msg.seq;
    }
    this.send({ type: "ack", seq: msg.seq });
  }

  /**
   * Answers one connection's `mcp.request`s. An untrusted runner may only use tokens of
   * sessions routed to it (as its events); any other is answered as an invalid token.
   */
  private mcpLinkServer(
    handler: McpHandler,
    transport: () => RunnerTransport | undefined,
  ): McpLinkServer {
    const { log } = this.opts;
    const guard = this.guard;
    return new McpLinkServer({
      handler,
      send: (frame) => {
        try {
          transport()?.send(frame);
        } catch (error) {
          log?.(`runner: ${(error as Error).message}`);
        }
      },
      accept:
        guard &&
        ((claims) => {
          if (guard.servesSession(claims.sessionId, this.runnerId)) return true;
          log?.(`runner: refused an MCP token of session ${claims.sessionId}, not routed to it`);
          return false;
        }),
      log,
    });
  }

  /** Protocol housekeeping (hello, resume, acks, pongs): small, and dropped when closed. */
  private send(msg: ServerToRunnerMessage): void {
    try {
      this.transport?.send(msg);
    } catch (error) {
      this.opts.log?.(`runner: ${(error as Error).message}`);
    }
  }

  // ---------------------------------------------------------------- watchdog (#703)

  /** The watchdog's thresholds, never below what the request floor allows; none when off. */
  private watchdogSettings(): RunnerWatchdogOptions | undefined {
    if (this.opts.watchdog === false) return undefined;
    const floor = this.opts.requestTimeoutFloorMs ?? 0;
    const settings = { ...DEFAULT_RUNNER_WATCHDOG, ...this.opts.watchdog };
    return {
      ...settings,
      silentAfterMs: Math.max(settings.silentAfterMs, 2 * floor),
      stuckAfterMs: Math.max(settings.stuckAfterMs, 3 * floor),
    };
  }

  /** Ping the runner while this connection lasts; let it go once the runner stops answering. */
  private startWatchdog(transport: RunnerTransport): void {
    this.stopWatchdog();
    const settings = this.watchdogSettings();
    if (!settings) return;
    const watchdog = new RunnerWatchdog(settings);
    this.watchdog = watchdog;
    this.heartbeat = setInterval(() => {
      if (this.transport !== transport) return this.stopWatchdog();
      if (watchdog.check() === "silent") return this.unresponsive(transport, "silent");
      watchdog.pinged();
      this.send({ type: "ping", id: randomUUID() });
    }, settings.pingEveryMs);
    this.heartbeat.unref?.();
  }

  private stopWatchdog(): void {
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    this.watchdog = undefined;
  }

  /** A command sent on `transport` timed out, `lateMs` after its deadline. */
  private timedOut(transport: RunnerTransport, lateMs: number): void {
    if (this.transport !== transport) return;
    if (this.watchdog?.timedOut(lateMs) === "stuck") this.unresponsive(transport, "stuck");
  }

  /**
   * The runner stopped answering on `transport`. The connection is let go at once, as if it had
   * closed (pending commands fail, `runner.disconnected` is recorded), and the client reconnects:
   * a runner that doesn't answer `/health` either is replaced by a new one, which stops it
   * (§4.2), and the sessions it cut off are resumed. One whose commands are stuck but that still
   * answers is asked to restart first: it is the home runner, which the server starts again.
   */
  private unresponsive(transport: RunnerTransport, why: WatchdogVerdict): void {
    if (this.transport !== transport) return;
    const settings = this.watchdog?.opts ?? DEFAULT_RUNNER_WATCHDOG;
    const restart = why === "stuck" && this.opts.launch !== null && !this.opts.link;
    const reason =
      why === "silent"
        ? `The runner stopped answering (no reply for ${Math.round(settings.silentAfterMs / 1000)} s)`
        : `The runner's commands kept timing out (none answered for ${Math.round(settings.stuckAfterMs / 60_000)} min)`;
    this.opts.log?.(`runner: ${reason}; ${restart ? "restarting it" : "reconnecting"}`);
    if (restart) this.restartStuck(transport);
    this.dropped.add(transport);
    this.onClosed(transport, undefined, reason);
    void transport.close("not answering").catch(() => undefined);
  }

  /**
   * Ask a runner whose commands hang to shut down (it removes its lock first, so reconnecting
   * starts a new one). The same process stuck again after that is ended.
   */
  private restartStuck(transport: RunnerTransport): void {
    const runner = this.runnerProcess;
    if (!runner) return;
    const asked = this.askedToRestart;
    if (asked?.pid === runner.pid && asked.startedAt === runner.startedAt) {
      // The lock names it too, so it is the runner this server found, never a reused pid.
      if (this.runnerPid === runner.pid && isProcessAlive(runner.pid)) {
        this.opts.log?.(`runner: pid ${runner.pid} did not restart when asked; ending it`);
        try {
          process.kill(runner.pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      return;
    }
    this.askedToRestart = runner;
    try {
      transport.send({ type: "command", id: randomUUID(), command: { name: "runner.shutdown" } });
    } catch {
      // closed meanwhile: reconnecting finds out
    }
  }

  private failPending(reason: string): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(this.unavailable(reason));
      this.pending.delete(id);
    }
  }

  /**
   * `runner_unavailable`: "Runner is not connected" for the home runner, "Runner rn-1 (docker,
   * runner r-1) is not connected" for another one.
   */
  private unavailable(what: string): RunnerCommandError {
    const name = this.opts.describe?.() ?? "Runner";
    return new RunnerCommandError("runner_unavailable", `${name} ${what}`);
  }

  /** The record id for this runner's `runner.*` events (none for the home runner's default). */
  private recordRef(): { id?: string } {
    return this.opts.recordId ? { id: this.opts.recordId } : {};
  }

  private setStatus(status: RunnerConnectionStatus): void {
    this.current = status;
    this.opts.onStatus?.(status);
  }
}
