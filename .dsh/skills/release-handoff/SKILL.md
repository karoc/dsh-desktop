---
name: release-handoff
description: "Use before asking a user to run any release/install/approval command, especially OTP-gated npm publish, dev/prod install, or a command containing tests/build/gates. Enforces the verified-handoff boundary: the agent executes the pipeline to the last safe/irreversible boundary itself, verifies the artifact, and hands the user only the one human-only step (OTP, install, approval). Prevents handing a command that cannot succeed, such as publishing from a feature branch or stale build output."
---

# Release Handoff

## The rule

**Do not hand a user an operation you have not executed to the last safe boundary in the same environment.**

User actions are limited to things only the user can do:

- a 2FA/OTP prompt;
- installing/restarting an app on their desktop;
- approving a production change;
- granting a permission/credential.

Everything reversible — branch/tag checkout, tests, build, gate, pack, artifact hash, dist-tags, preflight — belongs to the agent. If the agent cannot run it, the handoff is **unverified** and must be labeled as such; never say "try it".

### Dev vs production

- **Dev identity is agent-operable**: `dsh.smoothly.desktop.dev` / `dsh-desktop-dev` is the validation environment. Per `dsh-desktop-shell-dev` §4.4, the agent installs, starts, stops, and debugs it; the user's standing authorization covers this. Before stopping anything, verify the exact PID/exe path is `dsh-desktop-dev`; stop only that PID, never a window-title filter. After install, verify the installed exe version/hash and that the production PID (`dsh-desktop`, `dsh.smoothly.desktop`) is unchanged.
- **Production identity is user-only**: `dsh.smoothly.desktop` / `dsh-desktop` is never installed, stopped, restarted, or upgraded without explicit user approval. A dev authorization does not imply production authorization.
- The user action for a dev install is **none**; for production it is exit/install/approval. Do not confuse the two identities.

Real incident this skill exists for: agent verified only that `v0.2.17` was pushed, not that the working tree was at the tag. The user got `npm run publish:release`, which ran the full test suite and only then failed on `HEAD != tag` + stale build output. The correct handoff was a verified tarball; the user should have only supplied OTP.

## Procedure

1. **Classify**: identify the one irreversible/human-only step. Everything before it is agent work.
2. **Preflight the invariant**: for a release, `HEAD == v<version>`, tracked tree clean, tag exists locally; run the dedicated preflight script, do not eyeball it.
3. **Execute the pipeline up to the boundary** in the exact checkout/artifact:
   - npm package: tests + release gate + build + `npm pack` + tarball listing/hash (`publish:release --pack-only` or an equivalent). Verify the packaged bytes, not the working tree.
   - desktop installer: build, sha256, version/asset check, isolated install/rollback where possible.
   - production: backup/inventory, dry-run/rollback check, then ask for approval.
4. **Produce a handoff record**: HEAD, tag, branch, artifact path, size, sha256/integrity, exact commands already run and their exit codes, and the single user command.
5. **Give one command**. For npm, prefer `npm publish <verified-tarball> --access public`; never hand `npm run publish:release` when it still contains tests/build/gates. The user may see the OTP prompt; nothing else should be left to fail.
6. **Verify after** the human step (registry/tarball/install version) and report; do not rely on the user to run tests.

## Negative controls

Before trusting a handoff, prove it fails on:

- `HEAD` one commit past/before the tag → preflight exit 1;
- dirty tracked tree → preflight exit 1;
- stale build output → release gate exit 1;
- tarball hash/list differs from the gate artifact → fail;
- user command still contains test/build/gate steps → reject the handoff.

## Dsh-kanban npm release

```sh
# agent, in a clean tag worktree:
git worktree add /tmp/dsh-kanban-<version> v<version>
cd /tmp/dsh-kanban-<version>
npm ci
npm run release:preflight   # HEAD == v<version>, clean tracked tree
npm run publish:release -- --pack-only   # tests + release-check + build + pack + verify
sha256sum <tarball>
```

Then hand: `npm publish <tarball> --access public` (OTP only).

If the user reports a release command failure, treat it as an agent handoff defect first: inspect `HEAD`, `git status`, tag target, and build freshness before asking the user to retry anything.

## Dsh-desktop installer/release

- Build the exact version; record installer path, sha256, version, and preinstalled plugin versions.
- Verify on an isolated/dev identity before asking for install; never touch production.
- The user's action is install/restart or production approval, not running gates/builds.

## What this prevents

The previous failure mode was passing off a whole pipeline as a "user action". The user then acted as the first real end-to-end test of an unverified handoff. This skill makes the handoff artifact the agent's responsibility and leaves only the irreducible human step to the user.