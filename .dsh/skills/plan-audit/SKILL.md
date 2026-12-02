---
name: plan-audit
description: "Use BEFORE presenting or approving any non-trivial plan (multi-file, release, test strategy, process change, external API/credential boundary). Runs an independent read-only adversarial audit against an eight-dimension checklist, forces an assumption ledger, and validates a machine-readable audit artifact with scripts/check-plan-audit.mjs. Prevents the failure mode where the same agent drafts the plan and then calls a few spot checks an audit."
---

# Plan Audit

## Non-negotiables

1. **The planner never audits its own plan.** Spawn a separate read-only verifier (`plan-auditor`) with fresh context and the plan text. It must not edit files or start implementation.
2. **No audit, no approval.** Do not call plan approval / exit plan mode / ask to implement until the audit artifact exists and `node scripts/check-plan-audit.mjs <audit.md>` passes.
3. **Assumptions are not evidence.** Every plan claim is tagged `[已验证: <command/read>]`, `[假设]`, or `[不可验证]`. A `[假设]` may not be the sole basis for a decision; either verify it first or write a concrete fallback/coverage gap.
4. **Audit the failure modes, not just the happy path.** Every gate/acceptance claim needs a negative control (how it fails).
5. **Report the audit honestly.** A plan can pass with residual risks only when they are explicitly listed and accepted; never turn “not checked” into “passed”.

## When to use

- A plan touching more than one file or repo.
- A release, migration, security/privacy, data-deletion, or test-strategy plan.
- A plan that relies on an external API, credential/OTP, running process, or platform behavior.
- Any plan the user is about to approve.

## Procedure

1. **Draft** the plan and an assumption ledger. Do not present it as final.
2. **Create a verifier task** (team task or subagent) with the full plan and this prompt:
   ```
   You are plan-auditor. Read-only: do not edit files, do not implement, do not restart services.
   Try to prove the plan wrong. Read the actual code/docs and run only non-mutating checks.
   Audit in this order:
   1 requirements measurability; 2 code facts; 3 failure/concurrency/data safety;
   4 security/privacy; 5 testability and negative controls; 6 release/reproducibility;
   7 team/write-scope/dependencies; 8 timeline/user boundaries.
   For each dimension: status OK / GAP, evidence (file:line, command, log), and a concrete fix.
   Produce an assumption ledger with [已验证: …] / [假设] / [不可验证] + 影响 + 处理.
   List must-fix items. Do not accept the plan's own assertions as evidence.
   ```
3. **Write the audit artifact** using the required headings below. The Lead writes what the verifier found; the verifier is the source, not the planner.
4. **Run the structural gate**: `node scripts/check-plan-audit.mjs docs/audits/<date>-<topic>.md`. Its `--self-test` proves the validator is not vacuously green.
5. **Revise the plan**. If any P0/must-fix remains, status is `FAIL` or the plan is not ready; re-audit after the fix. Do not silently drop findings.
6. **Present** the plan plus a 3–5 line audit summary: what was verified, what remains an assumption, what was rejected. The approval request must mention the audit artifact path.

## Required audit dimensions

| # | Dimension | Ask |
|---|---|---|
| 1 | Requirements measurability | Is every acceptance criterion observable/countable? Can idle/empty results fake a pass? |
| 2 | Code facts | Does the code actually have the seams/APIs the plan assumes? file:line evidence? |
| 3 | Failure/concurrency/data | What breaks under lock contention, crash, retry, partial write, stale state, restart? |
| 4 | Security/privacy | Tokens/credentials, debug ports, logs, data exposure, destructive writes, production default? |
| 5 | Testability/negative controls | Can each gate fail? Does a mutated input make it red? Is the test mutating real user data? |
| 6 | Release/reproducibility | Version/tag/changelog/artifact/rollback; can the tag be rebuilt? |
| 7 | Team/write scopes | Who writes which files, what is parallel, what is blocked, who verifies? |
| 8 | Timeline/user boundaries | Realistic duration, user OTP/permission, external dependencies, what cannot be verified locally? |

## Required audit artifact headings

```markdown
# Plan Audit: <name>
Status: PASS|FAIL
Auditor: <agent/name>
Date: <ISO date>
Plan: <path or summary>

## 1. 需求可测性
## 2. 代码事实
## 3. 失败/并发/数据
## 4. 安全/隐私
## 5. 测试/负向对照
## 6. 发布/可复现
## 7. 团队/写域
## 8. 时间/用户边界
## 假设台账
## 必须修复
## 结论
```

Assumption entry format:
```markdown
- [假设] <claim> → 影响: <what breaks if false> → 处理: <verify step or fallback>
- [已验证: <command/file:line>] <claim> → 影响: none → 处理: keep the evidence coordinate
- [不可验证] <claim> → 影响: <coverage gap> → 处理: register it; do not use it as a decision basis
```

`Status: PASS` requires `## 必须修复` to be exactly `无`; any unresolved must-fix means `FAIL`.

## Structural gate

```sh
node scripts/check-plan-audit.mjs docs/audits/<date>-<topic>.md
node scripts/check-plan-audit.mjs --self-test
```

The gate checks headings/metadata/assumption treatment and PASS-vs-must-fix consistency. It cannot judge whether the audit is intellectually honest — that is why the verifier is independent and the Lead records evidence coordinates.

## Stop conditions

- If the verifier cannot be spawned, do not claim a formal audit; label the plan `[audit not run]` and ask to switch/obtain an independent review.
- If the approval channel times out, stay in plan mode and summarize the audit + open decisions; do not start implementation.
- If a P0 is found after approval, stop, update the plan/board, and re-audit; do not “fix later”.

## What this prevents

The previous failure mode was: plan written from spot checks, no independent falsification, no assumption ledger, no structural artifact; every later “audit” found avoidable gaps (WSL-only timer, WebView2 CDP assumed, token-bearing logs, stale Cargo.lock, test mutating real data). This skill makes those omissions visible before approval, not after delivery.