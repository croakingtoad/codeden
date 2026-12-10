import { CODEDEN_VERSION, ItsaplanBaseUrl } from "@codeden/contracts";
import { errorMessage, ServiceError } from "../../errors";
import type { SecretStore } from "../../secrets";

const RECONNECT = "Reconnect itsaplan in Settings → Integrations.";

/** itsaplan is not connected (no key in the keychain), or rejected the key. */
export class ItsaplanNotConnectedError extends ServiceError {
  constructor(message = `itsaplan is not connected. ${RECONNECT}`) {
    super(409, "itsaplan_not_connected", message);
    this.name = "ItsaplanNotConnectedError";
  }
}

/** The per-key rate limit was hit; retry after `resetAt` (epoch ms). */
export class ItsaplanRateLimitError extends ServiceError {
  constructor(readonly resetAt: number) {
    super(
      503,
      "itsaplan_rate_limited",
      `itsaplan rate limit reached until ${new Date(resetAt).toISOString()}`,
    );
    this.name = "ItsaplanRateLimitError";
  }
}

export interface ItsaplanClientDeps {
  /** The keychain; the API key is `itsaplan.token`. */
  secrets: SecretStore;
  /** API base URL, e.g. `http://localhost:3000/api`. */
  baseUrl: string;
  /** Tests pass a fake itsaplan. */
  fetch?: typeof fetch;
  /** Give up on a request after this long (`itsaplan_unreachable`); default: no limit. */
  timeoutMs?: number;
  /**
   * Throws when the key must not go to `baseUrl` now. Runs before the key is read and again
   * right before each request, so a key read for one URL is never sent once that changed.
   */
  guard?: () => void;
}

type Query = Record<string, string | number | boolean | undefined>;

/** How long to wait after a 429 without `retry-after` (itsaplan's window is a fixed minute). */
const RATE_LIMIT_WAIT_MS = 60_000;

/**
 * itsaplan's REST API with the same semantics as `GithubClient`: the key comes from the keychain
 * (cached in memory only, never put in an agent's environment), a 401 reads the keychain again
 * once in case the key was replaced, rate limits become `ItsaplanRateLimitError`, and other
 * failures become `ServiceError`s with itsaplan's message. Auth is the `x-api-key` header:
 * itsaplan's REST routes don't accept `Authorization: Bearer`.
 */
export class ItsaplanClient {
  private key: string | null = null;
  /** Bumped whenever the cached key is cleared, so a read that started earlier isn't cached (CDEN-323). */
  private keyGeneration = 0;

  constructor(private readonly deps: ItsaplanClientDeps) {
    if (!ItsaplanBaseUrl.safeParse(deps.baseUrl).success) {
      throw new ServiceError(
        400,
        "itsaplan_invalid_url",
        "itsaplan base URL is not valid: enter an http:// or https:// URL",
      );
    }
  }

  get<T>(path: string, query?: Query): Promise<T> {
    return this.request<T>("GET", path, { query });
  }

  post<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("POST", path, { body });
  }

  patch<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("PATCH", path, { body });
  }

  delete<T>(path: string): Promise<T> {
    return this.request<T>("DELETE", path, {});
  }

  /** Forget the cached key (after the user disconnects or replaces it). */
  invalidate(): void {
    this.forgetKey();
  }

  /** A JSON request; resolves to the parsed body, or `undefined` for an empty one (204). */
  async request<T>(
    method: string,
    path: string,
    opts: { query?: Query; body?: unknown },
  ): Promise<T> {
    const key = await this.loadKey();
    if (!key) throw new ItsaplanNotConnectedError();
    let res = await this.send(method, path, opts, key);
    if (res.status === 401) {
      // The key was revoked or replaced in the keychain: read it again once.
      this.forgetKey();
      const fresh = await this.loadKey();
      if (!fresh || fresh === key) throw rejected();
      res = await this.send(method, path, opts, fresh);
      if (res.status === 401) {
        this.forgetKey();
        throw rejected();
      }
    }
    if (!res.ok) throw await toItsaplanError(res);
    const text = await res.text();
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ServiceError(
        502,
        "itsaplan_error",
        "itsaplan returned a response that is not JSON",
      );
    }
  }

  private forgetKey(): void {
    this.key = null;
    this.keyGeneration++;
  }

  private async loadKey(): Promise<string | null> {
    this.deps.guard?.();
    if (this.key) return this.key;
    const generation = this.keyGeneration;
    const key = (await this.deps.secrets.get("itsaplan.token"))?.trim() || null;
    // CDEN-323: the key was cleared while this read was pending, so it may predate a newer save.
    // Use it for this call only (a stale key just meets the 401 retry) but don't cache it.
    if (generation !== this.keyGeneration) return key;
    this.key ??= key;
    return this.key;
  }

  private async send(
    method: string,
    path: string,
    opts: { query?: Query; body?: unknown },
    key: string,
  ): Promise<Response> {
    // The constructor checked the base URL, so appending a path can't make it invalid.
    const url = new URL(this.deps.baseUrl.replace(/\/+$/, "") + path);
    for (const [name, value] of Object.entries(opts.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const headers: Record<string, string> = {
      accept: "application/json",
      "user-agent": `codeden/${CODEDEN_VERSION}`,
      "x-api-key": key,
    };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    this.deps.guard?.();
    try {
      return await (this.deps.fetch ?? fetch)(url, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: this.deps.timeoutMs ? AbortSignal.timeout(this.deps.timeoutMs) : undefined,
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      throw new ServiceError(
        502,
        "itsaplan_unreachable",
        timedOut
          ? `itsaplan did not answer within ${Math.round((this.deps.timeoutMs ?? 0) / 1000)} s`
          : `itsaplan request failed: ${errorMessage(error)}`,
      );
    }
  }
}

function rejected(): ItsaplanNotConnectedError {
  return new ItsaplanNotConnectedError(`itsaplan rejected the API key. ${RECONNECT}`);
}

/**
 * Map a failed response to a `ServiceError`. A 429 becomes `ItsaplanRateLimitError`, waiting
 * `retry-after` seconds, else a minute (the same policy as `toGithubError`).
 */
export async function toItsaplanError(res: Response): Promise<Error> {
  if (res.status === 429) {
    const seconds = Number(res.headers.get("retry-after") ?? Number.NaN);
    const waitMs = seconds >= 0 ? seconds * 1000 : RATE_LIMIT_WAIT_MS;
    return new ItsaplanRateLimitError(Date.now() + waitMs);
  }
  let message = `${res.status} ${res.statusText}`.trim();
  let code: unknown;
  try {
    const body = (await res.json()) as { error?: unknown; code?: unknown };
    if (typeof body?.error === "string") message = body.error;
    code = body?.code;
  } catch {
    // Not JSON: keep the status line.
  }
  message = `itsaplan: ${message}`;
  if (res.status === 404) return new ServiceError(404, "itsaplan_not_found", message);
  if (res.status === 403) return new ServiceError(403, "itsaplan_forbidden", message);
  if (res.status === 409) {
    // Completing an issue with open checklist items (FR-W2) is a conflict callers branch on.
    const checklist = code === "checklist_open";
    return new ServiceError(
      409,
      checklist ? "itsaplan_checklist_open" : "itsaplan_conflict",
      message,
    );
  }
  if (res.status === 400 || res.status === 422) {
    return new ServiceError(422, "itsaplan_validation", message);
  }
  return new ServiceError(502, "itsaplan_error", message);
}
