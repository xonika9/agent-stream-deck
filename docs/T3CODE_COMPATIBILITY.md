# T3 Code task source

The macOS Agent inspector selects task sources with one checkbox per source:
`Codex`, `OpenCode`, and `T3 Code`. Any non-empty combination works and the last
checked box stays on; checking all three matches the old `All` value.
Legacy `Both` settings resolve to all three. The inspector writes both the new
`taskSources` list and the closest legacy `taskSource` value (`All` for
combinations) so an older plugin version keeps working. Any selection besides
Codex alone forces Active queue without changing the saved Codex preference.
Windows installation and existing actions are unchanged; T3 Code collection is
currently macOS-only.

## Connect the local server

The setup commands below run from a source checkout of this repository with Node.js
24 or newer and dependencies installed with `npm ci`. They are setup tools; the
installed Stream Deck plugin continues polling without that checkout process running.

Start T3 Code normally. Issue a long-lived read-only bearer session with its own
CLI, then pipe the JSON directly into the connector:

```sh
t3 auth session issue --scope orchestration:read --ttl 3650d --label AgentDeck --json | npm run connect:t3
```

If `t3` is not installed on PATH, use the CLI bundled with the desktop app.
For the characterized nightly macOS application:

```sh
ELECTRON_RUN_AS_NODE=1 '/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)' '/Applications/T3 Code (Nightly).app/Contents/Resources/app.asar/apps/server/dist/bin.mjs' auth session issue --scope orchestration:read --ttl 3650d --label AgentDeck --json | npm run connect:t3
```

Running this command creates a separate 10-year (`3650d`) T3 bearer session
scoped strictly to `orchestration:read`. The connector verifies the session
method and read-only scope against the running server's `/api/auth/session`
endpoint, verifies the shell endpoint, and stores the bearer token in the
current user's `~/Library/Application Support/AgentDeck/t3code.json` with mode
`0600` (`CodexDeck` until the launcher's `install` step has moved that folder).
Legacy one-time pairing credentials (`t3 auth pairing create`) and previously
saved sessions remain supported until reconnected. Do not paste credentials into
chat or Stream Deck settings. Expired or revoked sessions require connecting
again. The plugin never issues credentials itself.

The adapter reads `~/.t3/userdata/server-runtime.json`, checks that the recorded
process is alive and its origin matches the connection, and sends only loopback
HTTP requests. A changed server port requires connecting again. Custom base
folders remain unsupported. Remote Linux T3 servers can be added over SSH as described below.

## Connect a remote Linux server

With T3 already running remotely and the SSH host saved in your SSH configuration,
run `npm run connect:t3:ssh -- <ssh-alias>`. Python 3 must be available on the remote
host; its existing host key must already be trusted. The connector uses non-interactive
SSH with strict host-key checking, discovers the already-running T3 executable,
issues a separate 10-year (`3650d`) `orchestration:read` bearer session through
`t3 auth session issue`, and verifies its scope against `/api/auth/session` and
the shell endpoint before saving.
Both setup commands serialize configuration updates with a user-private
`t3code-connect.lock`, a permanent current-user-owned mode-`0600` regular file
guarded by a kernel-backed advisory `flock`, so concurrent connections cannot
overwrite each other. The OS releases the lock automatically on process exit,
and the connector never deletes or reclaims the permanent file. Overflowing or
unsafe lock file conditions fail closed with an actionable error. The connector preserves the local connection. Re-running for an already connected alias checks
and reuses that session. To replace an older 30-day or revoked session in place,
run `npm run connect:t3:ssh -- --replace <ssh-alias>`. Up to eight remote connections are supported.

The plugin polls each saved environment over SSH. Credentials travel through stdin,
never command arguments, desktop credential decryption, or public HTTP. The remote
runtime must remain live and its environment identity must match the saved identity.
No service is started, no tunnel is opened, and no Codex endpoint is forwarded.
The remote server uses its loopback HTTP endpoint internally. Remote identities are
namespaced by environment, so equal thread IDs cannot collide with local tasks.

## Queue behavior

The source and local setup connector use `GET /api/orchestration/shell?omitIdleSubagents=1&omitOlderSettled=1`
with `x-t3-orchestration-protocol: 2`, locally and on SSH hosts. With these
trims T3 reads its thread index first and builds only threads that are not
settled and subagents that are still live (running, waiting on a request, or with
background work). Keys never show what this drops: settled threads, and idle
subagents, since a nested thread reaches a key only while it asks the user. A
server that predates the trims ignores them and returns the full shell, which the
reader still filters itself (verified against T3 Code `0.1.12-nightly.20261124.5191`). It consumes V2 thread status, pending runtime
requests, proposed plans, background work, run timestamps and `lastVisitedAt`.
It never opens T3's database, decrypts desktop credentials, dispatches commands,
or changes provider/model settings. Shell message previews and private project
metadata are discarded inside the adapter; only bounded sanitized task titles,
opaque IDs, normalized states and timestamps reach the renderer.

Pending input/approval/plans appear orange; preparing/queued/starting/running
work appears blue; fresh completion appears green; failed results appear red.
Archived, deleted, settled, snoozed, idle and interrupted chats are omitted.
Threads omitted from T3's left menu are omitted too: subagents (including
delegated tasks), side chats, and workflow steps (`lineage.workflowStep: true`).
Forks and independently launched threads remain. When a hidden thread asks the
user, its nearest visible ancestor in the same environment turns orange; if that
ancestor is not in the queue, the asking thread keeps its own key. A side chat's
proposed plan counts as such a request. As in T3, an agent's ordinary question
to its caller, a subagent's or workflow step's proposed plan, a credential
refresh, a request without an active run and a provider-native subagent's
request are not forwarded. A task delegated from another environment is omitted
only while the thread that delegated it is in the queue, and keeps its own
orange key when it asks the user; T3 itself nests it whenever that thread is
known and not archived. Local display filters kept by the T3 application, such
as hidden tags, are not visible to the plugin.
A completed or failed result stays until T3 reports it visited, the thread is settled
or otherwise omitted, or its key is pressed. A thread the user has never opened, which
T3 does not mark unread, instead expires five minutes after its terminal timestamp, as
does work another agent drives (subagents, side chats, workflow steps and delegated tasks). Opening the
conversation in T3 Code records the visit on its server, so the key clears on the next
successful read without a press. Presses are remembered only until the plugin restarts, for the
latest 1,000 conversations. A press opens
the displayed thread in T3 Code through its `t3code://threads/<environment>/<thread>`
link and acknowledges only the exact displayed terminal revision locally. The link
never carries a prompt. Remote threads need their environment connected in the T3
application. If no link can be formed, the press only foregrounds T3 Code. The
plugin itself publishes no visited update. A newer
terminal timestamp admits the result again. Key-up sends no Codex command.
T3 keys display `T3` and have no Codex context ring.

Missing credentials, unsupported response shapes, HTTP/SSH failures and excessive
response size produce degraded health and clear stale tasks from the
failing connection while retaining successful environments.
The plugin log records each connection's failure once per reason and its
recovery: a rejected credential (reconnect with the setup command), a stopped
local server or changed port, a timeout, an SSH or remote server failure, or an
unsupported response. Lines name only `local` or `SSH connection N`, never
hosts, tokens or task titles. Remote credential rejection and the remote reader's
own wall deadline are reported through dedicated reader exit statuses.
An isolated HTTP or SSH deadline, including the remote reader's deadline, instead
retains that connection's last verified tasks for one failed cycle, with degraded
health and unchanged observation times. A second consecutive failure clears them;
a successful response replaces them immediately, including an authoritative empty
snapshot. Invalid data, authentication failures and configuration changes still
clear affected tasks immediately. The local four-second, SSH eight-second and
remote seven-second budgets remain unchanged.
Each environment commits its full verified snapshot independently; pending
requests preserve the previous snapshot's observation time. A shared 1200-ms
controller clock triggers the source without waiting for Codex, quota or SDK
work. The source reconciles configuration and starts only idle environment jobs,
with the existing local-plus-eight-SSH capacity. It does not add another clock
or abort a remote request when a local poll starts. Health remains connecting
until required first responses arrive, degrades on a known failure, and becomes
ready when all required environments have responded successfully; ready tasks
are available during the intermediate state.

Changing credentials, environment identity or local runtime generation retires
only the affected job. An invalid private configuration clears all jobs as
before. Exact terminal acknowledgements are checked again at commit, so a
pending response cannot restore an acknowledged revision. These changes are
covered by local fixtures; they do not establish a new live T3/Fedora or physical
device compatibility result.
HTTP requests retain their four-second budget. The shell is read incrementally,
one JSON record at a time; inactive history counts toward neither the retained
task limit nor an aggregate response-size cap. Each raw JSON record is limited to
262144 UTF-16 code units and 64 nested containers. At most 10000 relevant tasks and
eight MiB of their JSON are retained. Malformed or incomplete snapshots are
rejected atomically, preserving successful environments as before.

SSH polling retains its eight-second total budget (pairing setup allows ten
seconds). The existing remote Python 3 reader performs the same incremental
scan, removes inactive history and unused metadata on Fedora, and sends only
queue-relevant fields. Its compact output remains limited to eight MiB. The
reader also has its own seven-second wall deadline, covering processing as well
as socket waits, so it stops even if its SSH client disconnects mid-scan. The
ordinary plugin collection still makes the final status, freshness and exact
acknowledgement checks.

The T3 HTTP shell supports the server-side `omitIdleSubagents=1` and
`omitOlderSettled=1` trims described above, so settled threads and idle
subagents are skipped on supported servers, but it has no pagination or
active-only filter. Its WebSocket `orchestration.subscribeShell` supports deltas
but begins with an initial shell snapshot; switching transports alone would
retain the startup size problem. The read-only HTTP session is not accepted at
`/mcp`. Collection therefore continues through the existing authenticated shell
API. History growth no longer requires raising a whole-snapshot byte or row
limit in the plugin, but non-omitted threads (and all history on servers that
predate the trims) are still sent over the loopback HTTP connection on each poll
and must finish within the existing time budget. Pagination or an active-only
server-side API is still needed to remove that remaining scan and transfer cost.
Acknowledgements are process-local and are never distributed or persisted.

## Usage limits

Usage Limit and Usage Overview keys can read Codex, Claude, OpenCode, and Antigravity
limits from the local T3 Code app instead of CodexBar or the running Codex
app. The reader reuses the read-only session created above, so no new
pairing is needed. Each poll requests a fresh websocket ticket with
`POST /api/auth/websocket-ticket`, opens
`ws://<loopback>/ws?orchestrationProtocol=2&wsTicket=...`, sends
`server.getConfig`, and reads `providers[].usageLimits` from the `Exit`
response. The ticket travels only in the socket address, a new ticket is
requested per poll, and the socket closes after the reply. Tokens, tickets,
addresses, and the raw response never enter logs or stored files.

The plugin polls at most once a minute, only while at least one usage key
selects a T3 source, and never starts a second request before the previous
one finishes. Each request is bounded by a five-second timeout and an
eight-MiB payload cap. Stopping the controller cancels any pending ticket,
websocket, or SSH usage request and discards its late result; a later poll
starts a fresh generation within the same cadence. Verified against T3 Code
`0.1.10-nightly.20261111.4544`. The `server.getConfig` shape is not a public
contract, so an unrecognized response renders as a dash rather than a
number; check this section again after updating T3 Code.

Limits are account-scoped, so the reader also asks every saved SSH environment
from the section above in the same poll. The remote reader opens the same
websocket on the SSH host's loopback endpoint with that environment's read-only
session (`server.getConfig` requires only `orchestration:read`) and returns only
each provider's windows, check time, reset-credit counts, and an unavailable
marker; labels, messages, and account fingerprints stay on the host. A provider
takes fresh local windows when present, otherwise fresh windows from the first
SSH environment in configuration order that reports them. Each saved
environment caches its snapshot by connection identity together with the time it
last succeeded; removing or changing a connection discards its cached values
immediately, and reusing a cached value never extends its age. A failed source's
cached values remain for at most five minutes as a fallback and are marked stale
per displayed provider, so that provider's key shows the warning colour while
fresh providers keep their normal colour; recovery clears the warning. This
covers a provider whose local sign-in T3 Code cannot read for limits, such as an
Antigravity Google account whose macOS login lives in the keychain. When the
local server is unreachable but an SSH environment answers, keys stay ready on
fresh remote values. The SSH request keeps the eight-second budget and
seven-second remote deadline of task polling. Antigravity was verified against
T3 Code Nightly with Antigravity CLI `1.5.17` on 2026-11-26.

Windows keys never use this path: a saved T3 source resolves to the
automatic Codex source there. When the saved session is rejected or the
server is unreachable, keys show a dash unless another source has cached
values. On timeouts or unrecognized responses, keys keep the last good values
from each failed source for at most five minutes with the warning colour, then
show a dash; recovery restores the normal colour.

## Evidence

The adapter contract was checked against the installed T3 Code Nightly `0.0.46-nightly.20261005.2689` V2
schemas and protocol header on 2026-10-05. The nearby source checkout used an
older orchestration shape and was not used as the final runtime contract.
Automated HTTP fixtures exercise authenticated collection, selection and
revision acknowledgement. Build/package checks do not establish live-app or
physical Stream Deck acceptance. Live acceptance requires creating the separate
connection above and checking running, approval, completion and failure states
in the installed plugin; physical-device testing must be recorded separately.

Live macOS verification on 2026-10-05 confirmed two running local tasks and one
running Fedora task in the same source. This is application validation, not physical
button testing; Windows T3 collection remains unsupported.

On 2026-10-19 the remote reader was exercised on Fedora with 12000 inactive
records (over eleven MB), five relevant tasks, split UTF-8/JSON input, malformed
snapshots and the per-record, depth and relevant-task guards. Local fixtures
execute the actual Python program with an isolated HOME and HTTP service. These
checks verify collection and guards, not physical Stream Deck operation.

On 2026-11-22 the left-menu rule was read from the installed client of T3 Code Nightly
`0.1.11-nightly.20261119.4918` and compared with the live local and Fedora shells,
where running delegated tasks were present as `lineage.relationshipToParent: "subagent"`.
No side chat, cross-environment delegation or pending subagent request was present;
those cases are covered by fixtures only.

The same T3 Code build registers the `t3code://threads/<environment>/<thread>` link.
On 2026-11-22 the source's key-press path opened one running local thread and one
running Fedora thread in the macOS application, confirmed by its window title. Both
had plain UUID identifiers; identifiers that need percent-encoding, such as launched
`mcp:launch:` threads, are covered by fixtures only. This is application validation,
not a physical button press.

On 2026-12-19 T3 Code Nightly `0.1.17-nightly.20261217.6373` was checked for
`isListedThreadLineage`, which also omits `lineage.workflowStep === true` threads
(for example `x9-research-deep` steps whose `lastVisitedAt` is stamped at creation).
Completed workflow steps were observed in both live local and SSH shells; local and
remote reader filtering for `workflowStep` and its user-request forwarding are
covered by fixtures.
