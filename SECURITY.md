# Security policy

## Supported versions

Only the latest published `vYY.M.D.N` GitHub release on `main` is supported with
security fixes.

## Reporting

Report vulnerabilities through GitHub's private vulnerability reporting for
`xonika9/agent-stream-deck`:
<https://github.com/xonika9/agent-stream-deck/security/advisories/new>.
Do not publish a working exploit, authentication data, Codex databases, rollout
files, or local official SVG assets in a public issue.

## Important boundary

Agent Deck starts Codex with a Chrome DevTools endpoint bound to `127.0.0.1`. This is intentionally local but remains accessible to processes running as the same Windows or macOS user. Do not expose, forward, or rebind that port to a network interface.

The separate Codex relay, remote target selection, and relay tunnel launch paths have been removed. Old private connection files and tokens are ignored rather than deleted; they must still never be committed, logged, or packaged. Existing host action UUIDs remain local. The independent OpenCode SSH authority below is unchanged.

OpenCode monitoring is opt-in. The characterized macOS integration accepts only a descriptor-checked local loopback service and saved SSH connections that authenticate non-interactively through the user's existing SSH configuration. An SSH service without a registration file may be discovered through bounded `opencode pair` and authenticated `opencode api` output inside the adapter; the adapter still requires an unauthenticated `401`/`403` boundary before sending the credential through its temporary loopback tunnel, verifies via `/usr/sbin/lsof` on macOS that the temporary loopback port is owned by the spawned `ssh` child PID before sending Basic credentials, and invalidates the connection immediately if that tunnel process exits. On macOS, local OpenCode registrations likewise verify via `/usr/sbin/lsof` that the listening loopback port belongs to the current user before sending Basic credentials, matching the SSH tunnel check. A Stream Deck acknowledgement may send only the opaque session ID and exact terminal `idle` revision to that already-authenticated service's official session-view route; failure remains a local acknowledgement and never broadens transport authority. A bounded, sanitized task title may cross from the adapter only into the same-process local Stream Deck renderer; it must never enter logs, diagnostics, relays, or release artifacts. The integration must not expose endpoints or credentials, start a stopped service or WSL distribution, open OpenCode SQLite, read process/Chromium state, or project messages, locations, permission/form contents, costs, or token counts outside the adapter. The two exceptions to the process-state rule on macOS: the collector reads the local process table (`/bin/ps`) until one listing succeeds only to terminate leftover tunnels of an earlier plugin process (signalling only processes reparented to init, owned by the current user, whose command line equals the collector's own tunnel command for a currently saved connection with a loopback-only forward), and checks listener PID and local listener user ownership via `/usr/sbin/lsof`.

Release artifacts are audited for private runtime state (including temporary atomic-write and rotated log files), known personal setup markers, protected Codex keycap SVG files, filesystem and ZIP symlinks, and nested archives; `prepare-release.mjs` also verifies required macOS launcher files and executable permissions before swapping a release directory.

User-local SVG icons are sanitized before rendering: active content (`<script>`, `<foreignObject>`, inline `on*` handlers, and dangerous `href`/`xlink:href` schemes) is stripped.

Launcher updates preflight the autonomous runtime and Node.js 24 before stopping the owned watcher. On macOS, Codex app discovery and Spotlight-sourced `cua_node` fallback require `/usr/bin/codesign --verify --strict` against OpenAI's Apple Developer Team ID (`2DC432GLL2`) in addition to `com.openai.codex`. Windows legacy SSH cleanup requires the saved PID, exact saved loopback forwarding target and documented arguments; an unproven tunnel stops migration with an actionable error. Private configuration is preserved; OpenCode and unrelated tunnels are never adopted by port.

## T3 Code source

The macOS adapter uses a separately issued `orchestration:read` bearer session
(verified against the running server's `/api/auth/session` before saving; legacy
one-time pairing remains supported), stored in a current-user-owned regular file
with mode `0600`. It rejects symlinks
and group/other-readable configuration. Configuration updates are serialized
with `t3code-connect.lock`, a permanent current-user-owned mode-`0600` regular
file guarded by a kernel-backed advisory `flock` that the OS releases
automatically on process exit. The saved origin must be loopback HTTP
and match T3 runtime registration with a live process. Redirects are rejected,
requests are bounded, and credentials are never logged or put in Stream Deck
global settings. No T3 command dispatch, database access, desktop credential
decryption, or public network HTTP access is added. Pressing a task key passes
macOS only a `t3code://threads/` link with the opaque environment and thread
identifiers; it carries no prompt, title or credential. See `docs/T3CODE_COMPATIBILITY.md`.

Known limitation: the live-process check confirms that the recorded process ID
exists, not that it still owns the recorded port. If T3 Code exits without
removing its runtime registration, its process ID is reused by another process
of the same user, and a different local account binds the freed loopback port,
the task-source and usage requests send the bearer session to that listener. A
process running as the same user gains nothing, because it can already read the
private configuration. On a single-user Mac this is not reachable; hardening it
for shared Macs (for example, verifying port ownership) needs a separate decision.

T3 remote monitoring accepts explicitly configured SSH aliases only. It uses
non-interactive SSH with strict existing host-key checking and disables local
commands and forwarding. A setup command issues a separate read-only session
using the already-running Linux server executable and verifies its scope against
`/api/auth/session` before saving; polling checks its registered runtime
and saved environment identity and performs loopback HTTP inside that SSH host.
Tokens pass through stdin, never argv or logs. Responses are bounded and each
failed environment loses its stale cards without erasing successful snapshots.
No remote service, relay or tunnel is started.

T3 shell history is parsed incrementally with per-record size/depth limits and
bounded retained relevant tasks. The local request budget is four seconds; an
SSH request has eight, starts at most every five seconds (backing off
exponentially up to five minutes across consecutive SSH failures and resetting
on success or configuration change), and its remote reader
stops itself after seven, even after an SSH disconnect. Remote
history and unused metadata are discarded on the SSH host before compact task
data is returned; partial or malformed snapshots are never published. The usage
reader uses the same SSH command and read-only session to call `server.getConfig`
over the host's loopback websocket; only usage-limit windows, check times,
reset-credit counts and an unavailable marker leave the host.
