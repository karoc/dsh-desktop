# Agent Note: autopilot-lock-env-leak

Status: implemented

## Problem

`0.2.3-alpha.3` 的适配在 autopilot 里连续四次卡在 `dsh-adapt` 第 7 步：`test-autopilot-release-resume` 稳定 60 通过 / 4 失败，而同一套件在 pristine HEAD 和保留的适配后 clone 里都 64/0。失败只发生在「autopilot 进程 → dsh-adapt → 全量门禁 → 该套件的 autopilot 子进程」这条链上。

根因是环境变量泄漏：autopilot 用 `DSH_AUTOPILOT_LOCK_HELD=1` 表示当前进程已经持有 flock；`dsh-adapt` 及其门禁子进程继承了这个变量，于是 `test-autopilot-release-resume` 的 case11 启动的 autopilot 实例误以为已在锁内、跳过 flock，四条锁断言（拿到锁/第二实例 skipped-lock/零 gh 调用/A 正常退出）全部失败。适配失败后 `restoredOnFail()` 还原工作树，失败现场被抹掉，所以只有中间态能复现。

## Decision

锁标记只属于 autopilot 自身，不向子进程传播：`scripts/dsh-release-autopilot.mjs` 的 `runAdapt` 以 `env: { ...process.env, DSH_AUTOPILOT_LOCK_HELD: '' }` 拉起 `dsh-adapt`；`scripts/test-autopilot-release-resume.mjs` 的 `runCase` 与 case11 holder 也显式清空该变量，保证套件 hermetic。

刻意保留 case11 的四条锁断言，不把套件改成“适配后跳过”或“版本号不敏感”。验证：`DSH_AUTOPILOT_LOCK_HELD=1 node scripts/test-autopilot-release-resume.mjs` ⇒ 77/0（修复前 60/4）；随后 autopilot 适配 0.2.3-alpha.3 第 7 步 41/41 通过，PR #334 合并，v0.29.1 发布（3 资产）。

负向保证：不改变 autopilot 自身的锁语义；不关闭/放宽 case11；不通过提交适配改动绕过门禁。

## Alternatives considered

**让 `test-autopilot-release-resume` 在 floor==target 时跳过**：会永久丢掉锁语义覆盖，且下次真正的锁回归不会红——否决。
**删掉 case11 或把锁断言改成“可跳过”**：这是该套件唯一证明 flock 真的生效的用例——否决。
**在 dsh-adapt 里提交适配改动后再跑门禁**：门禁就不再测试适配后的工作树，且会改变发布语义——否决。
**在 dsh-adapt 内只清变量、不改 autopilot**：其他门禁子进程仍可能继承；在 autopilot 拉起 dsh-adapt 的边界清空才是正确的所有权边界——否决。

## Consequences

第 7 步在 autopilot 下现在是确定性的；代价是 `DSH_AUTOPILOT_LOCK_HELD` 仍是进程级约定，任何未来新增的“autopilot 子进程再拉起 autopilot”路径都必须同样清空（测试已 hermetic，生产只有 runAdapt 一条路径）。关联：`bug-fix/2026-12-02-autopilot-attempt-decay.md`（同一轮 P0 的计数/传输修复）。