# Repository instructions

## Setup and validation

- Use `CONTRIBUTING.md` for setup and required validation commands; `package.json` and the lockfile own dependency requirements and resolved versions.
- For code changes, run the complete automated validation prescribed in `CONTRIBUTING.md`.
- Builds clear the contents of `dist/com.xonika9.codex-deck.sdPlugin`, including logs. If that directory is linked to a live Stream Deck plugin, preserve required diagnostics and run validation in an isolated copy without links to the active `dist`: use `npm run acceptance` for committed `HEAD`, or copy an uncommitted working tree with `rsync -a --exclude=.git --exclude=dist --exclude=node_modules --exclude=release --exclude=outputs . "$tmp/"` and symlink `node_modules` into `"$tmp"` so `docs/` and `README*.md` stay intact for `scripts/build-launcher.mjs`.
- Follow `TESTING.md` when writing, changing, or removing tests.
- `test/release-docs.test.ts` checks `README.md` and `.claude/skills/release/references/checks.md`. When either document changes, run that test using the runner documented in `TESTING.md`.
- Never create branches — always commit and work directly on `main`.
- After building release artifacts, run the release audit prescribed in `CONTRIBUTING.md`.
- Report automated, live-app, and physical-device validation separately. Never describe fixture, compile, build, or package validation as physical-device testing.

## Project invariants

- Develop primarily for Mac and preserve standalone Windows installation, startup, and existing actions. Preserve supported task-source scenarios documented in `README.md` and `docs/ARCHITECTURE.md`, including local OpenCode and saved Fedora SSH connections. Fedora is a chat source, not a Stream Deck plugin platform.
- Do not reintroduce the iPhone application, its infrastructure, or the separate multi-host Codex relay without a separate product decision. Preserve and ignore legacy private settings. Removing other supported functions also requires a separate decision.
- Keep the Codex Chrome DevTools endpoint bound to loopback. Do not expose, forward, or rebind it to a network interface; preserve the authenticated, identity-checked OpenCode SSH path documented in `SECURITY.md`.
- Do not add hotkey or task-database fallbacks to the native bridge without a separate design decision.
- Keep usage actions read-only. Preserve the legacy reset-credit action UUID for existing profiles; consuming credits on press or hold requires a separate product decision.
- Do not commit or distribute proprietary OpenAI or Elgato assets, Codex installation files, databases, logs, rollout files, pairing tokens, personal paths, private runtime state, or generated release bundles. Provider logos (OpenAI/Codex, Anthropic/Claude, OpenCode, Antigravity) that mark which provider a usage key displays are exempt from this rule.
- Update compatibility notes when renderer integration behavior changes.

See `CONTRIBUTING.md` for the pull-request contract and `SECURITY.md` for the complete security boundary.

Use public `#area` entry points between source areas; follow the import direction in `docs/ARCHITECTURE.md`. Native boundary checks require ordinary ESM imports, including `import type`, rather than inline import types or `require`.

Keep task sources independent of one another. Keep the shared queue independent of I/O and the Stream Deck SDK, and keep the launcher independent of that SDK. Follow `docs/ARCHITECTURE.md` for module responsibilities and integration boundaries.

<!-- x9-performance:start -->
## Performance

Performance notes for this repository live in `docs/maintenance/performance/`.

- Before changing code for speed, memory, load, or cost, read `docs/maintenance/performance/README.md`, `docs/maintenance/performance/findings.md`, and the recent entries of `docs/maintenance/performance/journal.md`; do not retry an approach the journal records as rejected without new evidence.
- Keep any wait, retry, or limit that the notes or a code comment mark as a guard, unless the condition it protects is handled another way.
- Claim a performance gain only with before-and-after numbers measured as `docs/maintenance/performance/README.md` describes, and record the attempt in the journal, including reverted ones. When the change fixes a finding in `docs/maintenance/performance/findings.md`, set it to `fixed` and name the check.
<!-- x9-performance:end -->

<!-- x9-context-files-generator:execution:start -->
## Execution discipline

Shared defaults from the `x9-context-files-generator` template. Repository-specific instructions outside this block take precedence. Local contains optional pointers to existing project resources.

- Use the project's existing verification tools. Do not build a separate acceptance framework merely to verify a routine change.
- After a check fails, run the failing check and checks affected by its fix. Repeat a previously passing check when the change could invalidate its result or the project requires a fresh run.
- Keep code comments focused on non-obvious reasons, invariants, and workarounds. Preserve license notices and useful API documentation; avoid narrating the code.
<!-- x9-context-files-generator:execution:end -->

<!-- x9-context-files-generator:sources-of-truth:start -->
## Sources of truth and decisions

Shared defaults from the `x9-context-files-generator` template. Repository-specific instructions outside this block take precedence. Local contains optional pointers to existing project resources.

- Use the repository's existing source for each relevant fact; link to it instead of maintaining a competing copy. Follow explicit project rules when sources disagree.
- Distinguish proposals, accepted decisions, and historical evidence. Do not present an inference or an unapproved proposal as an accepted project decision.
- Read sources relevant to the current task. Do not create a work registry, decision log, or status document merely to satisfy this block.

### Local

- `PRODUCT.md` — product scope.
- Completed plans in `docs/plans/` and audits/evidence in `docs/maintenance/` (excluding `docs/maintenance/performance/`) are historical; an accepted plan for a stage in progress is that stage's contract, and proposal documents remain unapproved until accepted.
<!-- x9-context-files-generator:sources-of-truth:end -->

<!-- x9-context-files-generator:documentation:start -->
## Documentation discipline

Shared defaults from the `x9-context-files-generator` template. Repository-specific instructions outside this block take precedence. Local contains optional pointers to existing project resources.

- Update current documentation affected by a change. Preserve historical plans and research as historical evidence rather than silently rewriting them to describe the present.
- Keep setup and verification procedures in their existing scripts or documentation, with concise entry points in README or agent instructions where useful.
- Keep current work status in its existing home; do not maintain competing status summaries across documents.
- For documentation-only changes, run the applicable documentation checks and inspect changed repository-relative links. Run code checks when the change affects what they verify.
- Use a tool's configured artifact location instead of creating a parallel directory.
<!-- x9-context-files-generator:documentation:end -->

<!-- x9-context-files-generator:compound-engineering:start -->
## Compound Engineering

Shared overrides from the `x9-context-files-generator` template. Explicit user and repository instructions take precedence. Local records existing project facts and scoped delegations; project-specific workflow rules belong outside this block.

These rules bind every Compound Engineering executor that plans or implements a delivery stage and take precedence over skill defaults. The acceptance lead is the user or an agent or role the user has explicitly authorized to accept this work. This block neither requires a CTO nor creates another project role.

- Any work, including review, planning, and implementation, may use a model from another provider configured in this environment and give it the private-repository content the work needs, without separate confirmation. Inside T3 Code, launch such a worker through T3 `delegate_task`, not through a skill's own launcher such as `ce-work` cross-model execution, so the user can see and stop it in the app.
- Multi-model work (Bake-off candidates, oracle panels, cross-model review) follows the active model-routing configuration (`~/.agents/models.md` and `~/.agents/models.json`, with repository `.x9-models.json` and `.x9-cto.json` overrides) unless the user asks otherwise.
- Unless the user explicitly authorizes a different shipping path, shipping for a delivery stage ends at local commits in the authorized checkout: do not push, open or update a pull request, merge, babysit, or write to a tracker. This is the project-defined shipping process for standalone `ce-work` and an explicit `commit only` override for interactive `ce-debug` runs within the stage. Publication after acceptance follows the user's explicit grant and repository instructions; without one, the owner publishes after acceptance.
- For any paid external action in a delivery stage, stay within the approved target, actions, attempt count, and budget; if a previous attempt's outcome is unknown, reconcile it through read-only status or receipts before considering another attempt rather than risking a duplicate paid action.
- Before planning, implementing, verifying, accepting, simplifying, reviewing, or retrying a paid action for a delivery stage with `ce-*` skills (`ce-plan`, `ce-work`, `ce-debug`, `ce-simplify-code`, `ce-code-review`), read `.agents/policies/compound-engineering.md` (and re-read it if compacted) — it owns stage Verification Contracts, depth assessment, per-unit fresh subagent commits, acceptance, simplify/review sequencing, and departures. If the file is missing or unreadable, stop only the dependent stage work and report it.
<!-- x9-context-files-generator:compound-engineering:end -->
