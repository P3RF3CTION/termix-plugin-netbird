import type { Request, Response, Router } from "express";
import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import {
  authStatus,
  forgetSso,
  resolveCredential,
  startSession,
  type AuthStatus,
  type CredentialSource,
  type NetbirdCredential,
} from "./auth.js";
import {
  isPeerId,
  loadPeersAndPolicies,
  NetbirdApiError,
  netbirdGet,
  whoAmI,
  type NetbirdIdentity,
} from "./netbird-api.js";
import {
  buildAuthorizeUrl,
  checkIdToken,
  discover,
  DONE_PREFIX,
  exchangeCode,
  type FinishedLogin,
  randomToken,
  readOidcConfig,
  STATE_PREFIX,
  STATE_TTL_MS,
  sweepStates,
  type PendingLogin,
} from "./oidc.js";
import {
  reconcile,
  type HostFinding,
  type ReconcileAction,
} from "./reconcile.js";
import {
  evaluate,
  explain,
  findPeer,
  type Explanation,
  type NetbirdPeer,
  type Reachability,
} from "./reachability.js";

export const CALLBACK_PATH = "/auth/callback";

/** NetBird roles that may read every peer of the account. */
const FULL_VIEW_ROLES = new Set([
  "owner",
  "admin",
  "auditor",
  "network_admin",
  "agent_network_admin",
  "usage_viewer",
]);

export interface PeerView {
  id: string;
  name: string;
  ip: string;
  dnsLabel: string;
  os: string;
  connected: boolean;
  lastSeen: string | null;
  groups: string[];
  sshPort: number;
  reachability: Reachability;
  /** A Termix host with this IP and port exists for the user. */
  imported: boolean;
  /** NetBird's own SSH server runs on the peer. */
  sshEnabled: boolean;
  /** The peer's login expired; it is offline until someone logs in again. */
  loginExpired: boolean;
  /** The peer waits for an admin to approve it in NetBird. */
  approvalRequired: boolean;
}

export interface PeersResponse {
  configured: boolean;
  /** Which credential was used; null when none fits. */
  source: CredentialSource | null;
  termixPeer: string | null;
  /** The Termix peer setting is filled in but matches no peer. */
  termixPeerMissing: boolean;
  /** False when the credential may list peers but not read policies. */
  policiesReadable: boolean;
  peers: PeerView[];
  /** Who the credential belongs to in NetBird, when the server says. */
  identity?: NetbirdIdentity | null;
  /**
   * The credential's NetBird role is "user": NetBird lists only that user's
   * own peers, so the list can be shorter than with the service token.
   */
  restricted?: boolean;
  /** NetBird rejected the user's own sign-in and the service token was used. */
  fallbackFrom?: CredentialSource | null;
  /**
   * token: NetBird rejected the credential. forbidden: it is valid but may
   * not list peers (for example regular users are blocked in NetBird).
   */
  error?: "token" | "api" | "signin" | "forbidden";
}

export interface PeerDetail {
  id: string;
  name: string;
  ip: string;
  connectionIp: string | null;
  dnsLabel: string;
  extraDnsLabels: string[];
  hostname: string;
  os: string;
  kernel: string;
  version: string;
  connected: boolean;
  lastSeen: string | null;
  lastLogin: string | null;
  location: string | null;
  loginExpirationEnabled: boolean;
  loginExpired: boolean;
  approvalRequired: boolean;
  ephemeral: boolean;
  sshServerEnabled: boolean;
  accessiblePeers: number | null;
  groups: string[];
  explanation: Explanation;
  policiesReadable: boolean;
}

export interface ReconcileResponse {
  findings: HostFinding[];
  /** False when the credential may not see every peer (role "user"). */
  complete: boolean;
  staleDays: number;
}

export interface ReconcileApplyResult {
  updated: Array<{ hostId: number; ip: string }>;
  deleted: Array<{ hostId: number }>;
  /** stale: the server no longer finds this action for the host. */
  skipped: Array<{ hostId: number; reason: "stale" | "exists" }>;
  failed: Array<{ hostId: number }>;
}

export interface ImportResult {
  created: Array<{ peerId: string; hostId: number; name: string }>;
  skipped: Array<{ peerId: string; reason: "exists" | "no-ip" | "unknown" }>;
  failed: Array<{ peerId: string }>;
}

function clampPort(value: unknown, fallback = 22): number {
  const n =
    typeof value === "number"
      ? value
      : Number.parseInt(String(value ?? ""), 10);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

/** "22, 3389,5900" -> [22, 3389, 5900]; invalid entries are dropped. */
export function parsePorts(raw: unknown): number[] {
  return String(raw ?? "")
    .split(/[\s,;]+/)
    .map((v) => Number.parseInt(v, 10))
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 65535);
}

function plainIp(ip: string | undefined): string {
  return (ip ?? "").split("/")[0];
}

function groupNames(peer: NetbirdPeer): string[] {
  return (peer.groups ?? []).map((g) => g.name).filter((n) => n !== "All");
}

function sendError(res: Response, err: unknown, ctx: PluginContext) {
  const status = err instanceof NetbirdApiError ? err.status : 502;
  ctx.log.warn(`NetBird request failed: ${(err as Error).message}`);
  if (status === 401) return res.status(401).json({ error: "token" });
  if (status === 403) return res.status(403).json({ error: "forbidden" });
  if (status === 404) return res.status(404).json({ error: "not-found" });
  return res.status(502).json({ error: "api" });
}

function callbackPage(message: string): string {
  // Plugin API 2: Termix opens the IdP in a tab of its own, without an
  // opener, so there is nobody to post a message to. The panel asks
  // /auth/status until the session is there. The page holds only a fixed
  // message and no script.
  return `<!doctype html><html><head><meta charset="utf-8"><title>NetBird</title></head><body style="font-family:sans-serif;padding:2rem">
<p>${message}</p>
</body></html>`;
}

export function registerRoutes(router: Router, ctx: PluginContext): void {
  const view = ctx.rbac.require("peers.view") as never;
  const importer = ctx.rbac.require("peers.import") as never;
  const reconciler = ctx.rbac.require("peers.reconcile") as never;

  const actor = () => ctx.currentActor() as string;

  async function ownHostKeys(): Promise<Set<string>> {
    try {
      const hosts = await ctx.hosts.list();
      return new Set(hosts.map((h) => `${h.ip}:${h.port}`));
    } catch {
      return new Set();
    }
  }

  /**
   * The service token when NetBird rejected the user's own sign-in and the
   * mode is "user-or-service", else null. Only for a failed peer list: a 403
   * or 404 for one peer means the user may not see that peer.
   */
  async function serviceFallback(
    credential: NetbirdCredential,
    err: unknown,
  ): Promise<NetbirdCredential | null> {
    const rejected =
      err instanceof NetbirdApiError &&
      (err.status === 401 || err.status === 403) &&
      credential.source !== "service";
    const service = rejected
      ? await resolveCredential(ctx, actor(), true)
      : null;
    if (service) {
      ctx.log.warn(
        `NetBird rejected the ${credential.source} sign-in (${(err as NetbirdApiError).status}), using the service token`,
      );
    }
    return service;
  }

  /** Reads the peer list with the credential, else with the fallback. */
  async function withFallback<T>(
    credential: NetbirdCredential,
    read: (credential: NetbirdCredential) => Promise<T>,
  ): Promise<{ credential: NetbirdCredential; result: T }> {
    try {
      return { credential, result: await read(credential) };
    } catch (err) {
      const service = await serviceFallback(credential, err);
      if (!service) throw err;
      return { credential: service, result: await read(service) };
    }
  }

  // ------------------------------------------------------------------ auth

  /**
   * @openapi
   * /plugin-api/netbird/auth/status:
   *   get:
   *     summary: How the signed-in user reaches the NetBird API
   *     description: >
   *       Reports the sign-in mode, whether single sign-on is set up, whether the
   *       user has a session or an own token, and the redirect URI to register at
   *       the identity provider. Requires netbird.peers.view.
   *     tags:
   *       - NetBird
   *     responses:
   *       200:
   *         description: The sign-in state.
   */
  router.get("/auth/status", view, async (req: Request, res: Response) => {
    const status: AuthStatus & { redirectUri: string } = {
      ...(await authStatus(ctx, actor())),
      redirectUri: `${ctx.http.baseUrl(req)}/plugin-api/${ctx.pluginId}${CALLBACK_PATH}`,
    };
    res.json(status);
  });

  /**
   * @openapi
   * /plugin-api/netbird/auth/login:
   *   post:
   *     summary: Start single sign-on
   *     description: >
   *       Returns the identity provider's authorization URL (code flow with PKCE)
   *       for a login tab. The state is single use and expires after ten
   *       minutes. Requires netbird.peers.view.
   *     tags:
   *       - NetBird
   *     responses:
   *       200:
   *         description: The URL to open.
   *       409:
   *         description: Single sign-on is not set up or not enabled by the sign-in mode.
   *       502:
   *         description: The identity provider's discovery document could not be read.
   */
  router.post("/auth/login", view, async (req: Request, res: Response) => {
    const status = await authStatus(ctx, actor());
    if (!status.ssoAvailable) {
      return res.status(409).json({ error: "sso-not-configured" });
    }
    try {
      const config = (await readOidcConfig(ctx))!;
      const endpoints = await discover(ctx, config.issuer);
      await sweepStates(ctx);
      const login: PendingLogin = {
        userId: actor(),
        verifier: randomToken(48),
        nonce: randomToken(24),
        redirectUri: `${ctx.http.baseUrl(req)}/plugin-api/${ctx.pluginId}${CALLBACK_PATH}`,
        created: Date.now(),
      };
      const state = randomToken(32);
      await ctx.kv.set(`${STATE_PREFIX}${state}`, login);
      res.json({
        url: buildAuthorizeUrl(endpoints, config, { ...login, state }),
      });
    } catch (err) {
      ctx.log.warn(`SSO login could not start: ${(err as Error).message}`);
      res.status(502).json({ error: "idp" });
    }
  });

  /**
   * @openapi
   * /plugin-api/netbird/auth/callback:
   *   get:
   *     summary: Single sign-on callback (redirect URI)
   *     description: >
   *       The identity provider redirects the login tab here. Public, because
   *       the IdP calls it: the single-use state binds the answer to the Termix
   *       user who started the login. Exchanges the code with PKCE, checks the ID
   *       token's issuer, audience and nonce, and stores the refresh token
   *       encrypted for that user.
   *     tags:
   *       - NetBird
   *     parameters:
   *       - in: query
   *         name: code
   *         schema:
   *           type: string
   *       - in: query
   *         name: state
   *         required: true
   *         schema:
   *           type: string
   *     responses:
   *       200:
   *         description: A small page that says the sign-in is done; the panel picks up the session itself.
   *       400:
   *         description: Unknown, expired or used state, or the IdP returned an error.
   */
  router.get(CALLBACK_PATH, async (req: Request, res: Response) => {
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const code = typeof req.query.code === "string" ? req.query.code : "";
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    );

    const key = `${STATE_PREFIX}${state}`;
    const login =
      /^[A-Za-z0-9_-]{20,128}$/.test(state) &&
      ((await ctx.kv.get(key)) as PendingLogin | undefined);
    if (login) await ctx.kv.delete(key);
    if (!login || Date.now() - login.created > STATE_TTL_MS) {
      return res
        .status(400)
        .send(
          callbackPage("Sign-in expired. Please start it again in Termix."),
        );
    }
    if (!code || typeof req.query.error === "string") {
      return res.status(400).send(callbackPage("Sign-in was cancelled."));
    }

    try {
      const config = (await readOidcConfig(ctx))!;
      const endpoints = await discover(ctx, config.issuer);
      const tokens = await exchangeCode(ctx, endpoints, config, code, login);
      const check = checkIdToken(tokens.id_token, config, login.nonce);
      if (check.ok === false) throw new Error(check.reason);
      const token = config.useIdToken ? tokens.id_token : tokens.access_token;
      if (!token) throw new Error("token endpoint returned no token");
      if (!tokens.refresh_token) {
        throw new Error(
          "no refresh token (add offline_access to the scopes or allow refresh tokens for the client)",
        );
      }
      const finished: FinishedLogin = {
        sealed: await ctx.secrets.seal(tokens.refresh_token),
        identity: check.name,
        created: Date.now(),
      };
      await ctx.kv.set(`${DONE_PREFIX}${login.userId}`, finished);
      startSession(login.userId, token, tokens.expires_in);
      return res.send(
        callbackPage(
          "Signed in. You can close this tab and go back to Termix.",
        ),
      );
    } catch (err) {
      ctx.log.warn(`SSO callback failed: ${(err as Error).message}`);
      return res
        .status(400)
        .send(callbackPage("Sign-in failed. The Termix log has the reason."));
    }
  });

  /**
   * @openapi
   * /plugin-api/netbird/auth/logout:
   *   post:
   *     summary: End the user's NetBird single sign-on session in Termix
   *     tags:
   *       - NetBird
   *     responses:
   *       200:
   *         description: The stored session is gone.
   */
  router.post("/auth/logout", view, async (_req: Request, res: Response) => {
    await forgetSso(ctx, actor());
    res.json({ success: true });
  });

  // ----------------------------------------------------------------- peers

  /**
   * @openapi
   * /plugin-api/netbird/peers:
   *   get:
   *     summary: List NetBird peers with an SSH reachability check
   *     description: >
   *       Reads peers and access policies from the NetBird management API with the
   *       user's single sign-on session, the user's own token or the service
   *       token (see the sign-in mode; in "user-or-service" a rejected own
   *       sign-in falls back to the service token and fallbackFrom says so), names
   *       the NetBird user and role behind the credential, and reports per peer whether a policy lets
   *       the Termix server's own peer open TCP to the SSH port, and whether a
   *       Termix host with that address already exists. Requires
   *       netbird.peers.view.
   *     tags:
   *       - NetBird
   *     responses:
   *       200:
   *         description: Peers; configured=false when no credential fits.
   *       401:
   *         description: NetBird rejected the credential.
   *       403:
   *         description: >
   *           The credential is valid but may not list peers (for example
   *           regular users are blocked in the NetBird account settings).
   *       502:
   *         description: The NetBird management API could not be read.
   */
  router.get("/peers", view, async (_req: Request, res: Response) => {
    const base: PeersResponse = {
      configured: false,
      source: null,
      termixPeer: null,
      termixPeerMissing: false,
      policiesReadable: true,
      peers: [],
    };
    let credential = await resolveCredential(ctx, actor());
    if (!credential) {
      const status = await authStatus(ctx, actor());
      if (status.ssoSignedIn) {
        // The session is still there, the identity provider did not answer.
        return res
          .status(502)
          .json({ ...base, configured: true, source: "sso", error: "api" });
      }
      return res.json({
        ...base,
        error: status.mode === "service" ? undefined : "signin",
      });
    }

    let fallbackFrom: CredentialSource | null = null;
    try {
      let loaded: Awaited<ReturnType<typeof loadPeersAndPolicies>>;
      try {
        loaded = await loadPeersAndPolicies(ctx, credential);
      } catch (err) {
        // In "user-or-service" a rejected own token or session falls back to
        // the service token, and the panel says so, instead of staying empty.
        const service = await serviceFallback(credential, err);
        if (!service) throw err;
        fallbackFrom = credential.source;
        credential = service;
        loaded = await loadPeersAndPolicies(ctx, credential);
      }
      const { peers, policies, policiesReadable, postureChecks } = loaded;
      const identity = await whoAmI(ctx, credential);
      const sshPort = clampPort(await ctx.settings.get<number>("sshPort"));
      const reference = (
        (await ctx.settings.get<string>("termixPeer")) ?? ""
      ).trim();
      const termix = reference ? findPeer(peers, reference) : null;
      const existing = await ownHostKeys();

      const body: PeersResponse = {
        configured: true,
        source: credential.source,
        identity,
        restricted: identity?.role === "user",
        fallbackFrom,
        termixPeer: termix?.name ?? null,
        termixPeerMissing: reference.length > 0 && termix === null,
        policiesReadable,
        peers: peers
          .map((p) => {
            const ip = plainIp(p.ip);
            return {
              id: p.id,
              name: p.name,
              ip,
              dnsLabel: p.dns_label ?? "",
              os: p.os ?? "",
              connected: p.connected === true,
              lastSeen: p.last_seen ?? null,
              groups: groupNames(p),
              sshPort,
              reachability: policiesReadable
                ? evaluate(policies, termix, p, sshPort, postureChecks)
                : {
                    state: "unknown" as const,
                    policies: [],
                    postureChecks: false,
                    posture: "none" as const,
                  },
              imported: ip.length > 0 && existing.has(`${ip}:${sshPort}`),
              sshEnabled: p.ssh_enabled === true,
              loginExpired: p.login_expired === true,
              approvalRequired: p.approval_required === true,
            };
          })
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
      return res.json(body);
    } catch (err) {
      const status = err instanceof NetbirdApiError ? err.status : 502;
      ctx.log.warn(
        `NetBird peers could not be read: ${(err as Error).message}`,
      );
      const error =
        status === 401 ? "token" : status === 403 ? "forbidden" : "api";
      return res
        .status(status === 401 ? 401 : status === 403 ? 403 : 502)
        .json({
          ...base,
          configured: true,
          source: credential.source,
          fallbackFrom,
          error,
        });
    }
  });

  /**
   * @openapi
   * /plugin-api/netbird/peers/{peerId}:
   *   get:
   *     summary: One peer with details and a per-port policy explanation
   *     description: >
   *       Version, location, login expiry, accessible peers and, for the SSH port
   *       and the ports in the "Ports to check" setting, which policy rule allows
   *       the Termix peer to reach it, which rules connect the two on other ports
   *       and which matching rules are switched off. Requires netbird.peers.view.
   *     tags:
   *       - NetBird
   *     parameters:
   *       - in: path
   *         name: peerId
   *         required: true
   *         schema:
   *           type: string
   *     responses:
   *       200:
   *         description: The peer.
   *       400:
   *         description: Invalid peer id.
   *       404:
   *         description: No such peer, or not visible with this credential.
   */
  router.get("/peers/:peerId", view, async (req: Request, res: Response) => {
    const peerId = req.params.peerId;
    if (!isPeerId(peerId)) return res.status(400).json({ error: "peer-id" });
    const own = await resolveCredential(ctx, actor());
    if (!own) return res.status(412).json({ error: "signin" });

    try {
      const { credential, result } = await withFallback(own, (c) =>
        loadPeersAndPolicies(ctx, c),
      );
      const { peers, policies, policiesReadable, postureChecks } = result;
      const peer = await netbirdGet<NetbirdPeer>(
        ctx,
        credential,
        `/peers/${peerId}`,
      );
      let accessible: number | null =
        typeof peer.accessible_peers_count === "number"
          ? peer.accessible_peers_count
          : null;
      if (accessible === null) {
        try {
          const list = await netbirdGet<unknown[]>(
            ctx,
            credential,
            `/peers/${peerId}/accessible-peers`,
          );
          accessible = Array.isArray(list) ? list.length : null;
        } catch {
          accessible = null;
        }
      }
      const sshPort = clampPort(await ctx.settings.get<number>("sshPort"));
      const extraPorts = parsePorts(
        await ctx.settings.get<string>("checkPorts"),
      );
      const reference = (
        (await ctx.settings.get<string>("termixPeer")) ?? ""
      ).trim();
      const termix = reference ? findPeer(peers, reference) : null;
      const location = [peer.city_name, peer.country_code]
        .filter((v) => v)
        .join(", ");

      const detail: PeerDetail = {
        id: peer.id,
        name: peer.name,
        ip: plainIp(peer.ip),
        connectionIp: peer.connection_ip ?? null,
        dnsLabel: peer.dns_label ?? "",
        extraDnsLabels: peer.extra_dns_labels ?? [],
        hostname: peer.hostname ?? "",
        os: peer.os ?? "",
        kernel: peer.kernel_version ?? "",
        version: peer.version ?? "",
        connected: peer.connected === true,
        lastSeen: peer.last_seen ?? null,
        lastLogin: peer.last_login ?? null,
        location: location || null,
        loginExpirationEnabled: peer.login_expiration_enabled === true,
        loginExpired: peer.login_expired === true,
        approvalRequired: peer.approval_required === true,
        ephemeral: peer.ephemeral === true,
        sshServerEnabled: peer.ssh_enabled === true,
        accessiblePeers: accessible,
        groups: groupNames(peer),
        explanation: policiesReadable
          ? explain(
              policies,
              termix,
              peer,
              [sshPort, ...extraPorts],
              postureChecks,
            )
          : explain([], null, peer, [sshPort, ...extraPorts]),
        policiesReadable,
      };
      return res.json(detail);
    } catch (err) {
      return sendError(res, err, ctx);
    }
  });

  // ---------------------------------------------------------------- import

  /**
   * @openapi
   * /plugin-api/netbird/credentials:
   *   get:
   *     summary: The user's saved credentials, for the import dialog
   *     description: Names and ids only, no secrets. Requires netbird.peers.import.
   *     tags:
   *       - NetBird
   *     responses:
   *       200:
   *         description: Credential summaries.
   */
  router.get("/credentials", importer, async (_req: Request, res: Response) => {
    try {
      const list = await ctx.credentials.list();
      res.json(
        list.map((c) => ({
          id: c.id,
          name: c.name,
          username: c.username ?? "",
        })),
      );
    } catch (err) {
      ctx.log.warn(
        `Credentials could not be listed: ${(err as Error).message}`,
      );
      res.json([]);
    }
  });

  /**
   * @openapi
   * /plugin-api/netbird/hosts/import:
   *   post:
   *     summary: Add the selected NetBird peers as Termix hosts
   *     description: >
   *       Creates one host per peer for the signed-in user, with the NetBird IP,
   *       in the given folder. A peer whose IP and port already exist as a host is
   *       skipped. The peers are read from NetBird again, so only peers the
   *       user's credential can see are imported. Requires netbird.peers.import.
   *     tags:
   *       - NetBird
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [peerIds]
   *             properties:
   *               peerIds:
   *                 type: array
   *                 items:
   *                   type: string
   *               folder:
   *                 type: string
   *               username:
   *                 type: string
   *               port:
   *                 type: integer
   *               credentialId:
   *                 type: integer
   *                 nullable: true
   *               tagGroups:
   *                 type: boolean
   *     responses:
   *       200:
   *         description: Created, skipped and failed peers.
   *       400:
   *         description: Invalid request.
   */
  router.post(
    "/hosts/import",
    importer,
    async (req: Request, res: Response) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const peerIds = Array.isArray(body.peerIds)
        ? [...new Set(body.peerIds.filter(isPeerId))]
        : [];
      if (peerIds.length === 0 || peerIds.length > 200) {
        return res.status(400).json({ error: "peerIds" });
      }
      const folder =
        typeof body.folder === "string" ? body.folder.trim().slice(0, 100) : "";
      const username =
        typeof body.username === "string"
          ? body.username.trim().slice(0, 64)
          : "";
      const port = clampPort(
        body.port,
        clampPort(await ctx.settings.get<number>("sshPort")),
      );
      const credentialId =
        typeof body.credentialId === "number" &&
        Number.isInteger(body.credentialId)
          ? body.credentialId
          : null;
      const tagGroups = body.tagGroups !== false;

      const credential = await resolveCredential(ctx, actor());
      if (!credential) return res.status(412).json({ error: "signin" });

      let peers: NetbirdPeer[];
      try {
        const read = await withFallback(credential, (c) =>
          netbirdGet<NetbirdPeer[]>(ctx, c, "/peers"),
        );
        peers = read.result;
      } catch (err) {
        return sendError(res, err, ctx);
      }
      if (credentialId !== null) {
        const own = await ctx.credentials.list().catch(() => []);
        if (!own.some((c) => c.id === credentialId)) {
          return res.status(400).json({ error: "credentialId" });
        }
      }

      const byId = new Map(peers.map((p) => [p.id, p]));
      const existing = await ownHostKeys();
      const result: ImportResult = { created: [], skipped: [], failed: [] };
      if (folder) {
        await ctx.hosts.folders
          .ensure(folder, { icon: "Network" })
          .catch(() => undefined);
      }

      for (const peerId of peerIds) {
        const peer = byId.get(peerId);
        if (!peer) {
          result.skipped.push({ peerId, reason: "unknown" });
          continue;
        }
        const ip = plainIp(peer.ip);
        if (!ip) {
          result.skipped.push({ peerId, reason: "no-ip" });
          continue;
        }
        if (existing.has(`${ip}:${port}`)) {
          result.skipped.push({ peerId, reason: "exists" });
          continue;
        }
        try {
          const host = await ctx.hosts.create({
            name: peer.name,
            // The NetBird IP, not the DNS label: the label only resolves where
            // NetBird DNS is on, which servers often switch off.
            ip,
            port,
            username,
            authType: credentialId !== null ? "credential" : "none",
            credentialId,
            folder: folder || null,
            tags: tagGroups ? ["netbird", ...groupNames(peer)] : ["netbird"],
            notes: `NetBird peer ${peer.name} (${peer.id})`,
          });
          existing.add(`${ip}:${port}`);
          result.created.push({ peerId, hostId: host.id, name: peer.name });
        } catch (err) {
          ctx.log.warn(
            `Host for peer ${peer.id} could not be created: ${(err as Error).message}`,
          );
          result.failed.push({ peerId });
        }
      }
      return res.json(result);
    },
  );

  // ------------------------------------------------------------- reconcile

  /** The findings for the acting user's own hosts, from fresh NetBird data. */
  async function findStaleHosts(
    own: NetbirdCredential,
  ): Promise<ReconcileResponse> {
    const { credential, result: peers } = await withFallback(own, (c) =>
      netbirdGet<NetbirdPeer[]>(ctx, c, "/peers"),
    );
    const [identity, owned] = await Promise.all([
      whoAmI(ctx, credential),
      ctx.hosts.listOwned(),
    ]);
    // Only a credential that sees every peer may call a peer "gone". A
    // NetBird user with the role "user" or "billing_admin" sees just their
    // own peers, and an unknown role is treated the same way.
    const complete = identity !== null && FULL_VIEW_ROLES.has(identity.role);
    const rawDays = await ctx.settings.get<number>("staleDays");
    const staleDays =
      typeof rawDays === "number" && Number.isInteger(rawDays) && rawDays >= 0
        ? Math.min(rawDays, 3650)
        : 30;
    const findings = reconcile(owned, Array.isArray(peers) ? peers : [], {
      staleDays,
      complete,
    });
    return {
      findings,
      complete,
      staleDays,
    };
  }

  /**
   * @openapi
   * /plugin-api/netbird/hosts/reconcile:
   *   get:
   *     summary: Find the user's hosts whose NetBird peer is gone, moved or offline
   *     description: >
   *       Compares the signed-in user's own Termix hosts that belong to NetBird
   *       (imported by this plugin, tagged "netbird" or on a peer's NetBird IP)
   *       with the peers NetBird lists now. Reports hosts whose peer no longer
   *       exists, whose NetBird IP changed, or whose peer has been offline for
   *       longer than the "Offline days before a host counts as stale" setting,
   *       each with the actions the server allows. A missing peer is only
   *       offered for removal when the credential sees every peer. Requires
   *       netbird.peers.reconcile.
   *     tags:
   *       - NetBird
   *     responses:
   *       200:
   *         description: The findings.
   *       401:
   *         description: NetBird rejected the credential.
   *       412:
   *         description: No NetBird sign-in for this user.
   *       502:
   *         description: The NetBird management API could not be read.
   */
  router.get(
    "/hosts/reconcile",
    reconciler,
    async (_req: Request, res: Response) => {
      const credential = await resolveCredential(ctx, actor());
      if (!credential) return res.status(412).json({ error: "signin" });
      try {
        return res.json(await findStaleHosts(credential));
      } catch (err) {
        return sendError(res, err, ctx);
      }
    },
  );

  /**
   * @openapi
   * /plugin-api/netbird/hosts/reconcile:
   *   post:
   *     summary: Update or remove the selected stale hosts
   *     description: >
   *       Recomputes the findings and applies only actions the server found for
   *       that host: update-ip sets the host to the peer's current NetBird IP,
   *       delete removes the host (needs the core hosts.delete permission as
   *       well). Every change is written to the audit log. Requires
   *       netbird.peers.reconcile.
   *     tags:
   *       - NetBird
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [actions]
   *             properties:
   *               actions:
   *                 type: array
   *                 items:
   *                   type: object
   *                   required: [hostId, action]
   *                   properties:
   *                     hostId:
   *                       type: integer
   *                     action:
   *                       type: string
   *                       enum: [update-ip, delete]
   *     responses:
   *       200:
   *         description: Updated, deleted, skipped and failed hosts.
   *       400:
   *         description: Invalid request.
   *       412:
   *         description: No NetBird sign-in for this user.
   */
  router.post(
    "/hosts/reconcile",
    reconciler,
    async (req: Request, res: Response) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const raw = Array.isArray(body.actions) ? body.actions : [];
      const requested = new Map<number, ReconcileAction>();
      for (const item of raw as Array<Record<string, unknown>>) {
        const hostId = item?.hostId;
        const action = item?.action;
        if (
          typeof hostId === "number" &&
          Number.isInteger(hostId) &&
          (action === "update-ip" || action === "delete")
        ) {
          requested.set(hostId, action);
        }
      }
      if (requested.size === 0 || requested.size > 200 || raw.length > 200) {
        return res.status(400).json({ error: "actions" });
      }

      const credential = await resolveCredential(ctx, actor());
      if (!credential) return res.status(412).json({ error: "signin" });
      let current: ReconcileResponse;
      try {
        current = await findStaleHosts(credential);
      } catch (err) {
        return sendError(res, err, ctx);
      }

      const byHost = new Map(current.findings.map((f) => [f.hostId, f]));
      const taken = new Set(
        (await ctx.hosts.listOwned().catch(() => [])).map(
          (h) => `${h.ip}:${h.port}`,
        ),
      );
      const result: ReconcileApplyResult = {
        updated: [],
        deleted: [],
        skipped: [],
        failed: [],
      };

      for (const [hostId, action] of requested) {
        const finding = byHost.get(hostId);
        if (!finding || !finding.actions.includes(action)) {
          result.skipped.push({ hostId, reason: "stale" });
          continue;
        }
        const details = JSON.stringify({
          kind: finding.kind,
          peerId: finding.peerId,
          from: finding.hostIp,
          to: action === "update-ip" ? finding.peerIp : null,
        });
        try {
          if (action === "update-ip") {
            const ip = finding.peerIp!;
            if (taken.has(`${ip}:${finding.port}`)) {
              result.skipped.push({ hostId, reason: "exists" });
              continue;
            }
            const updated = await ctx.hosts.update(hostId, { ip });
            if (!updated) throw new Error("host not found or not owned");
            taken.delete(`${finding.hostIp}:${finding.port}`);
            taken.add(`${ip}:${finding.port}`);
            result.updated.push({ hostId, ip });
          } else {
            const deleted = await ctx.hosts.delete(hostId);
            if (!deleted) throw new Error("host not found or not owned");
            result.deleted.push({ hostId });
          }
          await ctx.audit.record({
            action:
              action === "update-ip"
                ? "netbird_host_ip_updated"
                : "netbird_host_removed",
            resourceType: "host",
            resourceId: String(hostId),
            resourceName: finding.hostName,
            details,
            success: true,
            request: req,
          });
        } catch (err) {
          ctx.log.warn(
            `Host ${hostId} could not be ${action === "delete" ? "removed" : "updated"}: ${(err as Error).message}`,
          );
          result.failed.push({ hostId });
          await ctx.audit
            .record({
              action:
                action === "update-ip"
                  ? "netbird_host_ip_updated"
                  : "netbird_host_removed",
              resourceType: "host",
              resourceId: String(hostId),
              resourceName: finding.hostName,
              details,
              success: false,
              errorMessage: (err as Error).message,
              request: req,
            })
            .catch(() => undefined);
        }
      }
      return res.json(result);
    },
  );
}
