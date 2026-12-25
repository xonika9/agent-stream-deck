# Release gate

Run from the repository root with Node.js 24 or newer. `release:prepare` rebuilds `dist/com.xonika9.codex-deck.sdPlugin` and clears its logs; when that directory is linked to the live Stream Deck plugin, follow the isolated-copy rule in `AGENTS.md` and take every `outputs/release-vYY.M.D.N/` path below, including the publishing assets, from that copy. To keep `docs/` and `README*.md` intact for `scripts/build-launcher.mjs`, use `npm run acceptance` for committed `HEAD`, or copy an uncommitted working tree with `rsync -a --exclude=.git --exclude=dist --exclude=node_modules --exclude=release --exclude=outputs . "$tmp/"` (symlinking `node_modules` after `npm ci` in the repo root, or running `npm ci` in `"$tmp"`, and running `git diff --check` in the repo root).

```bash
npm ci
npm run release:prepare -- --version YY.M.D.N
git diff --check
```

`release:prepare` runs the complete automated checks required by `CONTRIBUTING.md`, packages the plugin and launchers, and audits the checksummed output. Inspect `scripts/prepare-release.mjs` against that contract if either changes; do not run the same checks separately before the script.

When this skill changes, use `x9-skill-creator` for structural validation. Tests of that validator belong only to changes to the validator itself; neither is an ordinary product release prerequisite.

On a platform other than macOS, pass a supplied macOS-built archive with `npm run release:prepare -- --version YY.M.D.N --mac-archive /path/to/archive.zip`. Without a supplied archive, the candidate omits the macOS ZIP.

Inspect `outputs/release-vYY.M.D.N/` and require:

- `com.xonika9.codex-deck.streamDeckPlugin`;
- `agent-deck-launcher-windows-vYY.M.D.N.zip`;
- `agent-deck-launcher-macos-vYY.M.D.N.zip` when preparing on macOS or when a macOS-built archive was supplied;
- `SHA256SUMS.txt`, containing every other artifact exactly once with LF line endings.

Then run:

```bash
unzip -t outputs/release-vYY.M.D.N/agent-deck-launcher-windows-vYY.M.D.N.zip
(cd outputs/release-vYY.M.D.N && shasum -a 256 -c SHA256SUMS.txt)
```

When preparing on macOS or including a supplied macOS archive, also run:

```bash
unzip -t outputs/release-vYY.M.D.N/agent-deck-launcher-macos-vYY.M.D.N.zip
```

The macOS archive must be built on macOS, or supplied from a macOS build, because executable modes are part of that artifact's contract.

Record each command and result. A missing executable, dependency, credential, artifact, or permission blocks the gate; do not silently skip it.
