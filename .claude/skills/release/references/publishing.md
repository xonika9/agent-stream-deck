# Publishing transaction

Publication changes durable public state. Use this order so every step has a single safe resume point:

1. For a new publication, require `main` with only the reviewed release-owned changes, a passing release gate, no existing version tag or release, and a candidate that fast-forwards `origin/main`. For an interrupted publication, reconcile the durable state below and resume at the first incomplete step.
2. Commit only the release-owned files with `chore(release): prepare vYY.M.D.N`, require a clean worktree, then run `git show --check HEAD`. The build does not embed the commit, so keep the audited artifacts instead of rebuilding them.
3. Push `main` to the verified `origin` without force and confirm the remote branch resolves to the candidate commit.
4. Create one annotated local tag `vYY.M.D.N` at that commit and push only that tag. Never recreate, retarget, or overwrite it.
5. Create a draft GitHub Release titled `Agent Deck YY.M.D.N` for the existing tag, with the changelog section as release notes and every file from `outputs/release-vYY.M.D.N/` as an asset.
6. Verify the draft's tag target, title, notes, and asset names, then make it public and mark it latest.
7. Read the public release back from GitHub and compare its target commit and asset inventory with the local candidate.

Use the repository's configured `origin` owner and name (`<owner>/<repo>`) rather than a hard-coded account. Never upload source archives or generated files beyond the audited release directory.

For draft and public read-back (steps 6–7), query GitHub with `gh release view vYY.M.D.N -R <owner>/<repo> --json name,tagName,isDraft,isPrerelease,targetCommitish,url,assets,body` (`gh release view --json` has no `isLatest` field). To verify latest-release status, run `gh api repos/<owner>/<repo>/releases/latest --jq .tag_name`.

If a step fails, do not repeat non-idempotent operations blindly. Reconcile the durable state first:

Require a clean worktree and verify the recorded candidate commit, any local or remote version tag, any draft or public release, and the audited artifacts and checksums. Existing tags must resolve to that exact commit, and any uploaded assets must match the audited local bytes. Stop on a mismatch or missing candidate evidence; do not rebuild or change the version to bypass reconciliation. Reuse matching state and perform only the incomplete steps:

- after a `main` push, resume from tag creation;
- if the annotated local tag already exists at the candidate commit, push that tag rather than creating it again;
- after a tag push, resume from draft creation;
- after draft creation, edit that draft or upload missing audited assets;
- after publication, finish public read-back and checksum verification if those are incomplete; issue a new patch version for corrections rather than changing the released tag or assets in place.
