import { describe, expect, it } from "vitest";
import { CdpRelay, type Json, type RelayHost, type RelayTarget } from "../src/main/browser/relay";

type Listener = (method: string, params: Json, child?: string) => void;

/** A view whose CDP answers are scripted (or never come). */
class FakeTarget implements RelayTarget {
  gone = false;
  readonly sent: { method: string; params: Json | undefined; child?: string }[] = [];
  private readonly listeners = new Set<Listener>();
  private readonly goneListeners = new Set<() => void>();
  /** Methods that never answer (a capture of a removed view). */
  hang = new Set<string>();

  constructor(
    readonly targetId: string,
    private readonly address = "http://localhost:5173/",
    readonly openerId?: string,
  ) {}

  url() {
    return this.address;
  }
  title() {
    return `Title ${this.targetId}`;
  }
  send(method: string, params: Json | undefined, child?: string): Promise<unknown> {
    this.sent.push({ method, params, child });
    if (this.hang.has(method)) return new Promise(() => {});
    if (method === "Fail.me") return Promise.reject(new Error("Boom"));
    return Promise.resolve({ echoed: method, child: child ?? null });
  }
  onEvent(l: Listener) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  onGone(l: () => void) {
    this.goneListeners.add(l);
    return () => this.goneListeners.delete(l);
  }
  emit(method: string, params: Json, child?: string) {
    for (const l of this.listeners) l(method, params, child);
  }
  close() {
    this.gone = true;
    for (const l of this.goneListeners) l();
  }
}

class FakeHost implements RelayHost {
  readonly list: FakeTarget[] = [];
  readonly activated: string[] = [];
  private readonly added = new Set<(t: RelayTarget) => void>();
  private next = 1;
  targets() {
    return this.list;
  }
  async createTarget(url: string) {
    const t = new FakeTarget(`T${this.next++}`, url);
    this.list.push(t);
    for (const l of this.added) l(t);
    return t;
  }
  async closeTarget(target: RelayTarget) {
    const i = this.list.indexOf(target as FakeTarget);
    if (i >= 0) this.list.splice(i, 1);
    (target as FakeTarget).close();
  }
  activateTarget(target: RelayTarget) {
    this.activated.push(target.targetId);
  }
  onTargetAdded(l: (t: RelayTarget) => void) {
    this.added.add(l);
    return () => this.added.delete(l);
  }
}

interface Message {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
  sessionId?: string;
}

/** A CDP client of the relay: sends commands, collects everything it receives. */
function client(relay: CdpRelay) {
  const inbox: Message[] = [];
  let closed = false;
  const conn = relay.connect({
    send: (data) => inbox.push(JSON.parse(data)),
    close: () => {
      closed = true;
    },
  });
  let id = 0;
  const tick = () => new Promise((r) => setTimeout(r, 0));
  return {
    inbox,
    get closed() {
      return closed;
    },
    close: () => conn.close(),
    async send(method: string, params: Json = {}, sessionId?: string): Promise<Message> {
      const msgId = ++id;
      conn.receive(JSON.stringify({ id: msgId, method, params, sessionId }));
      for (let i = 0; i < 50; i++) {
        const reply = inbox.find((m) => m.id === msgId);
        if (reply) return reply;
        await tick();
      }
      return { id: msgId, error: { code: 0, message: "no reply" } };
    },
    events: (method: string) => inbox.filter((m) => m.method === method),
  };
}

const opts = { product: "Chrome/156.0", userAgent: "Mozilla/5.0 Chrome/156.0" };

describe("CDP relay: a browser endpoint that knows one session's views", () => {
  it("sees only its own session: other targets, contexts and system calls are refused", async () => {
    const mine = new FakeHost();
    const theirs = new FakeHost();
    await mine.createTarget("http://localhost:5173/");
    const other = await theirs.createTarget("http://localhost:5173/secret");
    const c = client(new CdpRelay(mine, opts));
    expect((await c.send("Target.getTargets")).result?.targetInfos).toEqual([
      expect.objectContaining({ targetId: "T1" }),
    ]);
    for (const method of ["Target.attachToTarget", "Target.closeTarget", "Target.activateTarget"]) {
      const reply = await c.send(method, { targetId: other.targetId === "T1" ? "nope" : "T9" });
      expect(reply.error?.message).toMatch(/No target/);
    }
    expect((await c.send("Target.createBrowserContext")).error?.code).toBe(-32601);
    expect((await c.send("SystemInfo.getProcessInfo")).error?.code).toBe(-32601);
    expect((await c.send("Page.navigate", { url: "x" }, "made-up-session")).error?.message).toMatch(
      /No session/,
    );
  });

  it("refuses browser-internal pages and local files, and keeps the user's colour scheme", async () => {
    const host = new FakeHost();
    const c = client(new CdpRelay(host, opts));
    await c.send("Target.setAutoAttach", { autoAttach: true, flatten: true });
    for (const url of ["chrome://settings", "file:///etc/passwd", "devtools://devtools/x"]) {
      expect((await c.send("Target.createTarget", { url })).error?.message).toMatch(/not allowed/);
    }
    await c.send("Target.createTarget", { url: "about:blank" });
    const page = c.events("Target.attachedToTarget")[0]?.params?.sessionId as string;
    const target = host.list[0] as FakeTarget;
    for (const url of ["file:///C:/Windows/win.ini", "edge://flags", "javascript:alert(1)"]) {
      expect((await c.send("Page.navigate", { url }, page)).error?.message).toMatch(/not allowed/);
    }
    expect((await c.send("Page.navigate", { url: "http://localhost:3000/" }, page)).result).toEqual(
      { echoed: "Page.navigate", child: null },
    );
    expect((await c.send("Emulation.setEmulatedMedia", { media: "" }, page)).result).toEqual({});
    expect(target.sent.map((s) => s.method)).toEqual(["Page.navigate"]);
  });
});
