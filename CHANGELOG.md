# Changelog

Versions through `0.7.0.2` below are the historical upstream releases by Dazer. Starting with `1.0.0`, releases belong to the xonika9 fork and use its own plugin identity. Releases after `2.2.2` use calendar versions `YY.M.D.N` (UTC date, daily release number).

## 27.1.2.2 - 2027-01-02

### Highlights

- **Lighter macOS watcher steady-state polling:** the macOS background watcher (`launcher/macos/agent-deck-macos.ts`) now separates full app discovery from live bridge checks by caching the verified `Codex.app` bundle until the tracked main process generation changes. While Codex stays open with a healthy bridge, steady 1-second ticks probe only the tracked PID (`/bin/ps -p`) and loopback debug endpoint without running `/usr/bin/mdfind`, scanning `/Applications`, or listing all system processes (cutting steady-state tick time from ~58 ms to ~3.4 ms in isolated local benchmarks; and from ~55 ms to ~23 ms while Codex is closed). Process exits, generation changes, `Info.plist` changes, and recovery restarts invalidate the cache and re-verify the OpenAI code signature (`2DC432GLL2`) before adopting or launching a bundle.
- **Self-contained Windows launcher runtime without `node_modules/ws`:** the Windows launcher build now bundles `ws` directly into `runtime-override.mjs` (matching the macOS launcher and Stream Deck plugin), removing the packaged `node_modules/ws` directory from `agent-deck-launcher-windows-v27.1.2.2.zip`. Running `Start-AgentDeck.ps1 -InstallStartup` on an existing Windows installation automatically cleans up the retired `node_modules\ws` folder (and empty `node_modules`) after preflighting the standalone runtime.

### Compatibility

- Reinstall the macOS launcher (`start-agent-deck.sh install` from the new macOS archive) to pick up the lighter cached watcher loop.
- Reinstall the Windows watcher (`Start-AgentDeck.ps1 -InstallStartup` from the new Windows archive) to switch to the standalone `runtime-override.mjs` and remove the retired `node_modules\ws` directory; Node.js 24 or newer is still required on Windows.
- Profiles, saved settings, existing Codex / OpenCode / T3 Code connections, and plugin/action UUIDs (including legacy `rate-limit-reset`) are unchanged.
- Automated checks (clean `npm ci`, lint, boundaries, typecheck, version check, unit/integration suite with two Windows-only skips, plugin validation, packaging, ZIP integrity tests, `SHA256SUMS.txt` verification, and release audit) passed on macOS in an isolated copy. Live Stream Deck app, installed macOS `LaunchAgent` restart, physical Stream Deck hardware, native Windows execution, and live remote SSH hosts were not tested for this release.

## 27.1.2.1 - 2027-01-02

### Highlights

- **Hardened SVG, SSH, and local state trust boundaries:** imported local SVG keycaps now strip SVG Tiny `<handler>` elements, `<!DOCTYPE>`/`<!ENTITY>` declarations (including internal subsets), and dangerous SMIL animations (`<set>`, `<animate*>`), restrict `href`/`xlink:href` on `<image>`, `<feImage>`, and `<use>` to local `#fragment` references and safe raster `data:image/*` URIs (preserving external `<a>` links), locate root and nested `<svg>` boundaries across comments/CDATA/processing instructions, align `<svg:style>` recoloring, and keep `<style>` boundary scanning linear-time (`O(N)`) on unclosed CSS comments/quotes and trailing backslashes. OpenCode SSH discovery anchors `OPENCODE_REGISTRATION_BEGIN`/`END` markers to exact whole lines, fails closed on malformed framing, and enforces the 64 KiB UTF-8 limit per block. Shared bounded regular-file reads (`src/runtime/file-read.ts`) unify `O_NOFOLLOW | O_NONBLOCK`, `lstat`/`dev`/`ino`, and non-Windows UID checks across host identity, Codex bridge state, and T3 Code local connection files.
- **Improved Codex reliability and lighter macOS watcher I/O:** native Codex Agent presses are now recorded before HID dispatch so failed or timed-out dispatches still send matching releases, and `ensureThreadActivated` disconnects stalled CDP sockets on transport or timeout errors. `CodexSessionOwnershipIndex` batches rollout tail reads (`16` concurrent files max) to prevent `EMFILE` descriptor spikes under launchd limits, switches metadata probes to `lstat`, and hardens rollout reads with Windows-safe `O_NOFOLLOW | O_NONBLOCK`, regular-file checks, and short-read loops. The macOS watcher skips redundant atomic rewrites of `watcher-state.json` when the serialized policy state has not changed.
- **Faster, more deterministic test suite and accurate T3 docs:** parallelized isolated scenarios in `macos-launcher`, `t3code-connect`, `plugin-icons`, and `dependency-runtime` tests (cutting full `npm test` wall-clock time roughly in half without weakening assertions), replaced a timing-racy `drain()` wait in `source-isolation` tests with bounded deterministic gates, added direct trust-boundary unit tests for OpenCode session parsing, T3 Code local connections, and the shared file reader, and reconciled `docs/T3CODE_COMPATIBILITY.md` with the server-side `omitIdleSubagents=1&omitOlderSettled=1` shell query parameters.

### Compatibility

- Reinstall the macOS launcher (`start-agent-deck.sh install` from the new macOS archive) to pick up the reduced `watcher-state.json` disk writes.
- Local SVG keycap `<image>`, `<feImage>`, and `<use>` tags must now use local `#fragment` references or raster `data:image/*` URIs; external `http:`/`https:`/`file:` links on those graphics elements are stripped while `<a>` links remain unchanged.
- Profiles, saved settings, existing Codex / OpenCode / T3 Code connections, and plugin/action UUIDs (including legacy `rate-limit-reset`) are unchanged.
- Automated checks (clean `npm ci`, lint, boundaries, typecheck, version check, unit/integration suite with two Windows-only skips, plugin validation, packaging, ZIP integrity tests, `SHA256SUMS.txt` verification, and release audit) passed on macOS in an isolated copy. Live Stream Deck app, physical Stream Deck hardware, native Windows execution, and live remote SSH hosts were not tested for this release.

## 27.1.1.1 - 2027-01-01

### Highlights

- **Hardened SVG, local state, launcher, and SSH trust boundaries:** imported local SVG keycaps now sanitize `<style>` blocks, inline `style` attributes, and presentation attributes in linear time (`O(N)`), decode character references before checking `href`/CSS values, block `image()`/`image-set()`/`-moz-image-set()`/`@import`/non-fragment `url()`, and tokenize root `<svg>` presentation safely while preserving non-monochrome root `fill` colors. Codex bridge discovery uses the canonical `SystemRoot` PowerShell path on Windows, `/bin/ps -ww` with a 4 MiB buffer on macOS, an anchored `--remote-debugging-port` matcher, bounded `O_NOFOLLOW | O_NONBLOCK` state reads, and per-candidate WebSocket URL validation in `runtime-override`. Private `t3code.json` reads enforce `nlink === 1` with collision-safe `fsync`'d atomic writes; `connect:t3` bounds JSON responses to 16 KiB and cancels unread error bodies; T3 remote SSH validation strictly checks integer `version === 1` and canonical loopback origins; OpenCode SSH parses machine-readable `lsof -Fpn` with strict numeric PID/UID validation, whole-line `remoteBlock` markers, duplicate status rejection, and `O_NONBLOCK` bounded reads for private files and identity keys; host identity directories are created `0o700` with bounded no-follow reads; CodexBar reads use `O_NONBLOCK` and evict cached entries on error; and the macOS launcher hardens runtime staging (`O_CREAT | O_EXCL | O_NOFOLLOW`, `0o700`) and `watcher.log` open/rotate guards.
- **Improved connection, lifecycle, and queue reliability:** Codex discovery classifies stopped apps as `CodexNotRunningError` across macOS and Windows, acknowledges pinned rollout completions reliably when the active catalog is absent, maps off-slot `approval`/`awaiting-approval`/`attention` states in the active catalog, and avoids `JSON.stringify` failures on unserializable TanStack Query keys. OpenCode aborts and rotates credentials before tearing down failed SSH tunnels, propagates aborts through `publishTaskViewed` and ancestor fetches, avoids spurious `SIGKILL` and timer leaks on clean process-group exit, and handles concurrent shared-ancestor fetches at the 200-session limit without false `capacity-exceeded` degradation. T3 Code bounds WebSocket `close()` with a 500 ms `terminate()` fallback, cancels unread error bodies, and supports implicit default port `80` in remote usage reads; `DeckController` resets T3 poll throttling across lifecycle restarts while preserving snapshot expiry, skips un-dispatched Codex key releases, and honors macOS CodexBar usage before `localHost` resolves. The macOS launcher validates malformed `watcher-state.json` payloads on resume and waits for a stopped current watcher to exit before `launchctl bootstrap`.
- **Property inspector, docs, and release-tooling improvements:** Usage and Agent property inspectors escape rendered options, safely parse `actionInfo`, validate plain-object `globalSettings` without clobbering legacy keys, normalize `overviewLayout`, and clarify split-ring orientation and T3 remote SSH fallback; `static/manifest.json` (`Usage Limit` tooltip) and `README.md`/`README.ru.md` align with actual remaining/used and T3 SSH fallback behavior; release scripts share a single bounded ZIP reader (`scripts/zip-reader.mjs`) and stateless `auditReleaseRoots`; and test suites add direct trust-boundary coverage while eliminating fixed sleeps and speeding up release-audit, T3 connect, and T3 SSH tests.

### Compatibility

- Reinstall the macOS launcher (`start-agent-deck.sh install` from the new macOS archive) to pick up the hardened runtime staging, `watcher.log` guards, malformed `watcher-state.json` recovery, and reinstall watcher-exit wait.
- Profiles, saved settings, existing Codex / OpenCode / T3 Code connections, and plugin/action UUIDs (including legacy `rate-limit-reset`) are unchanged.
- Automated checks (clean `npm ci`, lint, boundaries, typecheck, version check, unit/integration suite with two Windows-only skips, plugin validation, packaging, ZIP integrity tests, `SHA256SUMS.txt` verification, and release audit) passed on macOS in an isolated copy. Live Stream Deck app, physical Stream Deck hardware, native Windows execution, and live remote SSH hosts were not tested for this release.

## 26.12.27.1 - 2026-12-27

### Highlights

- **Smaller plugin bundle and lighter macOS watcher:** tree-shaking unused `@elgato/utils` option schemas removes `zod` from the plugin bundle, cutting the packaged `.streamDeckPlugin` archive by ~42% (~356 KB → ~205 KB). The macOS watcher now takes one `/bin/ps` snapshot per discovery iteration instead of two (−50% process spawns), and `LocalActivityIndex.acknowledgedCompletions` is bounded to 2,048 entries with LRU eviction.
- **Hardened loopback, SSH, file-read, and lock boundaries:** Windows launchers (`Start-AgentDeck.ps1`, `Watch-AgentDeck.ps1`), Windows port scanning, and macOS launcher discovery now enforce explicit `--remote-debugging-address=127.0.0.1` and reject conflicting non-loopback addresses. macOS OpenCode local registrations verify port ownership via `lsof` before sending Basic credentials, SSH tunnel exit immediately aborts `verifyIdentity` and collection requests, unadmitted SSH profiles beyond the 17-connection cap no longer open tunnels, and backed-off SSH profiles no longer block healthy ones. T3 Code local/SSH config and lock reads use non-blocking bounded regular-file reads; `connect:t3` uses a kernel-backed `flock` lock (`O_EXLOCK`) held only around the critical section; and user-local SVG icons strip active content (`<script>`, `<foreignObject>`, inline `on*` handlers, and dangerous `href`/`xlink:href` schemes).
- **Stream Deck controller, queue, and rendering fixes:** plugin startup bounds `getGlobalSettings()` to 2 seconds while still applying late responses; already-dispatched Codex Agent presses now send their matching release if the key disappears; dropped stale Micro/Joystick/Encoder presses keep suppressing their matching release until key-up; zero-percent progress rings no longer draw a round-cap dot; `host-toggle` light-theme status labels use accessible high-contrast colors; active OpenCode child sessions map to their root task; T3 SSH credential rejection clears cached quotas immediately; Codex sidebar transient races no longer poison the resolver cache for 15 seconds; empty titles fall back to available labels; stale bridge ports validate `/json/list` before adoption; and macOS launcher/script entrypoints resolve symlinks (`realpathSync`) so installer `self-test` preflights run reliably through `/var/...` temp paths.

### Compatibility

- Reinstall the macOS launcher (`start-agent-deck.sh install` from the new macOS archive) to pick up the single-`ps` watcher, stricter loopback address checks, and symlink-safe `self-test` preflight.
- Property inspector pages now share `static/property-inspector/shared.css` and `shared.js` inside the plugin package; `scripts/prepare-release.ps1` has been removed (`npm run release:prepare` is cross-platform).
- Profiles, saved settings, existing Codex / OpenCode / T3 Code connections, and plugin/action UUIDs (including legacy `rate-limit-reset`) are unchanged.
- Automated checks (clean `npm ci`, lint, boundaries, typecheck, version check, unit/integration suite with two Windows-only skips, plugin validation, packaging, ZIP integrity tests, `SHA256SUMS.txt` verification, and release audit) passed on macOS in an isolated worktree. Live Stream Deck app, physical Stream Deck hardware, native Windows execution, and live remote SSH hosts were not tested for this release.

## 26.12.26.1 - 2026-12-26

### Fixes

- **macOS launcher on non-English systems:** the launcher now reads the process list correctly regardless of the system locale.
- **Safer upgrade from Codex Deck:** if a T3 Code connect command is still running after 15 seconds, `install` stops with an error instead of moving the data directory underneath it. The old watcher is already stopped at that point, so finish or close that command and run the install again. If no such command is running, delete `t3code-connect.lock` in the old `CodexDeck` data directory and retry.
- **Dependencies:** `@elgato/streamdeck` 3.0.9 and `ws` 8.23 or newer, clearing the high-severity `npm audit` findings.

### Compatibility

- Reinstall the macOS launcher (`start-agent-deck.sh install` from the new macOS archive) to get the launcher fixes.
- Profiles, saved settings, existing Codex / OpenCode / T3 Code connections, and plugin/action UUIDs are unchanged.
- Release versions are now dated by UTC.
- CI passed on macOS and Windows, with platform-specific tests skipped on the other platform, and the release gate passed on macOS in an isolated copy. The maintainer reported that the keys work on a physical Stream Deck on macOS with the plugin built from this code before the version bump. Physical hardware on Windows was not tested.

## 26.12.23.1 - 2026-12-23

### Highlights

- **Verified macOS Codex signing and recovery restarts:** macOS launcher discovery, pre-launch startup, and the watcher's Spotlight Node fallback now verify the OpenAI code signature (`codesign --verify --strict`, Team ID `2DC432GLL2`) before running a Codex bundle. Watcher-initiated recovery restarts now wait for `/usr/bin/open` and finish the restart reliably only after `SIGTERM` succeeds, never relaunching an unverified app or a Codex closed by the user; stale watcher PID locks compare process start times so a reused PID cannot stall startup; and pre-rename `CodexDeck` → `AgentDeck` migration coordinates with active T3 connect locks.
- **Safer Stream Deck input handling, lifecycle, icons, and quota expiry:** Micro key, joystick, and encoder commands are serialized per input with a 2-second staleness bound and send matching releases when a held key disappears; dispatched agent press routes survive activation failures; quick reasoning taps surface errors cleanly; removing and re-adding a key reloads local SVG icons; root-stroked and default-filled SVGs render visibly instead of blank keycaps; the plugin awaits collector shutdown on `SIGTERM`/`SIGINT` and exits if the parent Stream Deck process stops; T3 usage keys expire stale data from each source's last successful refresh; and interrupted Codex `working` rollouts yield to native status after 15 minutes while active tool calls keep turns working.
- **Hardened OpenCode, T3 Code SSH, Windows scanning, and release gates:** macOS OpenCode SSH tunnels verify the loopback listener PID via `lsof`, abort pending polls on tunnel exit, log connection failures and recoveries without degrading healthy local OpenCode keys when a remote host is offline, and back off failing OpenCode and T3 Code SSH hosts exponentially from 5 seconds up to 5 minutes. `connect:t3:ssh` drops unrelated damaged entries while requiring `--replace` for a damaged target alias and preserving sibling environments on the same alias. Windows Codex discovery throttles repeated PowerShell scans while Codex is closed; `release:prepare` and `dev` handle Windows `npm.cmd` and spaced Node paths; and release packaging/auditing rejects symlinks, nested archives, and macOS launcher archives missing required files or owner read/execute permissions.

### Compatibility

- The macOS launcher and watcher now require a genuine OpenAI-signed Codex app bundle (`com.openai.codex`, Team ID `2DC432GLL2`). Reinstalling the macOS launcher (`start-agent-deck.sh install` from the new macOS archive) is recommended to pick up signature verification, recovery relaunch, and stale-lock fixes.
- Profiles, saved settings, existing Codex / OpenCode / T3 Code connections, and plugin/action UUIDs (including legacy `rate-limit-reset`) are unchanged.
- Automated checks (clean `npm ci`, lint, boundaries, typecheck, version check, unit/integration suite with two Windows-only skips, plugin validation, packaging, ZIP archive integrity tests, `SHA256SUMS.txt` verification, and release audit) passed on macOS in an isolated copy. Read-only macOS signature verification was checked against local `/Applications/ChatGPT.app`. Live Stream Deck plugin restart, live remote SSH hosts, native Windows execution, and physical Stream Deck hardware were not tested for this release.

## 26.12.19.1 - 2026-12-19

### Fixes

- **Omit T3 Code workflow steps from Stream Deck keys:** threads with `lineage.workflowStep === true` (such as `x9-research-deep` step threads) are now hidden from the active queue like subagents and side chats, matching T3 Code's `isListedThreadLineage` left-menu rule. Previously, completed workflow steps stayed in the queue indefinitely as unread because T3 Code stamps `lastVisitedAt` when creating them.
- **Drop old workflow steps on SSH hosts:** the remote Python T3 shell reader now excludes `workflowStep` threads from `stays_until_read` and forwards `lineage.workflowStep` for live steps, so old completed workflow steps never cross SSH and live remote steps stay hidden unless they actively wait on a user-blocking request.

### Compatibility

- Active user-blocking requests (such as command approval or `userOnly` input) on a workflow step still surface as an orange key on that step, while ordinary `user_input`, `auth_refresh`, proposed plans, and completed or running workflow steps stay hidden.
- Profiles, saved settings, existing Codex / OpenCode / T3 Code connections, launcher files, and plugin/action UUIDs are unchanged. No launcher reinstall is required.
- Automated checks (clean install, lint, boundaries, typecheck, version check, unit/integration suite with two Windows-only skips, plugin validation, packaging, checksum verification, and release audit) passed on macOS in an isolated copy. Live macOS Stream Deck plugin restart verified that local and SSH T3 Code `workflow:*` steps were omitted against T3 Code Nightly `0.1.17-nightly.20261217.6373`. Physical Stream Deck hardware and native Windows execution were not tested for this release.

## 26.12.16.1 - 2026-12-16

### Highlights

- **Hardened Stream Deck key routing and settings:** Agent keys route presses strictly to the last rendered assignment, coalesce repeated key-downs until release, keep reasoning-hold timers bounded and cancelled on stop, recover automatically from failed Codex/OpenCode initialization every 30 seconds, clear emptied Micro slots to a neutral keycap, keep usage property inspectors synchronized with external settings updates, and enforce Codex-only selection on Windows without overwriting saved macOS settings.
- **Safer key rendering, icons, and quota accuracy:** local user SVG icons are confined to regular files up to 256 KiB inside the icon directory without symlinks, imported SVGs preserve IDs, references, and `<style>` blocks while rejecting nested `<svg>`, titles wrap and truncate on grapheme boundaries with XML-safe normalization, stopped Codex clears stale bridge quota/credits while preserving fresh CodexBar windows, and CodexBar reads validate file metadata across the read while keeping standard 5-hour and weekly windows within the 8-window cap.
- **Hardened Codex bridge and macOS/Windows launchers:** CDP discovery disables HTTP redirects, caps responses at 1 MiB, and restricts WebSocket targets to the discovered loopback port; invalid CDP envelopes and failed writes settle cleanly; `New Task` opening is bounded to 5 seconds; macOS discovery subprocesses have finite timeouts; watcher PID lock recovery closes reclaim races and handles `ESRCH`/`EPERM` cleanly; macOS watcher scripts fall back to bundled Node in `Codex.app`/`ChatGPT.app` without Spotlight; macOS host identity metadata preserves `platform: "darwin"` and cleans up failed atomic writes; Windows PowerShell probes reject redirects and validate port ranges.
- **Hardened T3 Code and OpenCode integrations (local and SSH):** T3 runtime files, PIDs, 16 KiB ticket responses, and 8 MiB SSH responses are strictly validated and bounded; dead T3 setup locks are reclaimed safely; reconnecting preserves unrelated config fields; remote SSH deadlines surface as `TimeoutError`, remote usage readers answer WebSocket Ping frames, per-connection T3 usage caches expire from each server's own success time and abort cleanly on stop, malformed provider data ages out instead of immediately blanking keys, and local vs. remote thread keys stay disjoint. OpenCode contains SSH stdin/process errors, drains tunnel output, publishes identity secrets atomically only when missing, cancels sibling requests and readiness probes on failure/retirement, and verifies exact ancestor session IDs.
- **Hardened release packaging and verification:** both launcher archives now ship `docs/T3CODE_COMPATIBILITY.md`, `check:version` and `prepare-release` verify both `package-lock.json` root versions (also enforced in CI), release staging preserves previous releases on failure, `audit:release` checks current private state filenames and rejects symlinks, and macOS packaging handles quoted/spaced repository paths safely.

### Compatibility

- Local user SVG icons placed in the icons folder must be regular files (up to 256 KiB); symlinks inside the icons folder are no longer followed and fall back to labeled keycaps.
- Profiles, saved settings, existing Codex / OpenCode / T3 Code connections, and plugin/action UUIDs (including legacy `rate-limit-reset`) are unchanged. Reinstalling the launcher is optional unless you want the updated macOS/Windows launcher hardening immediately.
- Automated validation (lint, boundaries, typecheck, version check, unit/integration suite, plugin validation, packaging, checksum verification, and release audit) passed on macOS in an isolated copy. Live Stream Deck app, physical Stream Deck hardware, native Windows execution, and live remote SSH host checks were not separately run for this release.

## 26.12.8.2 - 2026-12-08

### Highlights

- **Long-lived T3 Code sessions (local and SSH):** `npm run connect:t3` and `npm run connect:t3:ssh` now use `t3 auth session issue --scope orchestration:read --ttl 3650d` instead of 30-day pairing exchanges, so local and remote Linux T3 Code connections no longer expire every 30 days.
- **Server-verified read-only scope:** both connectors verify `sessionMethod === "bearer-access-token"` and strictly `scopes: ["orchestration:read"]` against the running server's `/api/auth/session` and `/api/orchestration/shell` endpoints before writing `t3code.json`.
- **In-place SSH reconnection:** `npm run connect:t3:ssh -- --replace <ssh-alias>` replaces an existing saved SSH session in place without manually editing `t3code.json`.

### Compatibility

- Existing saved `t3code.json` connections (including 30-day sessions) and legacy one-time pairing (`t3 auth pairing create`) remain supported until you reconnect.
- To upgrade existing 30-day T3 Code sessions to 10-year sessions, reconnect locally with `t3 auth session issue --scope orchestration:read --ttl 3650d --label AgentDeck --json | npm run connect:t3` and remotely with `npm run connect:t3:ssh -- --replace <ssh-alias>`.
- Profiles, saved settings, Codex and OpenCode connections, launcher files, and plugin/action UUIDs are unchanged. No launcher reinstall is required.
- Live verification covered local macOS and remote Linux (`x9-fedora`) T3 Code `0.1.15-nightly.20261207.5851`; Windows runtime execution and physical Stream Deck hardware were not separately re-tested for this release.

## 26.12.8.1 - 2026-12-08

### Highlights

- **Lighter Stream Deck key images:** SVG data-URI payloads are roughly 46% smaller across agent, usage, and host keys (for example, a dark animated agent key drops from 6.7 KB to 3.6 KB) by removing formatting whitespace, unused `<defs>`, SVG defaults, and unnecessary percent-encoding while keeping rendered keys visually equivalent.
- **Faster cold Codex session scanning:** `CodexSessionOwnershipIndex` now scans session tail buffers backwards for relevant event markers instead of decoding and JSON-parsing every line, cutting cold scans on 64 large session files from ~95–109 ms to ~4 ms and halving peak RSS growth.
- **Cached CodexBar usage reads:** repeated `readCodexBarUsage` polls reuse validated entries keyed by file identity (`dev`, `ino`, `size`, `mtime`, `ctime`) while still running every `O_NOFOLLOW`, ownership, permission, and freshness check on each poll.
- **Faster T3 Code shell streaming:** `readShell` uses numeric char-code loops, `indexOf('"')` string scanning, and deferred byte-length accounting, reducing parse time on a 2,000-thread stream from 14.0 ms to 8.8 ms (−36.6%).
- **Faster local and CI test suite:** `npm test` wall-clock time drops from ~18 s to ~3.1–3.4 s (−83%) without removing or weakening any assertions, and macOS state-root path tests now compare POSIX paths consistently on every runner.

### Compatibility

- Key data URIs still use the `data:image/svg+xml;charset=utf8,` prefix with minimal percent-encoding (escaping `%`, `#`, `?`, C0 controls, and non-ASCII characters).
- Profiles, saved settings, existing Codex / OpenCode / T3 Code connections, launcher files, and plugin/action UUIDs are unchanged. No launcher reinstall is required.
- Windows runtime execution and physical Stream Deck hardware were not separately re-tested for this release; macOS live Stream Deck plugin restart and rendering were checked locally.

## 26.11.27.2 - 2026-11-27

### Highlights

- **T3 · Antigravity** keys show the Gemini quota as **5 hours** and **Weekly**, and the shared Claude & GPT quota as separate windows **5 hours · Claude & GPT** (`C5H`) and **Weekly · Claude & GPT** (`CW`). Previously the key showed whichever Antigravity quota was most used.
- Usage keys with a T3 source also read limits from a connected remote T3 Code (saved SSH connection) when the local T3 Code reports none for that provider, or when the local app is not running. Limits are per account, so the remote values are your own. This makes Antigravity limits work on macOS, where T3 Code cannot read the Antigravity sign-in for limits.
- The plugin now asks T3 Code only for the threads its keys can show, locally and over SSH. On a remote host with about 12,000 threads one read dropped from 2–3 seconds and 30 MB to 0.2 seconds and 0.5 MB, and the remote T3 server's CPU use from about 45% to about 5%. Local T3 Code dropped from about 20% to 5%.
- Visible names now say Agent Deck: the macOS LaunchAgent `com.xonika9.agent-deck.watcher`, the data folder `AgentDeck`, launcher files such as `start-agent-deck.sh` and `Start-AgentDeck.ps1`, the release archives `agent-deck-launcher-*.zip`, and the T3 Code session label `AgentDeck`.

### Compatibility

- Reinstall the launcher once to finish the rename: on macOS run `start-agent-deck.sh install` from the new macOS archive; on Windows run `Start-AgentDeck.ps1 -InstallStartup` from the new Windows archive. The installer stops the old watcher, moves `CodexDeck` to `AgentDeck` in one step (Windows: `%LOCALAPPDATA%`), removes the old LaunchAgent or `Codex Deck.lnk`, and starts the new watcher. Until then the plugin keeps using the old `CodexDeck` folder. If both folders exist, `AgentDeck` wins and `CodexDeck` is left untouched.
- Existing T3 Code connections keep working; only new pairings use the `AgentDeck` label. Reconnect with `npm run connect:t3` / `npm run connect:t3:ssh` to rename an existing session.
- Remote usage limits use the existing read-only T3 SSH session; only usage windows, check times and reset-credit counts leave the remote host.
- T3 servers that predate the thread filters ignore them and return the full list, which the plugin still filters itself.
- Plugin and action UUIDs, profiles and saved settings are unchanged. The Windows bridge mutex is unchanged, so an old and a new watcher still exclude each other. Native Windows was covered by the PowerShell fixture on macOS and by Windows CI, not on a Windows machine.

## 26.11.27.1 - 2026-11-27

### Highlights

- **Usage Limit** and **Usage Overview** keys can show Antigravity limits: choose **T3 · Antigravity** as the source. Like the other T3 sources, the limits come from the local T3 Code app, and the key carries a small blue Antigravity badge. Window choices are Automatic, 5 hours and Weekly.

### Compatibility

- Antigravity meters Gemini and the shared Claude & GPT quota separately; the key shows whichever window of the chosen length is the most used. T3 Code reports Antigravity limits only after you sign in to Antigravity with Google there; until then the key shows a dash.
- Profiles, saved settings, existing connections and plugin and action UUIDs are unchanged. Windows actions are unchanged, and the T3 sources stay unavailable on Windows.

## 26.11.23.1 - 2026-11-23

### Fixes

- T3 Code tasks from a saved SSH connection no longer disappear every few minutes behind a "Signals uncertain" key when the remote machine is busy. The plugin now reads each SSH connection at most every five seconds instead of continuously, and a remote read may take up to eight seconds instead of four.

### Compatibility

- State changes of T3 Code tasks on an SSH connection can reach the keys up to five seconds later than before. Local T3 Code, Codex and OpenCode keep their previous refresh rate and limits.
- Profiles, saved settings, existing connections and plugin and action UUIDs are unchanged. Windows actions are unchanged.

## 26.11.22.3 - 2026-11-22

### Highlights

- A completed or failed T3 Code result in a conversation you have opened before no longer disappears after five minutes. Its key stays until you read the result in T3 Code, the conversation is settled, or you press the key.

### Fixes

- A pressed T3 Code result no longer returns when T3 Code has not recorded the visit. Presses are remembered for the latest 1,000 conversations until the plugin restarts.

### Compatibility

- Results in T3 Code conversations that were never opened, and results of subagents and delegated tasks that have a key of their own, still leave after five minutes. OpenCode and Codex results behave as before.
- Unread results come before working tasks, so several unread conversations can take keys from working ones.
- Profiles, saved settings, existing connections and plugin and action UUIDs are unchanged. Windows actions are unchanged.

### Validation

- Local automated macOS validation passed with Node 24.16.0 through `npm run release:prepare`: clean dependency install, lint, import boundaries, types, version agreement, tests with two existing Windows-only skips, plugin validation, packaging, archive integrity, checksums and release artifact auditing.
- Live application checks: a development build of the same code ran in the Stream Deck app and filled its keys from the live local and Fedora sources. The new reader took about as long as the previous one on the live Fedora server. A result that stayed on a live key for more than five minutes was covered by fixtures only.
- This packaged build was not installed; physical key presses and native Windows were not validated.

## 26.11.22.2 - 2026-11-22

### Highlights

- Pressing a T3 Code key opens the displayed conversation in T3 Code, for the local server and for remote servers connected over SSH. If no conversation link can be formed, the press brings T3 Code forward as before.
- T3 Code keys follow T3's left menu: subagents, delegated tasks and side chats no longer take keys of their own. When one of them asks for an approval that only you can give, its visible parent conversation turns orange; if that parent is not in the queue, the asking task keeps its own key.

### Fixes

- With both OpenCode and T3 Code selected, sessions that T3 Code runs through OpenCode no longer get a second key that opens OpenCode Desktop.

### Compatibility

- Conversation links and the OpenCode session rule were checked against T3 Code Nightly `0.1.11-nightly.20261119.4918` and OpenCode `2.3.2`. The session rule is not a public contract; an unrecognized session stays visible.
- Opening a remote conversation requires its environment to be connected in the T3 Code application. While both sources are selected, T3 Code work that runs through OpenCode on a machine whose T3 server is not connected to Agent Deck is hidden.
- Profiles, saved settings, existing connections and plugin and action UUIDs are unchanged. Windows actions are unchanged.

### Validation

- Local automated macOS validation passed with Node 24.16.0 through `npm run release:prepare`: clean dependency install, lint, import boundaries, types, version agreement, tests with two existing Windows-only skips, plugin validation, packaging, archive integrity, checksums and release artifact auditing.
- Live application checks: the key-press code opened one local and one Fedora conversation in T3 Code; a development build of the same code ran in the Stream Deck app and filled its keys from the live local and Fedora sources. Side chats, tasks delegated between environments and pending subagent requests were covered by fixtures only.
- This packaged build was not installed; physical key presses and native Windows were not validated.

## 26.11.22.1 - 2026-11-22

### Highlights

- The product is called Agent Deck everywhere it is shown: the plugin name and action category in Stream Deck, launcher and watcher messages, the bundled guides, and GitHub release titles.

### Compatibility

- Only the displayed name changes. The plugin and action UUIDs, package and launcher filenames, the Windows startup shortcut, local data directories, profiles and saved settings keep their existing Codex Deck identifiers, so this version installs over the previous one.

### Validation

- Local automated macOS validation passed with Node 24.16.0 through `npm run release:prepare`: clean dependency install, lint, import boundaries, types, version agreement, tests with two existing Windows-only skips, plugin validation, packaging, archive integrity, checksums and release artifact auditing.
- The renamed build was not run in the Stream Deck app; physical-device images and native Windows were not validated.

## 26.11.13.3 - 2026-11-13

### Highlights

- Usage Overview has a **Layout** list: Bars (the default), Two rings side by side, or one ring split into a top and a bottom half. Both ring layouts use large equal-size numbers that stay readable on the device, follow Show remaining, and keep the provider badge.
- Usage keys label weekly windows `W` and monthly windows `M` instead of `WK` and `MO`.

### Fixes

- The ChatGPT badge on T3 Codex keys has a visible grey outline, so it no longer looks smaller than the Claude and OpenCode badges on light keys.
- On Agent keys for T3 Code and OpenCode tasks, the host badge moves into the top-right corner when no context ring is drawn; Codex tasks keep it next to the ring.

### Compatibility

- Existing action UUIDs, profiles, saved usage settings and standalone Windows installation remain supported. Keys without a saved layout keep the bars.

### Validation

- Local automated macOS validation passed with Node 24.16.0 through `npm run release:prepare`: clean dependency install, lint, import boundaries, types, version agreement, tests with two existing Windows-only skips, plugin validation, packaging, archive integrity, checksums and release artifact auditing.
- The development builds ran in the owner's Stream Deck app, and the owner approved publication after they were installed. The new layouts were checked only as rendered key images; physical-device images and native Windows were not validated.

## 26.11.13.2 - 2026-11-13

### Highlights

- Usage Limit and Usage Overview keys get a **Show remaining** checkbox: the number and the ring or bar fill show the quota left instead of the quota used. Keys without the setting keep showing usage.
- T3 Codex, T3 Claude and T3 OpenCode usage keys show a small coloured provider badge (ChatGPT, Claude, OpenCode) built from Lobe Icons shapes (MIT). Usage Overview bars sit slightly lower on every key so the badge never covers the top label.

### Fixes

- The Source and window choices in the usage key property inspectors are saved again; Stream Deck had ignored them because they were sent under the action context instead of the inspector's own.
- Working and input Agent keys animate at two frames per second instead of five. With five working agents the plugin now sends about 10 images per second instead of 25, and Stream Deck's own CPU use dropped from about 16% to 5–7% in a live check. Task status changes still appear immediately.

### Compatibility

- Existing action UUIDs, profiles, saved usage settings and standalone Windows installation remain supported. Codex sources without T3 stay unmarked.

### Validation

- Local automated macOS validation passed with Node 24.16.0 through `npm run release:prepare`: clean dependency install, lint, import boundaries, types, version agreement, tests with two existing Windows-only skips, plugin validation, packaging, archive integrity, checksums and release artifact auditing.
- Live macOS checks: the development build ran in Stream Deck with the animation change measured by `nettop` and `top` without screen interaction, and the owner approved publication after the badge fix was installed. The Source selector and badge display in the Stream Deck app were not separately recorded; physical-device images and native Windows were not validated.

## 26.11.13.1 - 2026-11-13

### Highlights

- Usage Limit and Usage Overview keys choose their source per key: Codex automatic (a fresh CodexBar snapshot, otherwise the running Codex app), CodexBar only, Codex app only, or the Codex, Claude and OpenCode limits that a local T3 Code app reports. People with only the Codex app see their limits again while it runs.
- Limit windows follow the provider: 5 hours and Weekly for Codex, plus Weekly · Fable (`FBL`) for Claude and Monthly (`MO`) for OpenCode. Usage Overview shows two bars that the user picks. Keys without a saved source keep working as Codex automatic.
- T3 Claude and T3 OpenCode keys show a small single-colour provider mark in the corner (Simple Icons, CC0); Codex sources stay unmarked.
- Agent keys choose task sources with Codex, OpenCode and T3 Code checkboxes, in any non-empty combination, instead of a single list.

### Fixes

- On Windows, the Agent and usage property inspectors now recognise the platform Stream Deck reports, so T3 sources stay hidden and the OpenCode and T3 Code checkboxes stay disabled.

### Compatibility

- Releases now use calendar versions `YY.M.D.N` (Moscow date, daily release number, no leading zeros). Earlier SemVer releases keep their numbers.
- The T3 limits reader reuses the existing read-only T3 session; no new pairing is needed. It polls at most once a minute and only while a usage key selects a T3 source, keeps the last good values for five minutes, then shows a dash. Verified with T3 Code `0.1.10-nightly.20261111.4544`; its limits response is not a public contract.
- The inspector writes both the new `taskSources` list and the closest legacy `taskSource` value, so an older plugin still reads it (a combination maps to `All`). Saved `All` and `Both` select all three sources.
- Existing action UUIDs, profiles, read-only usage actions and standalone Windows installation remain supported. T3 sources are macOS-only; on Windows a saved T3 source behaves as Codex automatic.
- `SECURITY.md` records a known limitation: the local T3 check confirms a live process ID, not port ownership, which matters only on Macs shared by several accounts.

### Validation

- Local automated macOS validation passed with Node 24.16.0: clean dependency install, lint, import boundaries, types, version agreement, 371 successful tests with two existing Windows-only skips, plugin validation, packaging, both archive integrity checks, checksums and release artifact auditing.
- Live macOS checks read the Codex, Claude and OpenCode limits from a running T3 Code Nightly `0.1.10-nightly.20261111.4544` and a fresh CodexBar snapshot, and rendered every source and window variant in both themes; property inspectors were checked in a browser with a simulated Stream Deck socket. The release build ran in Stream Deck 7.6.1 with the existing usage and Agent keys rendering per the plugin log. Physical-device images, the Codex app usage source and native Windows were not validated.

## 2.2.2 - 2026-11-08

### Fixes

- Log T3 Code connection failures instead of silently clearing T3 task keys. Each local or saved SSH connection reports a rejected credential (with the reconnect command), a stopped local server or changed port, a timeout, an SSH or remote server failure, or an unsupported response once per reason, and logs its recovery. Lines name only `local` or `SSH connection N`, never hosts, tokens or task titles.
- Identify revoked remote T3 sessions: the remote reader now reports HTTP 401/403 with a distinct exit status.

### Maintenance and compatibility

- Add regression coverage for T3 failure and recovery logging and remote credential rejection.
- Existing action UUIDs, profiles, read-only usage actions and standalone Windows installation remain supported. T3 collection remains macOS-only; authentication, loopback binding and request budgets are unchanged.

### Validation

- Automated macOS checks cover the complete candidate, plugin validation, launcher packaging, archive integrity, checksums and release artifact auditing.
- Before the fix, live macOS diagnosis confirmed that the installed plugin showed no T3 keys and logged nothing while T3 Code Nightly `0.1.8-nightly.20261108.4367` rejected its saved credential; reconnecting restored three running T3 tasks in the plugin log. Physical-device validation of this release candidate was not run.

## 2.2.1 - 2026-11-02

### Fixes

- Restore T3 Code task collection when chat history outgrows the previous whole-response limit. Local and saved Fedora SSH sources now scan JSON incrementally and retain only queue-relevant tasks, with bounded records, nesting, memory and request deadlines.
- Keep the last verified T3 task cards through one isolated request timeout. A second consecutive failure clears them; successful empty snapshots, invalid data, authentication failures and configuration changes still clear affected cards immediately.
- Discover Codex Micro modules through a bounded same-host dependency walk when resource timings omit lazy chunks. Successful discovery is cached for the renderer document; failed discovery can be retried.
- Confirm launcher readiness only after a successful six-slot snapshot, retrying temporary slot initialization failures within the existing deadline and preserving the last failure reason.

### Maintenance and compatibility

- Add regression coverage for large and malformed T3 histories, remote parser guards and delayed Micro slot readiness. Clarify release recovery and validation procedures.
- Credit Dmitrii Fedosov (@fedosovdn) for the Micro discovery and launcher readiness contribution in `CONTRIBUTORS.md`.
- Existing action UUIDs, profiles, read-only usage actions and standalone Windows installation remain supported. T3 collection remains macOS-only; saved Fedora SSH connections remain task sources. Authentication, loopback binding and existing request budgets are preserved.

### Validation

- Automated macOS checks cover the complete candidate, plugin validation, launcher packaging, archive integrity, checksums and release artifact auditing.
- The Micro discovery contributor reports live application verification on Windows 11 25H2 with Codex 26.1027.3384.0 and Stream Deck 7.5.1.22901. This is author-reported application evidence, not independent physical-device testing.
- Live macOS application and physical-device validation of this release candidate were not run.

## 2.2.0 - 2026-10-14

### Highlights

- Ready local OpenCode and T3 Code tasks now appear and continue updating while another connected environment is slow. Discovery, collection and publication are independent, with bounded concurrency and a reserved next opportunity for waiting local OpenCode work.
- Codex, usage and T3 work no longer block one another's polling. Image delivery is serialized per key and coalesces pending updates, preserving the latest picture and the task captured when a press begins.

### Fixes and performance

- Reuse successfully parsed unchanged Codex session tails, index completion activity once per queue projection, share common OpenCode parent requests within a collection cycle, and avoid repeatedly clearing already-empty key titles.
- Reuse verified macOS installation metadata and generated plugin icons. File replacement, truncation, failed reads and changed build inputs invalidate the relevant caches.
- Concurrent first OpenCode starts share protected credential preparation. Retired source generations and late native-bridge responses cannot overwrite current tasks or confirmations; an index fork copies only committed observations.
- A failed or removed environment drops its stale cards without hiding successful environments. Exact completion confirmations preserve newer results, and key replacement cannot redirect an in-progress press/release pair.

### Build and compatibility

- Distributable plugins use syntax/whitespace compression and source maps without embedded source text; development builds keep full source maps. Debugging a release requires its map and the matching repository revision.
- Launcher archives include the existing author-provided JPEG referenced by both installation guides, reducing archive size. macOS and Windows launcher code remains uncompressed.
- Existing action UUIDs, profiles, read-only usage actions and standalone Windows installation remain supported. T3 collection remains macOS-only; saved Fedora SSH connections remain task sources. Authentication, loopback binding, freshness rules and protective timeouts are preserved.

### Validation

- Local automated macOS validation passed with Node 24.16.0: clean dependency install, lint, import boundaries, types, 297 successful tests with two existing Windows-only skips, plugin validation, packaging, both archive integrity checks, checksums and release artifact auditing.
- Five alternating synthetic comparisons confirmed local task publication during held remote work. A separate saturated-catalog run covered about 92000 synthetic tasks for ten minutes after warmup without retained-memory growth; measurement limitations and failed attempts remain recorded in the performance reports.
- Live macOS validation confirmed refreshing cards and quota in Stream Deck 7.6.0. The maintainer confirmed matching physical-device images and a single read-only quota press without an error indicator on production code `1b2da42`, before the release-only version bump. The final versioned package was not separately tested on hardware. Native Windows application and device validation were not run.

## 2.1.1 - 2026-10-08

### Fixes

- OpenCode SSH tunnels no longer accumulate on the Mac when Stream Deck kills the plugin without a graceful stop. On its first SSH discovery with a successful process listing, the macOS collector terminates only tunnels that were reparented to `launchd`, belong to the current user, and carry exactly the command line it builds for a saved connection with a loopback forward. Tunnels of the running plugin and any other SSH processes are left alone.

### Maintenance

- CI now runs on this repository for every push and pull request on macOS 15 and Windows 2025, with checkout and setup-node pinned to commit SHAs. The Windows job runs the PowerShell watcher and updater tests that local macOS runs skip.
- Tests exercise behavior instead of source text: controller tests use the public API, renderer and launcher expressions execute in `node:vm`, and the property inspector script runs against a fake DOM. Platform-only tests skip with a stated reason; `TESTING.md` records the testing rules.
- Release checksums and the post-checksum audit moved into `scripts/finalize-release.mjs`; the produced `SHA256SUMS.txt` format is unchanged.

### Validation

- Automated macOS validation passed: clean dependency install, lint, import boundaries, type checking, tests (229 passed, two existing platform skips), plugin validation, packaging, archive integrity, checksums, and release artifact audit. GitHub CI passed the same checks on macOS 15 and Windows 2025.
- Live macOS check: an orphaned tunnel with the plugin's exact command line was terminated after a plugin restart, and the new tunnel answered the OpenCode authentication boundary. User-reported: Agent keys, the OpenCode SSH source, and tunnel cleanup after a forced plugin kill work on a physical Stream Deck. Native Windows application and device validation were not run.

## 2.1.0 - 2026-10-05

### Highlights

- Added macOS T3 Code tasks to the Stream Deck queue, including the local app and explicitly connected remote Linux environments over authenticated SSH.
- Simplified the source selector to Codex, OpenCode, T3 Code, and All. Saved Both settings resolve to All; existing action UUIDs and profiles are preserved.
- Added separate read-only T3 pairing sessions, protected credential storage, environment-scoped identities, and independent failure handling. A failed T3 connection drops its stale cards while successful connections remain visible.
- Serialized connection setup so concurrent commands preserve each other's configuration. Renewing the local connection preserves remote connections.

### Compatibility and behavior

- T3 collection is macOS-only. Windows installation and existing actions remain supported; remote Linux hosts supply tasks rather than running the Stream Deck plugin.
- T3 button presses bring T3 Code to the foreground without selecting a specific conversation. Fresh completed/failed results leave the queue when their button is pressed, the result is reported viewed, or five minutes pass; a newer result can return.
- T3 setup requires a separate read-only connection; SSH setup requires a trusted saved host, Python 3, and an already-running remote T3 server. No desktop credential decryption, service startup, relay, or Codex endpoint forwarding is added. See [T3 setup and compatibility](https://github.com/xonika9/agent-stream-deck/blob/v2.1.0/docs/T3CODE_COMPATIBILITY.md).
- The Both selector option is removed. Its stored value is accepted as All, which includes T3 tasks when connected.

### Validation

- Automated macOS validation passed: clean dependency install, lint, import boundaries, type checking, tests (212 passed, two existing platform skips), plugin validation, packaging, archive integrity, checksums, and release artifact audit.
- Live macOS application validation confirmed local and Fedora T3 tasks together, including the previously missing W34 card. T3 button presses on physical Stream Deck hardware and native Windows application/device validation were not run for this release.
- T3 integration was characterized against Nightly 0.0.46-nightly.20261005.2689. Automated SSH cancellation, timeout, oversized-response and cross-environment collision scenarios remain unverified; successful SSH collection was checked live.

## 2.0.0 - 2026-10-05

### Highlights

- Added the macOS Codex, OpenCode, and Both task-source modes, including local OpenCode and authenticated saved Fedora SSH connections. Viewed OpenCode results leave the queue, and new work in the same chat returns.
- Restored current Codex sidebar and full task-catalog integration, omitted stale stopped local tasks, and stabilized task ownership, queue order, and captured press/release behavior.
- Kept all 53 action UUIDs and existing xonika9 profile assignments. The former host selector now reports the local Codex connection; old private relay settings are preserved and ignored.
- Split maintained code into Codex, OpenCode, agent queue, Stream Deck, and usage areas with checked public imports. Updated dependencies, expanded type checking, and added formatting and boundary checks to macOS/Windows CI.
- Made desktop watcher updates preflight their bundles and confirm the new process, lock, and fresh startup receipt. Preserved loopback-only Codex access and identity-checked OpenCode SSH.

### Breaking changes

- Removed the iPhone application, pairing, widgets, mobile infrastructure, and separate multi-host Codex relay. Fedora remains an OpenCode chat source, not a Stream Deck plugin platform.
- Removed paid reset-credit consumption. The legacy reset action remains a read-only counter; pressing or holding it never spends a credit.
- Requires Stream Deck 7.1 or newer and Node.js 24 or newer for development and launchers; the plugin now uses Stream Deck SDK 3.

### Validation and compatibility

- Local macOS clean install, lint, import boundaries, type checking, tests (207 passed, two Windows-only skips), plugin validation, packaging, and artifact auditing passed.
- Live macOS validation used Codex 26.930.31730, Stream Deck 7.6.0, and OpenCode Desktop 2.0.22 with Fedora OpenCode 2.0.21. The maintainer confirmed ordinary physical Stream Deck MK.2 presses for Codex and both OpenCode sources.
- Native Windows application/device validation and rare physical hold/queue-change cases are explicitly deferred. A separate real SSH collector probe verified disconnect/recovery; installed-plugin retention of active local cards during that outage was not observed. CI results are reported separately from live/device acceptance.
- Codex/OpenCode renderer and service integrations still depend on undocumented interfaces. See the compatibility guide and maintenance report for evidence and limitations.

## 1.0.1 - 2026-08-22

- Fixed handling of `turn_aborted` so stopped Codex tasks no longer remain in the Active queue as working.
- Stabilized working-task order around the latest structural user work start instead of incidental selection, title, activity, or snapshot changes.
- Added a stable fallback for tasks without a trusted start event and retained their queue rank across brief disappearance for up to 24 hours.
- Carried optional work-start metadata through relay protocol v1 while preserving compatibility with mixed plugin and launcher versions.
- Updated multi-host compatibility notes, troubleshooting guidance, and queue-order diagnostics.

## 1.0.0 - 2026-08-11

First stable xonika9 release.

### Highlights

- Added an opt-in Active queue that discovers the complete native pinned and unpinned Codex task catalog, ranks attention, completed, and working tasks, omits idle history, keeps up to six useful tasks on agent keys, and renders unused keys black.
- Preserved exact task identity and the captured host across press/release so tasks outside Codex Micro's native six slots can still be opened without a release jumping to a replacement relay host.
- Hardened optional Windows/macOS relay ownership, socket replacement, stale-message rejection, catalog validation, and UTF-8 payload limits so failures degrade to the native six-slot snapshot instead of leaking or misrouting state.
- Updated renderer discovery for current Codex desktop internals, including full-catalog status mapping, temporary-thread identity, title rendering, active-thread detection, and native microphone dispatch.
- Improved Stream Deck title fitting and multiline readability, usage preview assets, local development watching, and release artifact auditing.
- Kept independent Windows-only, macOS-only, and optional authenticated multi-host operation; Chrome DevTools remains loopback-only.

### Install / update

- Release artifacts now include the xonika9 Stream Deck plugin plus separate Windows and macOS launcher archives with SHA-256 checksums.
- Release preparation is cross-platform through `npm run release:prepare`; the macOS launcher archive is still built on macOS to preserve executable modes.

### Compatibility

- Codex integration still depends on undocumented desktop renderer internals. Use the release notes and troubleshooting guide when a later Codex build changes those signals.

### Breaking changes

- The plugin UUID and action UUIDs moved from the upstream `com.simeo.codex-deck` namespace to `com.xonika9.codex-deck`. Stream Deck treats this as a separate plugin, so existing upstream profile assignments are not migrated automatically.

## 0.7.0.2 - 2026-07-22

- Normalize remote snapshot timestamps to local receipt time so ordinary Mac/Windows clock differences cannot hide working, selected, approval, or usage state.
- Reset a stale opposite-platform control target when the plugin starts without a configured second host, while preserving intentional remote targeting during temporary relay outages.
- Keep unique last-known tasks visible when one iPhone node is offline, clearly mark them offline in the app and widgets, and prevent offline agent keys from dispatching commands.
- Prefer the live connection when duplicate iPhone profiles authenticate as the same computer, including command delivery and displayed connection health.
- Added regression coverage for Mac-only, Windows-only, mixed online/offline, duplicate-profile, and cross-host clock-skew behavior.

## 0.7.0.1 - 2026-07-22

- Fixed one cross-host Codex task appearing twice when a new Windows or Mac thread transitioned from its temporary renderer ID to its stable rollout ID.
- Remember resolved temporary thread aliases across later task selections and relay reconnects so mirrored tasks remain de-duplicated.
- Preserve the available title and context usage from either host when the rollout owner temporarily publishes incomplete renderer metadata.
- Reserve `Not assigned` for genuinely empty agent slots; assigned titleless threads now use `New chat` while their native title is pending.
- Keep a neutral context ring visible until a new thread publishes its first token-count event.
- Added bidirectional Windows-to-Mac and Mac-to-Windows regression coverage for task identity, title fallback, selection changes, and reconnects.

## 0.7.0 - 2026-07-21

- Added a source-distributed native SwiftUI iPhone companion that merges authenticated Mac and Windows snapshots while leaving the Stream Deck plugin independent.
- Added pinned-TLS Nearby Wi-Fi pairing and private Tailscale HTTPS profiles without exposing Chrome DevTools or accepting wildcard/public relay listeners.
- Added native task details, command receipts, Attention Center, optional notifications, one-task Live Activity follow mode, five WidgetKit experiences, and app-local key layouts.
- Added circular 5-hour/weekly usage, a two-window overview, optional context rings, and a centered reset-credit action with a deliberate 1.2-second hold.
- Added portable local iOS signing configuration; personal team, bundle, App Group, relay tokens, and official OpenAI keycap artwork remain outside public artifacts.
- Fixed empty iPhone agent keys drawing two misaligned plus symbols.
- Fixed the iPhone dashboard in landscape with a bounded two-column layout instead of stretching the square Micro device across the full screen width.
- Fixed completed, selected, and mirrored tasks retaining stale working/unread colors across Mac and Windows while preserving fresh approval and active-work signals.
- Fixed long-running iPhone relays retaining stale Codex version metadata after an app update; host identity remains stable and no Codex restart is required.
- Updated renderer discovery and active-task detection for Codex macOS `26.715.70719` and Windows `26.715.8383.0` without hardcoding renderer hashes.
- Added physical-iPhone Swift tests, macOS launcher/watcher self-tests, release privacy audits, and expanded relay, renderer, usage, and project regression coverage.
- Added beginner installation, same-Wi-Fi verification, and release documentation plus explicit inspiration credit for the mobile companion concept.

## 0.6.3 - 2026-07-19

- Fix completed tasks remaining stuck in the green finished state after they are opened.
- Track each structural `task_complete` revision instead of comparing rollout modification times, so harmless file touches cannot resurrect an acknowledged completion.
- Detect the task currently open in each Codex renderer even when it is outside that host's six native Micro slots.
- Propagate the content-free active-task and completion-revision signals through the authenticated multi-host relay, allowing a mirrored task opened on either computer to clear correctly.
- Preserve the visible completion transition for a task that was already open while it ran; only a later activation or Stream Deck press acknowledges it.
- Prevent delayed completion metadata from overriding a newer native working/thinking state.

## 0.6.2 - 2026-07-19

- Added explicit per-host `READY`, `DEGRADED`, `CONNECT`, and `OFFLINE` state to the Windows/Mac target key.
- Native-signal failures now emit a typed relay health event instead of leaving an authenticated connection looking healthy.
- Detect stale remote snapshots from local receipt time, independent of clock differences between hosts.
- Preserve last-known task placement during host failures while marking every affected agent tile orange for uncertain native signals or red for an offline relay; commands still fail safely instead of falling through to another host.
- Restored relay smoke-test compatibility after health-only updates were separated from snapshot delivery.
- Route reasoning up/down through Codex's native encoder-rotation HID events, matching the current Micro implementation after a Codex desktop update removed the old command-runner asset.
- Resolve standalone keycap commands from the currently loaded official Micro bridge while retaining compatibility with older Codex builds.

## 0.6.1 - 2026-07-18

- Fixed a macOS restart loop after an unexpected shutdown when an authenticated Windows relay requested a snapshot before the Codex Micro signals were ready.
- The macOS watcher no longer launches Codex while the app is closed, waits for an unbridged process to stabilize, and uses a generation-independent recovery cooldown to prevent PID-to-PID restart loops.
- Added safe relay error handling, rate-limited offline diagnostics, and a dedicated macOS watcher stderr log.
- Fixed macOS Codex updates exposing avatar-overlay renderer targets before the real main window, which could stop relay snapshots and leave an agent key stuck in `working`.
- Fixed remote agent commands for nested `local:client-new-thread:` task identities being rejected by the relay validator.
- Read the live agent-source setting directly from Codex instead of falling back to Recently updated after app updates.
- Added mode-aware combined agent slots for pinned, recent, priority, and individual Codex Micro assignments while preserving native single-host behavior.
- Interleaved pinned Windows and Mac tasks fairly, de-duplicated mirrored task identities, and routed each key to its real owner.
- Defined individual-assignment conflicts: the Stream Deck computer wins a doubly assigned slot, while the other host fills empty slots; duplicate tasks appear only once.
- Normalized additional native `thinking`, `complete`, `completed`, and `done` status names for stable animations and colors.
- Added diagnostics when the two Codex apps use different agent-source modes.
- Fixed explicit release-audit paths and added regression coverage for private runtime-state rejection.
- Kept CDP evaluation promises alive in the renderer to prevent intermittent `Promise was collected` failures on remote agent presses.
- Added a content-free local session-presence catalog so cloud/SSH mirrors are attributed to the computer that owns the rollout even when Codex omits that task from the owner's six native Micro slots.
- Keeps freshly completed owner sessions visible at unread/error priority instead of dropping them behind idle tasks.
- Bounds and validates relay presence catalogs and clears a derived completion state after that task is opened from the deck.

## 0.6.0 - 2026-07-18

- Added the local macOS Codex Micro launcher and persistent LaunchAgent watcher.
- Added an opt-in authenticated SSH/Tailscale relay for mixed Windows/macOS agent slots and native command routing.
- Added a Windows/Mac target action while keeping agent keys bound to each task's originating host.
- Added host badges and stable `(hostId, threadKey)` routing for the six global agent keys.
- Replaced the one-shot Windows-login launcher with a persistent, single-instance bridge watcher.
- Automatically recovers the bridge after Codex updates, crashes, and normal restarts.
- Detects rapid Codex restarts by main-process generation even when no stopped interval is observed.
- Avoids touching a normal Codex session that was already open when the watcher is first installed.
- Removes stale bridge-port files and records bounded diagnostics in `%LOCALAPPDATA%\CodexDeck\watcher.log`.
- Added independent Windows-only and macOS-only operation from the same Stream Deck plugin package.
- Added host-generic task ownership and global recent-activity ordering for mixed Mac/Windows agent keys.
- Restricted relay listeners and clients to loopback or explicit Tailscale addresses and added hidden token entry on Windows.
- Installed the Windows watcher into a durable per-user location instead of depending on the extracted ZIP folder.
- Added separated release archives, checksums, and an automated audit for private state, personal setup markers, and protected keycap SVGs.

## 0.5.0 - 2026-07-17

- The launcher reuses a healthy existing loopback debug session instead of restarting Codex on every run.
- Added `-ForceRestart` for an explicit clean restart path.
- The source launcher can use the built release helper during local development.
- Added standalone native actions for every official single-size Codex Micro keycap; the microphone remains a true press/release action.
- Added live keycap-registry resolution so command mappings follow the installed Codex build instead of being duplicated in the plugin.
- Added readable themed fallbacks when a user-local SVG is unavailable.
- Prevented overlapping bridge polls, redundant Stream Deck image writes, and idle selected-agent animation traffic.
- Multiple copies of the same action now render correctly across pages and profiles.
- Added compatibility with the Codex `26.715.2305.0` renderer event bus and settings exports.
- Kept approval requests and user questions orange for the current `awaiting-approval` and `awaiting-response` Micro states.

## 0.4.1 - 2026-07-17

Initial public release.

- Native six-slot Codex Micro agent synchronization.
- Animated status tiles for idle, working, unread, approval, error, and empty states.
- Native Micro action, joystick, and encoder event dispatch.
- Direct reasoning-effort increase/decrease actions.
- Loopback-only Codex launcher with runtime module discovery.
- Optional local keycap SVG loading; third-party SVG contents are not distributed.
- Removed development database/log fallbacks and legacy hotkey behavior from the public runtime.
