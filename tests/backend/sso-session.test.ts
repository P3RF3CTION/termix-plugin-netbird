// The SSO session outlives an IdP outage and parallel requests.
import { beforeEach, describe, expect, it } from "vitest";
import {
  createMockCtx,
  type MockPluginContext,
} from "@termix-ssh/plugin-sdk/testing";
import type { PluginManifest } from "@termix-ssh/plugin-sdk/manifest";
import manifestJson from "../../manifest.json";
import {
  authStatus,
  clearCachedToken,
  forgetSso,
  resolveCredential,
  ssoToken,
  startSession,
} from "../../src/backend/auth.js";
import { REFRESH_SECRET } from "../../src/backend/oidc.js";

const manifest = manifestJson as unknown as PluginManifest;
const ISSUER = "https://idp-session.example.com";
const USER = "user-1";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

let mock: MockPluginContext;
let answer: (refreshToken: string) => Response | Promise<Response>;

beforeEach(async () => {
  clearCachedToken(USER);
  mock = createMockCtx({
    sandbox: true,
    pluginId: manifest.id,
    manifest,
    capabilities: manifest.capabilities,
    fetch: async (url, init) => {
      if (url.endsWith("/.well-known/openid-configuration")) {
        return json({
          authorization_endpoint: `${ISSUER}/auth`,
          token_endpoint: `${ISSUER}/token`,
        });
      }
      const form = new URLSearchParams(init?.body ?? "");
      return answer(form.get("refresh_token") ?? "");
    },
  });
  mock.setActor(USER);
  await mock.ctx.settings.set("authMode", "user-or-service");
  await mock.ctx.settings.set("oidcIssuer", ISSUER);
  await mock.ctx.settings.set("oidcClientId", "netbird");
  await mock.ctx.secrets.set(REFRESH_SECRET, "rt-1");
});

describe("SSO session renewal", () => {
  it("keeps the session while the identity provider is down", async () => {
    answer = () => json({}, 503);
    expect(await ssoToken(mock.ctx, USER)).toBeNull();
    answer = () => {
      throw new Error("connect ECONNREFUSED");
    };
    expect(await ssoToken(mock.ctx, USER)).toBeNull();
    expect(await mock.ctx.secrets.get(REFRESH_SECRET)).toBe("rt-1");

    answer = () => json({ access_token: "at-1", expires_in: 600 });
    expect(await ssoToken(mock.ctx, USER)).toBe("at-1");
  });

  it("drops the session when the refresh token is no longer valid", async () => {
    answer = () => json({ error: "invalid_grant" }, 400);
    expect(await ssoToken(mock.ctx, USER)).toBeNull();
    expect(await mock.ctx.secrets.get(REFRESH_SECRET)).toBeNull();
  });

  it("uses a rotating refresh token once for parallel requests", async () => {
    let valid = "rt-1";
    let count = 1;
    answer = async (token) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (token !== valid) return json({ error: "invalid_grant" }, 400);
      valid = `rt-${++count}`;
      return json({
        access_token: "at-1",
        refresh_token: valid,
        expires_in: 600,
      });
    };
    const tokens = await Promise.all([
      ssoToken(mock.ctx, USER),
      ssoToken(mock.ctx, USER),
      ssoToken(mock.ctx, USER),
    ]);
    expect(tokens).toEqual(["at-1", "at-1", "at-1"]);
    expect(await mock.ctx.secrets.get(REFRESH_SECRET)).toBe("rt-2");
  });

  it("stays signed out when a renewal was running at sign-out", async () => {
    let finish = (_: Response) => {};
    let asked = () => {};
    const request = new Promise<void>((resolve) => (asked = resolve));
    answer = () => {
      asked();
      return new Promise((resolve) => (finish = resolve));
    };
    const running = ssoToken(mock.ctx, USER);
    await request;
    await forgetSso(mock.ctx, USER);
    finish(
      json({
        access_token: "at-old",
        refresh_token: "rt-old",
        expires_in: 600,
      }),
    );

    expect(await running).toBeNull();
    expect(await mock.ctx.secrets.get(REFRESH_SECRET)).toBeNull();
    expect(await ssoToken(mock.ctx, USER)).toBeNull();
  });

  it("keeps a new sign-in when the old session's renewal fails late", async () => {
    let finish = (_: Response) => {};
    let asked = () => {};
    const request = new Promise<void>((resolve) => (asked = resolve));
    answer = () => {
      asked();
      return new Promise((resolve) => (finish = resolve));
    };
    const running = ssoToken(mock.ctx, USER);
    await request;
    startSession(USER, "at-new", 600);
    await mock.ctx.secrets.set(REFRESH_SECRET, "rt-new");
    finish(json({ error: "invalid_grant" }, 400));

    expect(await running).toBeNull();
    expect(await ssoToken(mock.ctx, USER)).toBe("at-new");
    expect(await mock.ctx.secrets.get(REFRESH_SECRET)).toBe("rt-new");
  });

  it("falls back instead of throwing when the issuer setting is not valid", async () => {
    await mock.ctx.settings.set("oidcIssuer", "http://idp.example.com");
    await mock.ctx.settings.set("apiToken", "nbp_service");
    expect((await resolveCredential(mock.ctx, USER))?.source).toBe("service");
    expect((await authStatus(mock.ctx, USER)).ssoAvailable).toBe(false);
  });
});
