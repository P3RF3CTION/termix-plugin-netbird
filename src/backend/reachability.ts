// Answers one question per peer: does a NetBird access policy let the Termix
// server's own peer open TCP to this peer's SSH port?
//
// Pure functions only, so the rules can be tested without a NetBird server.
// The answer is what the policies and their posture checks say, not a live
// connection test: a peer that is offline or a host firewall can still block
// the connection. Posture checks NetBird's API cannot answer (network range,
// processes) are reported as unknown, never guessed away.

import {
  evaluatePosture,
  type NetbirdPostureCheck,
  type PostureResult,
} from "./posture.js";

export interface NetbirdGroupRef {
  id: string;
  name: string;
}

export interface NetbirdPeer {
  id: string;
  name: string;
  ip: string;
  dns_label?: string;
  hostname?: string;
  os?: string;
  connected?: boolean;
  last_seen?: string;
  groups?: NetbirdGroupRef[];
  ssh_enabled?: boolean;
  // Detail fields (GET /peers and /peers/{id}); all optional, older
  // management servers leave some out.
  version?: string;
  kernel_version?: string;
  connection_ip?: string;
  country_code?: string;
  city_name?: string;
  login_expiration_enabled?: boolean;
  login_expired?: boolean;
  last_login?: string;
  approval_required?: boolean;
  user_id?: string;
  serial_number?: string;
  extra_dns_labels?: string[];
  ephemeral?: boolean;
  accessible_peers_count?: number;
}

export interface NetbirdPortRange {
  start: number;
  end: number;
}

export interface NetbirdPolicyRule {
  id?: string;
  name?: string;
  enabled?: boolean;
  action?: string;
  bidirectional?: boolean;
  protocol?: string;
  ports?: string[] | null;
  port_ranges?: NetbirdPortRange[] | null;
  sources?: NetbirdGroupRef[] | null;
  destinations?: NetbirdGroupRef[] | null;
  /** A single peer in place of the groups of that side. */
  sourceResource?: { id: string; type: string } | null;
  destinationResource?: { id: string; type: string } | null;
}

export interface NetbirdPolicy {
  id: string;
  name: string;
  enabled?: boolean;
  rules?: NetbirdPolicyRule[];
  source_posture_checks?: string[] | null;
}

export type ReachabilityState = "allowed" | "blocked" | "unknown" | "self";

/**
 * none: no allowing policy has posture checks. pass: at least one allowing
 * policy's checks pass (or it has none). unknown: allowed only through
 * policies whose checks the API cannot answer. fail: every allowing policy's
 * checks fail, so NetBird leaves the peer out and the state is blocked.
 */
export type PostureSummary = "none" | "pass" | "unknown" | "fail";

export interface Reachability {
  state: ReachabilityState;
  /**
   * Names of the policies that allow the connection; with posture "fail" the
   * policies whose posture checks block it.
   */
  policies: string[];
  /** Posture checks apply to at least one allowing policy. */
  postureChecks: boolean;
  posture: PostureSummary;
  /**
   * A policy allows the port, but a drop rule wins: the state is blocked and
   * `policies` names the policies with the drop rules.
   */
  dropped?: true;
}

/**
 * The posture checks of the account. null: they could not be read (NetBird
 * role), so every policy with posture checks is "unknown".
 */
export type PostureChecks = NetbirdPostureCheck[] | null;

/** Finds the Termix server's own peer by id, name, DNS label or NetBird IP. */
export function findPeer(
  peers: NetbirdPeer[],
  reference: string,
): NetbirdPeer | null {
  const ref = reference.trim().toLowerCase();
  if (!ref) return null;
  return (
    peers.find(
      (p) =>
        p.id.toLowerCase() === ref ||
        p.name.toLowerCase() === ref ||
        (p.dns_label ?? "").toLowerCase() === ref ||
        (p.dns_label ?? "").toLowerCase().split(".")[0] === ref ||
        p.ip.split("/")[0] === ref,
    ) ?? null
  );
}

/** The rule's single ports. NetBird opens TCP 22 for "netbird-ssh" without ports. */
function rulePorts(rule: NetbirdPolicyRule): string[] {
  const ports = (rule.ports ?? []).map(String);
  const portless = ports.length === 0 && (rule.port_ranges ?? []).length === 0;
  return portless && rule.protocol?.toLowerCase() === "netbird-ssh"
    ? ["22"]
    : ports;
}

/** True when the rule's ports cover `port` (no ports and no ranges = all). */
export function rulePortMatches(
  rule: NetbirdPolicyRule,
  port: number,
): boolean {
  const protocol = (rule.protocol ?? "all").toLowerCase();
  if (!["tcp", "all", "netbird-ssh"].includes(protocol)) return false;
  const ports = rulePorts(rule);
  const ranges = rule.port_ranges ?? [];
  if (ports.length === 0 && ranges.length === 0) return true;
  for (const p of ports) {
    const [a, b] = p.split("-").map((v) => Number.parseInt(v, 10));
    if (b === undefined || Number.isNaN(b)) {
      if (a === port) return true;
    } else if (port >= a && port <= b) {
      return true;
    }
  }
  return ranges.some((r) => port >= r.start && port <= r.end);
}

function groupIds(refs: NetbirdGroupRef[] | null | undefined): Set<string> {
  return new Set((refs ?? []).map((g) => g.id));
}

function intersects(a: Set<string>, b: Set<string>): boolean {
  for (const v of a) if (b.has(v)) return true;
  return false;
}

/** Is `peer` on this side of a rule: named directly, else through a group? */
function onSide(
  groups: NetbirdGroupRef[] | null | undefined,
  resource: { id: string; type: string } | null | undefined,
  peer: NetbirdPeer,
): boolean {
  if (resource?.type === "peer" && resource.id) return resource.id === peer.id;
  return intersects(groupIds(groups), groupIds(peer.groups));
}

type Direction = "forward" | "reverse";

/**
 * forward when `from` is on the rule's source side and `to` on its
 * destination side; reverse when a bidirectional rule connects them the other
 * way round (the destination side may open connections to the source side
 * on the same ports). Both when the peers are on both sides; empty when the
 * rule does not connect them.
 */
function ruleDirections(
  rule: NetbirdPolicyRule,
  from: NetbirdPeer,
  to: NetbirdPeer,
): Direction[] {
  const source = (p: NetbirdPeer) =>
    onSide(rule.sources, rule.sourceResource, p);
  const destination = (p: NetbirdPeer) =>
    onSide(rule.destinations, rule.destinationResource, p);
  const directions: Direction[] = [];
  if (source(from) && destination(to)) directions.push("forward");
  if (rule.bidirectional === true && source(to) && destination(from)) {
    directions.push("reverse");
  }
  return directions;
}

function actionOf(rule: NetbirdPolicyRule): string {
  return (rule.action ?? "accept").toLowerCase();
}

/** Does this rule let `from` open TCP `port` on `to`? Ignores posture checks. */
export function ruleAllows(
  rule: NetbirdPolicyRule,
  from: NetbirdPeer,
  to: NetbirdPeer,
  port: number,
): boolean {
  return (
    rule.enabled !== false &&
    actionOf(rule) === "accept" &&
    rulePortMatches(rule, port) &&
    ruleDirections(rule, from, to).length > 0
  );
}

/**
 * Posture checks belong to the policy's source side: forward that is the
 * Termix peer, reverse (bidirectional) the target peer.
 */
function postureFor(
  policy: NetbirdPolicy,
  direction: Direction,
  from: NetbirdPeer,
  to: NetbirdPeer,
  checks: PostureChecks,
): PostureResult | null {
  return evaluatePosture(
    checks,
    policy.source_posture_checks,
    direction === "forward" ? from : to,
  );
}

const POSTURE_RANK = { pass: 0, none: 0, unknown: 1, fail: 2 } as const;

function summaryOf(posture: PostureResult | null): PostureSummary {
  return posture ? posture.state : "none";
}

/**
 * How the rule connects the peers, or null. When it does so both ways, the
 * direction with the better posture result counts: NetBird checks only the
 * source side of each.
 */
function connect(
  policy: NetbirdPolicy,
  rule: NetbirdPolicyRule,
  from: NetbirdPeer,
  to: NetbirdPeer,
  checks: PostureChecks,
): { direction: Direction; posture: PostureResult | null } | null {
  let best: { direction: Direction; posture: PostureResult | null } | null =
    null;
  for (const direction of ruleDirections(rule, from, to)) {
    const posture = postureFor(policy, direction, from, to, checks);
    if (
      !best ||
      POSTURE_RANK[summaryOf(posture)] < POSTURE_RANK[summaryOf(best.posture)]
    ) {
      best = { direction, posture };
    }
  }
  return best;
}

/**
 * Reachability of `to` from the Termix peer, `termixPeer` null = not set.
 * `postureChecks` are the account's posture checks (null: not readable).
 */
export function evaluate(
  policies: NetbirdPolicy[],
  termixPeer: NetbirdPeer | null,
  to: NetbirdPeer,
  port: number,
  postureChecks: PostureChecks = [],
): Reachability {
  const none = { policies: [], postureChecks: false, posture: "none" } as const;
  if (!termixPeer) return { state: "unknown", ...none, policies: [] };
  if (termixPeer.id === to.id) return { state: "self", ...none, policies: [] };

  // Policies with a rule of this action for the port, each with the best
  // posture result among those rules.
  const applying = (action: string) => {
    const found: Array<{ policy: NetbirdPolicy; posture: PostureSummary }> = [];
    for (const policy of policies) {
      if (policy.enabled === false) continue;
      let best: PostureSummary | null = null;
      for (const rule of policy.rules ?? []) {
        if (rule.enabled === false || actionOf(rule) !== action) continue;
        if (!rulePortMatches(rule, port)) continue;
        const link = connect(policy, rule, termixPeer, to, postureChecks);
        if (!link) continue;
        const state = summaryOf(link.posture);
        if (best === null || POSTURE_RANK[state] < POSTURE_RANK[best]) {
          best = state;
        }
      }
      if (best !== null) found.push({ policy, posture: best });
    }
    return found;
  };
  const allowing = applying("accept");

  const hasChecks = allowing.some(
    (a) => (a.policy.source_posture_checks ?? []).length > 0,
  );
  const effective = allowing.filter((a) => a.posture !== "fail");
  const certain = effective.filter(
    (a) => a.posture === "pass" || a.posture === "none",
  );
  if (allowing.length === 0) {
    return {
      state: "blocked",
      policies: [],
      postureChecks: false,
      posture: "none",
    };
  }
  if (effective.length === 0) {
    return {
      state: "blocked",
      policies: allowing.map((a) => a.policy.name),
      postureChecks: true,
      posture: "fail",
    };
  }
  // NetBird applies drop rules before accept rules.
  const dropping = applying("drop").filter((d) => d.posture !== "fail");
  const dropped = dropping.filter((d) => d.posture !== "unknown");
  if (dropped.length > 0) {
    return {
      state: "blocked",
      policies: dropped.map((d) => d.policy.name),
      postureChecks: false,
      posture: "none",
      dropped: true,
    };
  }
  if (dropping.length > 0) {
    return {
      state: "allowed",
      policies: effective.map((a) => a.policy.name),
      postureChecks: true,
      posture: "unknown",
    };
  }
  return {
    state: "allowed",
    policies: effective.map((a) => a.policy.name),
    postureChecks: hasChecks,
    posture: !hasChecks ? "none" : certain.length > 0 ? "pass" : "unknown",
  };
}

// ---------------------------------------------------------------- Explain
// The detail view answers more than yes/no: which rule allows which port,
// and which rules connect the two peers but on other ports or are switched
// off. That is usually the reason a connection fails.

export interface RuleMatch {
  policy: string;
  rule: string;
  protocol: string;
  /** "all" or the ports and ranges as NetBird shows them. */
  ports: string;
  bidirectional: boolean;
  /** forward: Termix side is the source; reverse: allowed via bidirectional. */
  direction: "forward" | "reverse";
  postureChecks: boolean;
  /** The posture checks for the rule's source side; null without checks. */
  posture: PostureResult | null;
  /** The policy or the rule is switched off. */
  disabled: boolean;
}

export interface PortCheck {
  port: number;
  state: ReachabilityState;
  /** Rules that allow the port, including ones whose posture checks fail. */
  allowedBy: RuleMatch[];
  /** Rules allow the port, but every one fails its posture checks. */
  postureBlocked: boolean;
  /** Drop rules that cover the port, unless their posture checks fail. */
  droppedBy?: RuleMatch[];
  /** Rules allow the port, but a drop rule wins. */
  dropped?: true;
}

export interface Explanation {
  ports: PortCheck[];
  /** Rules whose groups connect the peers but whose ports leave these out. */
  otherPorts: RuleMatch[];
  /** Rules that would connect the peers but are switched off. */
  disabled: RuleMatch[];
}

function portsLabel(rule: NetbirdPolicyRule): string {
  const ports = rulePorts(rule);
  const ranges = (rule.port_ranges ?? []).map((r) => `${r.start}-${r.end}`);
  const all = [...ports, ...ranges];
  return all.length > 0 ? all.join(", ") : "all";
}

/** Explains reachability of `to` from `from` for each port in `ports`. */
export function explain(
  policies: NetbirdPolicy[],
  from: NetbirdPeer | null,
  to: NetbirdPeer,
  ports: number[],
  postureChecks: PostureChecks = [],
): Explanation {
  const unique = [...new Set(ports)].filter(
    (p) => Number.isInteger(p) && p >= 1 && p <= 65535,
  );
  if (!from || from.id === to.id) {
    const state: ReachabilityState = from ? "self" : "unknown";
    return {
      ports: unique.map((port) => ({
        port,
        state,
        allowedBy: [],
        postureBlocked: false,
      })),
      otherPorts: [],
      disabled: [],
    };
  }

  const matches: Array<{ rule: NetbirdPolicyRule; match: RuleMatch }> = [];
  for (const policy of policies) {
    for (const rule of policy.rules ?? []) {
      const link = connect(policy, rule, from, to, postureChecks);
      if (!link) continue;
      matches.push({
        rule,
        match: {
          policy: policy.name,
          rule: rule.name ?? "",
          protocol: (rule.protocol ?? "all").toLowerCase(),
          ports: portsLabel(rule),
          bidirectional: rule.bidirectional === true,
          direction: link.direction,
          postureChecks: (policy.source_posture_checks ?? []).length > 0,
          posture: link.posture,
          disabled: policy.enabled === false || rule.enabled === false,
        },
      });
    }
  }

  const accepts = matches.filter((m) => actionOf(m.rule) === "accept");
  const active = accepts.filter((m) => !m.match.disabled);
  const drops = matches.filter(
    (m) =>
      actionOf(m.rule) === "drop" &&
      !m.match.disabled &&
      m.match.posture?.state !== "fail",
  );
  const portChecks: PortCheck[] = unique.map((port) => {
    const allowedBy = active
      .filter((m) => rulePortMatches(m.rule, port))
      .map((m) => m.match);
    const passing = allowedBy.filter((m) => m.posture?.state !== "fail");
    const droppedBy = drops
      .filter((m) => rulePortMatches(m.rule, port))
      .map((m) => m.match);
    const dropped =
      passing.length > 0 &&
      droppedBy.some((m) => m.posture?.state !== "unknown");
    return {
      port,
      state: passing.length > 0 && !dropped ? "allowed" : "blocked",
      allowedBy,
      postureBlocked: allowedBy.length > 0 && passing.length === 0,
      ...(droppedBy.length > 0 ? { droppedBy } : {}),
      ...(dropped ? { dropped } : {}),
    };
  });
  const otherPorts = active
    .filter((m) => !unique.some((port) => rulePortMatches(m.rule, port)))
    .map((m) => m.match);
  return {
    ports: portChecks,
    otherPorts,
    disabled: accepts.filter((m) => m.match.disabled).map((m) => m.match),
  };
}
