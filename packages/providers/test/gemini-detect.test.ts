import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readGeminiAuth } from "../src/gemini/auth";
import { clearExecutableCache } from "../src/util/locate";

afterEach(() => {
  for (const key of ["FAKE_GEMINI_VERSION", "FAKE_GEMINI_NO_ACP"]) delete process.env[key];
  clearExecutableCache();
});

describe("readGeminiAuth", () => {
  const home = () => mkdtempSync(join(tmpdir(), "codeden-gemini-home-"));

  it("reads the selected method (with comments, or the older key) and the account, never the credentials", () => {
    const dir = home();
    mkdirSync(join(dir, ".gemini"));
    writeFileSync(
      join(dir, ".gemini", "settings.json"),
      '{\n  // signed in with Google\n  "security": { "auth": { "selectedType": "oauth-personal", }, },\n}',
    );
    writeFileSync(
      join(dir, ".gemini", "google_accounts.json"),
      JSON.stringify({ active: "dev@example.com", old: [] }),
    );
    writeFileSync(join(dir, ".gemini", "oauth_creds.json"), '{"access_token":"secret-token"}');
    const auth = readGeminiAuth({ home: dir, env: {} });
    expect(auth).toEqual({
      loggedIn: true,
      authMethod: "oauth-personal",
      account: "dev@example.com",
    });
    expect(JSON.stringify(auth)).not.toContain("secret");

    const legacy = home();
    mkdirSync(join(legacy, ".gemini"));
    writeFileSync(
      join(legacy, ".gemini", "settings.json"),
      JSON.stringify({ selectedAuthType: "gemini-api-key" }),
    );
    expect(readGeminiAuth({ home: legacy, env: { GEMINI_API_KEY: "k" } })).toMatchObject({
      loggedIn: true,
      authMethod: "gemini-api-key",
    });
  });
});
