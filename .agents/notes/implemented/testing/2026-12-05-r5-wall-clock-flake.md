# R5：fetch 退避的墙钟断言是假红源 —— 改 sleep-stub 精确参数 + 调用点注入

Date: 2026-12-05
Class: testing
Plan: `docs/plans/2026-12-05-residual-closure-r2.md` §2（R5）；看板卡 a8eb1fee。

## Problem

2026-12-05 一次本地完整 `npm test` 里，`scripts/test-automation-gates.mjs` 的 flow 组出现唯一的红：
`runner：fetch 连续失败 ⇒ 3 次尝试（默认 2/5s 退避，真实等待 ≥6.5s）`，`fetches=3` 正确但
`elapsed=5418ms`（应为 ≥6500ms）。同一提交的 CI 通过、单独重跑也通过。旧实现用 `Date.now()` 量一次
**真实等待**（runner 默认退避 2s+5s），并把「睡够了」当成「退避发生了」的证据。卡片要求先定性、
不得直接放宽阈值或当成纯 flake。

## 定性（注入式复现，20 轮）

在 0.29.9（`0cace98`）的工作树上用 PATH `sleep` shim（记录每次参数、真实秒数、`date +%s%3N` 与
`/proc/uptime`）复跑 gates 的 runner 场景，并用 `performance.now()`（CLOCK_MONOTONIC）与 `Date.now()`
（CLOCK_REALTIME）分别计时：

- 20/20 轮 sleep stub 收到的参数都是 **2、5**，每段 `/proc/uptime` 都是 2.00s/5.00s；
- **monotonic 总时长 7021–7035ms**（每轮都 ≥7s）；
- **`Date.now()` 差值 5604–8830ms**：单段 `sleep 5` 的 realtime 读数出现过 3583ms，`sleep 2` 出现过 726ms；
- 本机 `timedatectl`：`NTP service: active`、`System clock synchronized: yes`（WSL2 由 Windows 宿主校时）。

结论：**根因是 CLOCK_REALTIME 被 NTP step（回拨 ~1.4s / 前跳 ~1.8s），不是 sleep 被 runner 的
`sleep "$delay" 2>/dev/null || true` 吞掉，也不是 `DSH_AUTOMATION_FETCH_*` 从父环境泄漏**
（父环境为空；sleep 每次都成功；monotonic 恒 ≥7s）。`elapsed=5418ms` 是同一形态：7.0s 的真实等待
被回拨的墙钟读成 5.4s。任何用 CLOCK_REALTIME 量等待的断言在 WSL2/NTP 下都可能假红。

## Decision

`scripts/test-automation-gates.mjs` 的 runner 组改为 **sleep-stub 参数断言**：临时 `RUNNER_SLEEP_LOG`
（每轮独立路径）+ PATH 里的 `sleep` stub 只记录参数并 `exit 0`；显式把继承的
`DSH_AUTOMATION_FETCH_ATTEMPTS/BACKOFFS` 置空（bash 的 `${VAR:-默认}` 把空串当未设置 ⇒ 真的走生产
默认），断言 fetch 恰好 3 次、sleep 参数恰好 `2,5`；`elapsed >= 6500` 删除。新增两条 gates 自身的
变异（`FETCH_BACKOFFS` 默认改 `0 0 0` / `FETCH_ATTEMPTS` 默认改 1 ⇒ flow 组必红），变异总数 15→17。

`scripts/test-autopilot-release-resume.mjs` 的 case13 删除 `elapsed >= 6500`，保留 3 次 fetch、
逐次重试日志、`error.transport=true`、detail 落盘断言，并新增「重试日志含 2s/5s 后重试」这一**无墙钟**
的调用点证据。另加 [13b]：用源码里的 `R5_FETCH_RETRY_BEGIN/END` 标记**逐字抽取生产函数**
`fetchWithRetry`，在 `node:vm` 里注入假的 `run`/`sleep`/`persistDetail` 运行，断言注入的 sleep 收到
`[2000,5000]`、3 次 git 调用、`transport=true`、detail 收到完整 stderr；三条源码文本变异
（`sleep: sleepSync` → no-op、backoffs → 全 0、attempts → 1）必须让对应断言不成立。标记缺失或漂移
⇒ 套件显式失败（fail-loud）。

生产代码只加了标记注释，**行为零改动**：runner 的 sleep 语义（真实等待、`|| true` 吞失败）保持原样，
autopilot 的 `sleepSync`/`FETCH_RETRY` 接线保持原样。

## Alternatives rejected

**放宽阈值 / 失败重跑**：把 `6500` 降成 `5000` 或对该断言重试一次。拒绝 —— 时钟 step 幅度无上界，
阈值只是把假红改小概率；重跑把确定性门禁变成概率门禁，且掩盖「测量方式不可靠」这一事实。

**只测 `retryTransport` 纯函数**：plan 与三路审计已明确否掉。纯函数不覆盖 autopilot 的调用点
（attempts/backoffs/sleep 接线、transport 错误、detail 落盘），而「sleep 注入改成 no-op 必须红」正是
调用点判据。

**把 `fetchWithRetry` 抽到 `scripts/lib/fetch-retry.mjs`**：会动 2000 行进 autopilot 的依赖注入面，
回归风险大于收益；标记 + vm 抽取对生产零行为改动，且能对源码文本做变异。

**改 runner 的 `sleep ... || true` 为显式告警/失败**：根因不是吞 sleep；这会改变生产自动化语义
（sleep 失败时不再继续），超出 R5 写域，必须单独决策。保留现状并在 PR 里登记为潜在缺口。

**保留墙钟但改用 monotonic（如 `performance.now()`）**：断言仍是「真实等待了 7s」，套件更慢且依赖
机器调度；而 runner 的契约本来就是「把 2/5 秒交给 sleep」，参数断言是更强的契约断言。

## Consequences

目标套件对时钟跳变免疫，flow 组少 ~7s 真实等待；退避值现在是**精确契约**而不只是「大概等了」的证据。
代价：[13b] 依赖函数文本与三条变异锚点，重构 `fetchWithRetry` 时必须同步标记/锚点（漂移会红，这是
设计意图）；三条 autopilot 变异是套件内自证（R5 写域不含 `scripts/test-controls.mjs`），若后续把
`test-controls` 扩展到 autopilot 线，可再加一条全局注入对照。

未覆盖/未修：runner 的 `sleep ... || true` 仍会吞掉 sleep 失败（没有本次根因、未改）；生产
`sleepSync`（Atomics.wait）本身仍无直接计时测试，与改动前一致；真实负载下 runner 的等待时长仍只由
`retryTransport` 单测与本次参数断言间接保证。

## 相关

- 计划：`docs/plans/2026-12-05-residual-closure-r2.md` §2
- 卡片：`card-a8eb1fee`（npm test 偶发红：fetch 退避墙钟断言）
- 同族测试策略：`.agents/notes/implemented/testing/2026-10-19-automation-gate-self-verification-suite.md`、
  `.agents/notes/implemented/testing/2026-10-31-gate-credibility-controls-expansion.md`
