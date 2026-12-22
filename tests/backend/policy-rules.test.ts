// Rule forms of the NetBird API besides "group to group, accept, tcp".
import { describe, expect, it } from "vitest";
import {
  evaluatePosture,
  type NetbirdPostureCheck,
} from "../../src/backend/posture.js";
import {
  evaluate,
  explain,
  rulePortMatches,
  type NetbirdPeer,
  type NetbirdPolicy,
  type NetbirdPolicyRule,
} from "../../src/backend/reachability.js";

const g = (id: string) => ({ id, name: id });
const termix: NetbirdPeer = {
  id: "p-termix",
  name: "termix",
  ip: "100.64.0.10",
  version: "0.27.0",
  groups: [g("All"), g("Termix")],
};
const web: NetbirdPeer = {
  id: "p-web",
  name: "web-1",
  ip: "100.64.0.30",
  version: "0.60.0",
  groups: [g("All"), g("Web")],
};
const policy = (
  name: string,
  rule: NetbirdPolicyRule,
  checks: string[] = [],
): NetbirdPolicy => ({
  id: name,
  name,
  enabled: true,
  source_posture_checks: checks,
  rules: [{ enabled: true, action: "accept", protocol: "tcp", ...rule }],
});
const minVersion: NetbirdPostureCheck[] = [
  {
    id: "pc",
    name: "0.28+",
    checks: { nb_version_check: { min_version: "0.28.0" } },
  },
];

describe("a single peer as a side of a rule", () => {
  const peer = (id: string) => ({ id, type: "peer" });

  it("counts the Termix peer as the source", () => {
    const p = policy("direct", {
      sourceResource: peer("p-termix"),
      destinations: [g("Web")],
    });
    expect(evaluate([p], termix, web, 22).state).toBe("allowed");
    expect(evaluate([p], web, termix, 22).state).toBe("blocked");
  });

  it("counts it on both sides of a bidirectional rule", () => {
    const p = policy("direct", {
      bidirectional: true,
      sources: [g("Web")],
      destinationResource: peer("p-termix"),
    });
    expect(evaluate([p], termix, web, 22).state).toBe("allowed");
    expect(explain([p], termix, web, [22]).ports[0].allowedBy).toMatchObject([
      { policy: "direct", direction: "reverse" },
    ]);
  });
});

describe("netbird-ssh rules", () => {
  it("open TCP 22, or the ports they name", () => {
    expect(rulePortMatches({ protocol: "netbird-ssh" }, 22)).toBe(true);
    expect(rulePortMatches({ protocol: "netbird-ssh" }, 3389)).toBe(false);
    expect(
      rulePortMatches({ protocol: "netbird-ssh", ports: ["2222"] }, 2222),
    ).toBe(true);
  });
});

describe("drop rules", () => {
  const both = { sources: [g("Termix")], destinations: [g("Web")] };
  const allow = policy("allow", both);
  const drop = policy("deny ssh", { ...both, action: "drop", ports: ["22"] });

  it("win over accept rules on their ports only", () => {
    expect(evaluate([allow, drop], termix, web, 22)).toMatchObject({
      state: "blocked",
      dropped: true,
      policies: ["deny ssh"],
    });
    expect(evaluate([allow, drop], termix, web, 443).state).toBe("allowed");

    const [ssh, https] = explain([allow, drop], termix, web, [22, 443]).ports;
    expect(ssh).toMatchObject({
      state: "blocked",
      dropped: true,
      droppedBy: [{ policy: "deny ssh" }],
    });
    expect(https.state).toBe("allowed");
    expect(https.droppedBy).toBeUndefined();
  });

  it("do not count when switched off or when their posture checks fail", () => {
    const off = { ...drop, enabled: false };
    expect(evaluate([allow, off], termix, web, 22).state).toBe("allowed");
    const failing = { ...drop, source_posture_checks: ["pc"] };
    expect(evaluate([allow, failing], termix, web, 22, minVersion).state).toBe(
      "allowed",
    );
    // Unreadable checks: still allowed, but not certain.
    expect(evaluate([allow, failing], termix, web, 22, null)).toMatchObject({
      state: "allowed",
      posture: "unknown",
    });
  });
});

describe("posture checks", () => {
  it("pass through the other direction of a bidirectional All to All rule", () => {
    const rule = { sources: [g("All")], destinations: [g("All")] };
    const oneWay = policy("Default", rule, ["pc"]);
    const twoWay = policy("Default", { ...rule, bidirectional: true }, ["pc"]);
    // The Termix peer is too old, the target is not.
    expect(evaluate([oneWay], termix, web, 22, minVersion).state).toBe(
      "blocked",
    );
    expect(evaluate([twoWay], termix, web, 22, minVersion)).toMatchObject({
      state: "allowed",
      posture: "pass",
    });
    expect(
      explain([twoWay], termix, web, [22], minVersion).ports[0],
    ).toMatchObject({ state: "allowed", postureBlocked: false });
  });

  it("are unknown when the check type is not known", () => {
    const checks: NetbirdPostureCheck[] = [
      {
        id: "pc",
        name: "Company certificate",
        checks: { certificate_check: { ca_certificates: ["x"] } },
      },
    ];
    expect(evaluatePosture(checks, ["pc"], termix)).toMatchObject({
      state: "unknown",
      findings: [{ kind: "other", required: "certificate_check" }],
    });
  });

  it("let a FreeBSD peer pass an OS check that lists only other systems", () => {
    const checks: NetbirdPostureCheck[] = [
      {
        id: "pc",
        name: "Windows 11",
        checks: {
          os_version_check: { windows: { min_kernel_version: "10.0.22000" } },
        },
      },
    ];
    const bsd = { ...web, os: "FreeBSD 14.1", kernel_version: "14.1-RELEASE" };
    const linux = { ...web, os: "Debian 12", kernel_version: "6.1.0" };
    expect(evaluatePosture(checks, ["pc"], bsd)?.state).toBe("pass");
    expect(evaluatePosture(checks, ["pc"], linux)?.state).toBe("fail");
  });
});
