# Changelog

## 2.0.6

Maintenance release with no change in behaviour. Requirements are unchanged: Termix 26.11.2 or newer (plugin API 2).

### Changed

- Dependency updates: lucide-react 1.94.0 (icons in the panel), and updates for development and build

### Security

- Build tools: minimatch 11.0.31 (GHSA-p9q2-3w37-w9wr), glob 15 under the plugin SDK (GHSA-c2rc-mfgr-7g6v, GHSA-hp5p-9wvv-f553, GHSA-ph72-6qx5-m2gq, GHSA-w4g8-mp59-hhc3) and js-yaml 4.3.3 (GHSA-2xrw-5p2q-h55j). None of these packages is part of the installed plugin

## 2.0.5

Bug fix release after a code audit. Requirements are unchanged: Termix 26.11.2 or newer (plugin API 2).

### Fixed

- Single sign-on: signing out while Termix renews the NetBird token in the background no longer brings the session back, and a late answer for an old session no longer replaces or ends a new sign-in

## 2.0.4

Bug fix release after a code audit. Requirements are unchanged: Termix 26.11.2 or newer (plugin API 2).

### Fixed

- Sign-in: an identity provider that is briefly down no longer signs users out, parallel requests share one token renewal, and invalid SSO settings no longer make the peer list fail
- Service token fallback (`user-or-service`): works for peer details, import and the host check too, not only for the list
- Host check: a sign-in with the role `billing_admin`, or a role the plugin does not know, no longer reports hidden peers as gone, and parentheses in the host notes are no longer read as the peer id
- Reachability: drop rules win over rules that allow the port, rules with a single peer as source and `netbird-ssh` rules count, and bidirectional rules are checked both ways
- Posture checks: check types the plugin does not know are shown as "not decidable" instead of passed, and FreeBSD, OPNsense and pfSense pass OS checks, as in NetBird
- Panel: the sign-in bar follows an expired session, a cancelled sign-in can be started again at once, and an import of more than 200 peers works
- The German translation is loaded

### Changed

- Dependency updates: lucide-react 1.91.0 (icons in the panel), and updates for development and build

## 2.0.3

Maintenance release with no change in behaviour. Requirements are unchanged: Termix 26.11.2 or newer (plugin API 2).

### Changed

- Dependency updates: lucide-react 1.88.0 (icons in the panel), and for development and build plugin SDK 2.12.0, vitest 5.1.2, prettier 3.10.2, lint-staged 17.7.0, commitlint 21.3.0, @types/node 26.6.11 and @types/react 19.3.3

### Security

- Build tools: minimatch 11.0.13 under the SDK's glob (GHSA-3924-r96c-gp9w). The plugin SDK 2.12.0 no longer pulls in tar. Neither package is part of the installed plugin

## 2.0.2

Maintenance release with no change in behaviour. Requirements are unchanged: Termix 26.11.2 or newer (plugin API 2).

### Changed

- Dependency updates: lucide-react 1.73.0 (icons in the panel), and for development and build plugin SDK 2.9.0, jsdom 31.0.1, better-sqlite3 13.2.0, prettier 3.10.1 and lint-staged 17.6.1

## 2.0.1

Maintenance release with no change in behaviour. Requirements are unchanged: Termix 26.11.2 or newer (plugin API 2).

### Changed

- Dependency updates: lucide-react 1.72.0 (icons in the panel), and for development and build typescript 7.0.2, vitest 5.1.0, jsdom 30.1.3, better-sqlite3 13.1.1, i18next 26.7.2, react-i18next 17.1.13, prettier 3.10.0, @types/node 26.6.6 and commitlint 21.2.4

## 2.0.0

Made for plugin API 2 (Termix 26.11.2 and newer). Termix 26.11.2 no longer runs plugins made for plugin API 1, so 1.x stays switched off there; older Termix versions can't install 2.0.0 and keep 1.2.0.

### Changed

- Plugin API 2: `engine.api` `^2.0.0`, `engine.termix` `>=26.11.2-0`, SDK 2.8. The backend runs in its own plugin process and the panel in a sandboxed frame
- Single sign-on opens the identity provider in a new tab through Termix instead of a pop-up window, and the panel picks up the session by itself once the sign-in is done. The callback page no longer runs a script
- The panel works without the host editor handle a frame does not get: the single "add as host" button is then hidden, the bulk import is unchanged
- Loading states use the SDK's `LoadingState`

### Added

- Host check: compares your own NetBird hosts with the peers NetBird lists now and finds hosts whose peer is gone, whose NetBird IP changed or whose peer has been offline longer than a configurable number of days (30 by default). Changed IPs can be updated and stale hosts removed after a confirmation; the server re-checks every action and writes it to the audit log. New permission "Check and clean up NetBird hosts"
- The reachability check evaluates posture checks: NetBird client version, OS or kernel version and location. A peer that every allowing policy leaves out because of failed posture checks shows as blocked, and the peer details list each posture check with its result. Network range and process checks are shown as not decidable, because the API does not show them

### Security

- The SSO callback page sends a strict Content-Security-Policy (no scripts, no framing)
- CI: workflow permissions per job, actions pinned to commit SHAs, no inherited secrets, and an override for vulnerable glob/minimatch versions in the SDK's build tools

## 1.2.0

### Added

- The panel names the NetBird user and role behind the credential. With the role "user" NetBird lists only that user's own peers; the panel now says so instead of showing a short or empty list without a reason
- In the "own sign-in, else service token" mode, a personal access token or SSO session that NetBird rejects falls back to the service token, with a notice
- Filters for online peers and for a NetBird group
- Badges for an expired peer login, a peer waiting for approval and peers running the NetBird SSH server
- A notice when your own access token is saved but the sign-in mode ignores it

### Fixed

- A personal or service token pasted with the scheme ("Token nbp_...", "Bearer ..."), in quotes or with a line break was sent as is and NetBird answered 401. Tokens are now cleaned before use
- A valid token that may not list peers (NetBird answers 403, for example when regular users are blocked) is reported as such instead of as a generic API error

## 1.1.0

### Added

- Single sign-on with any OpenID Connect provider NetBird trusts (authorization code flow with PKCE, refresh tokens): NetBird's built-in IdP, Keycloak, Zitadel, Authentik, Entra ID, Auth0 and others. Each user then sees NetBird with their own NetBird permissions
- Own NetBird access token per user as a second way to sign in
- Sign-in modes: service token for everyone (default, the 1.0 behaviour), own sign-in only, or own sign-in with the service token as fallback
- Bulk import: select peers (or all shown) and add them as hosts in one step, with folder, username, SSH port, a saved login and optional tags from the NetBird groups. Peers that already exist as a host are skipped
- Peer details: NetBird version, system, public address and location, login expiry, approval state, NetBird SSH server, DNS names and reachable peers
- Access explanation per peer: which rule allows each checked port, rules between the two peers on other ports, and matching rules that are switched off. Extra ports to check in the settings
- New permission **Import NetBird peers as hosts**

### Changed

- Needs Termix 26.10.3 or newer (plugin API 1.8 for host folders)
- New capabilities `hosts:read`, `hosts:write`, `credentials:use`, `kv:own` and `secrets:own` for the import and the sign-in
- If the NetBird account may not read policies, the panel lists peers and says why reachability is not checked, instead of failing

## 1.0.0

### Added

- A NetBird sidebar panel that lists peers with NetBird IP, DNS label, OS, groups and online state
- Add as host: opens the host editor with name, NetBird IP and SSH port filled in
- SSH reachability per peer from the NetBird access policies, with the allowing policies and a posture check hint
- Settings for the management URL (NetBird Cloud or self-hosted), API token, Termix peer and SSH port
- English and German translations
