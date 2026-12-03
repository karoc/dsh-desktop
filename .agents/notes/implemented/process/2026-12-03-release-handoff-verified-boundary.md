# Agent Note: release-handoff-verified-boundary

Status: implemented

## Problem

The agent verified that tag v0.2.17 was pushed, but not that the working tree was at that tag. It then handed the user `npm run publish:release`, a command that still contained tests, build, release-check, and pack. The user ran it from the feature branch and got `tag does not point at HEAD` plus stale build output after the full test suite. This was not a user execution error: the agent handed over an end-to-end pipeline as if it were a user action, so the user became the first real end-to-end test of an unverified handoff.

## Decision

A new workspace skill `release-handoff` (.dsh/skills/release-handoff/SKILL.md) makes the handoff boundary explicit: the agent executes every reversible step to the last safe/irreversible boundary in the same environment, verifies the artifact, and gives the user only the one human-only step (OTP, install, approval). For npm this means a clean tag worktree, `release-preflight` (HEAD == v<version>, tracked tree clean), `publish:release --pack-only` (tests + gate + build + pack + byte/hash verification), then only `npm publish <verified-tarball> --access public`. The agent must not hand `npm run publish:release`, `npm test && ...`, or a command that still contains build/gate steps; if it cannot run the pipeline, the handoff is labeled unverified and no command is handed. The companion fail-fast gate is `scripts/release-preflight.mjs` in dsh-kanban (PR #7), which refuses a mismatched HEAD/tag before tests. For desktop installs, distinguish identities: dev (`dsh.smoothly.desktop.dev` / `dsh-desktop-dev`) is agent-operable under `dsh-desktop-shell-dev` §4.4 — verify the PID/path, stop only that process, install/start/verify, and confirm the production PID is unchanged; production (`dsh.smoothly.desktop`) remains user-only and is never stopped/installed without explicit approval. A dev authorization does not imply production authorization.
## Alternatives considered

**Rely on release-check at the end of publish:release** was rejected: it caught the defect only after the full suite, and the user had already been handed a failing command. **Ask the user to switch branches and retry** was rejected: it transfers agent work to the user and leaves the same class of unverified handoff. **Only write a postmortem/verbal reminder** was rejected: it does not create a boundary or artifact. **Remove all human steps** was rejected: npm 2FA and production install are genuinely user-only. **Move release-check to the front only** was rejected as insufficient: it catches tag/HEAD but still leaves tests/build/pack in the user command. **Create a separate publish wrapper without verifiable artifact bytes** was rejected: publishing a tarball verified before upload is the stronger contract.
## Consequences

Adds agent time (full test/build/pack) before asking for OTP, which is the point: the user's action becomes only the irreducible step. The skill is workspace-scoped and only effective when loaded/followed; the dsh-kanban preflight is the mechanical backstop. The preflight checks HEAD/tag and tracked cleanliness, not the full release gate; the release gate remains the second barrier. Process overhead is two commands and one handoff artifact; missing them is now a delivery defect, not a user retry. Agent Notes and skill must be kept in sync with any future publish-script change; the note does not modify DSH source or production.

