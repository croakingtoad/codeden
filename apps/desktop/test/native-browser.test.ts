import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_RELAY_SECRET_HEADER } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import {
  allowViewPermission,
  browserUserAgent,
  partitionName,
  uniquePath,
} from "../src/main/browser/policy";
import type { CdpRelay } from "../src/main/browser/relay";
import { acceptRelayRequest } from "../src/main/browser/relay-server";
import { isAllowedBrowserUrl, isExternalOnlyUrl } from "../src/main/browser/urls";

describe("what native views may do", () => {
  it("allows the web, about:blank and data/blob documents; nothing local or internal", () => {
    for (const ok of [
      "http://localhost:5173/",
      "https://example.com/a?b",
      "about:blank",
      "data:text/html,hi",
      "blob:http://localhost/abc",
    ]) {
      expect(isAllowedBrowserUrl(ok)).toBe(true);
    }
    for (const bad of [
      "file:///etc/passwd",
      "chrome://settings",
      "edge://flags",
      "devtools://devtools/bundled/inspector.html",
      "javascript:alert(1)",
      "about:config",
      "view-source:http://x",
      "not a url",
    ]) {
      expect(isAllowedBrowserUrl(bad)).toBe(false);
    }
    expect(isExternalOnlyUrl("mailto:me@example.com")).toBe(true);
    expect(isExternalOnlyUrl("https://example.com")).toBe(false);
  });

  it("grants only clipboard writes", () => {
    expect(allowViewPermission("clipboard-sanitized-write")).toBe(true);
    for (const p of [
      "media",
      "geolocation",
      "notifications",
      "fullscreen",
      "hid",
      "openExternal",
    ]) {
      expect(allowViewPermission(p)).toBe(false);
    }
  });

  it("looks like Chrome, keeps sessions apart and never overwrites downloads", () => {
    expect(
      browserUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) codeden/0.5.0 Chrome/156.0.0.0 Electron/45.2.3 Safari/537.36",
      ),
    ).toBe(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
    );
    expect(partitionName("s1")).toBe("codeden-browser:s1");
    expect(partitionName("s1")).not.toMatch(/^persist:/);
    const dir = mkdtempSync(join(tmpdir(), "codeden-dl-"));
    try {
      expect(uniquePath(dir, "report.pdf")).toBe(join(dir, "report.pdf"));
      writeFileSync(join(dir, "report.pdf"), "");
      writeFileSync(join(dir, "report (1).pdf"), "");
      expect(uniquePath(dir, "report.pdf")).toBe(join(dir, "report (2).pdf"));
      expect(uniquePath(dir, "../../evil.sh")).toBe(join(dir, "evil.sh"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("relay connections", () => {
  const relay = {} as CdpRelay;
  const lookup = (id: string) => (id === "s1" ? { relay, secret: "s".repeat(64) } : null);
  const req = (over: { url?: string; headers?: Record<string, string>; address?: string }) => ({
    url: over.url ?? "/cdp/s1",
    headers: { [BROWSER_RELAY_SECRET_HEADER]: "s".repeat(64), ...over.headers },
    socket: { remoteAddress: over.address ?? "127.0.0.1" },
  });

  it("accept the runner: right path, secret, loopback, no Origin", () => {
    expect(acceptRelayRequest(req({}), lookup)?.relay).toBe(relay);
  });

  it("refuse anything else", () => {
    expect(acceptRelayRequest(req({ url: "/cdp/s2" }), lookup)).toBeNull();
    expect(acceptRelayRequest(req({ url: "/json/version" }), lookup)).toBeNull();
    expect(
      acceptRelayRequest(req({ headers: { [BROWSER_RELAY_SECRET_HEADER]: "wrong" } }), lookup),
    ).toBeNull();
    expect(
      acceptRelayRequest(req({ headers: { origin: "http://evil.example" } }), lookup),
    ).toBeNull();
    expect(acceptRelayRequest(req({ address: "192.168.1.20" }), lookup)).toBeNull();
    const noSecret = req({});
    delete (noSecret.headers as Record<string, string>)[BROWSER_RELAY_SECRET_HEADER];
    expect(acceptRelayRequest(noSecret, lookup)).toBeNull();
  });
});
