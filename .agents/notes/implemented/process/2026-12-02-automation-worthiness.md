# Agent Note: automation-worthiness

Status: implemented

## Problem

2026-12-02 的 P2 插件页首开排查里，证据已经足够判断壳侧预暖不可达（Windows 热态 2.1–3.1s，OS-cache 预暖天花板就是热态；唯一真正 <2s 的路线是上游 `readPluginMeta` 缓存），但收尾仍然留下了一个「Windows 用户跑 Node/Playwright 冷测」的手动步骤；进一步讨论时甚至提出再改壳、做启动自动注入，把同一个死路实验产品化。类似模式还出现在 24h soak 人工检查点、云端 7 天调度统计、timers-* 2027 日历提醒：把一次性验证做成了长期人工流程。用户指出这不是现代化设计——问题不在工具，而在没有先问「这个步骤是否值得存在」。

## Decision

新增一个跨工作流的**自动化价值判定闸门**，写进 `CONTRIBUTING.md` 的「自动化价值判定」小节。任何自动任务或人工检查点先过三问：

1. 这一步会改变哪个决策或交付？不会 ⇒ 不做。
2. 现有自动信号（watchdog / CI / fail-loud / issue）能覆盖吗？能 ⇒ 不新增人工步骤。
3. 如果必须人工，是否真的是用户数据 / 凭据 / 外部硬件边界？不是 ⇒ 设计内有闭环；是 ⇒ 明确同意，不伪装成自动完成。

规则：**人工检查点不是交付物**；PR/看板卡不得以「等待用户跑 X」作为完成条件（用户数据 / 凭据 / 外部硬件除外）；不要为一个不会改变决策的测量新增产品代码或发版。

据此关闭的具体项：P2 预暖与壳内自动测量（`card-983688ff`、`card-1f0346c2`；热态已证明壳侧不可达，唯一路线是上游缓存，不建 `DSH_PLUGIN_MEASURE`、不发壳版本）；24h soak 人工检查点（`card-12f8faa0`；watchdog 自动告警即判据）；云端 7 天统计（`card-7482fca1`；两条 cron + 平台边界，外部调度是用户资源）；timers 日历（`card-cd84d5e6`；代码内 2027-01-31 自动 fail-loud）。`scripts/measure-plugin-first-open.mjs` 保留为工具，但不再是门禁、不再要求用户跑。

唯一保留的人工项是 T10 探测留下的约 7 个空会话清理（`card-430d2326`）：会话是用户数据，自动删除的副作用不可逆；必须用户确认，不给它套「自动化」外衣。

负向保证：本决策不改变插件页性能，不修上游缓存，不引入外部调度；它只关闭死路、清理决策债、把未来工作流的准入规则固化。

## Alternatives considered

**做壳内自动注入（`DSH_PLUGIN_MEASURE=auto`，改 `lib.rs`/`shell-chrome.js` + 发 Dev 壳）**：技术可行（`inject_shell_chrome` + `/log` 都在），但它服务的是已被热态数据判定不可达的预暖目标；为一个死路实验增加产品代码、发版和 Windows 验证，属于给错误目标加自动化——否决。
**继续 Windows 手动 Playwright 冷测**：它只是让一次性验证多一个手动依赖；即使拿到冷态数字，也不会改变「壳侧无法 <2s、应走上游」的决策——否决。
**把所有手动都自动化**：24h soak / 7 天统计 / timers 日历本来可以用新 timer/新 workflow/外部调度堆出来，但那些机制的维护成本大于验证价值，且会让系统更复杂——否决。
**自动删空会话**：会话列表是用户数据，空会话可能是有意保留的占位；自动删除不可逆——否决，保留用户确认。

## Consequences

买到：不再有壳测量/预暖代码与发版；不再有 soak/云端/timers 的人工检查点；P2 的结论固定为「上游缓存唯一路线」，工具保留但不阻塞；未来类似需求在开卡前就先过价值闸门。

代价与边界：插件页首开速度本轮**没有改善**；冷态数字仍是覆盖缺口（但不再是待办）；上游缓存 issue 仍只是 draft，是否外发由用户/上游决定；外部调度和空会话清理仍需要用户资源/同意，属于明确的能力边界而非遗漏。

Related: [plugin-rpc-prewarm-feasibility](../../upstream-issues/2026-11-18-plugin-rpc-prewarm-feasibility.md)、[plugin-first-open-harness](../testing/2026-12-02-plugin-first-open-harness.md)、[CONTRIBUTING 自动化价值判定](../../../../CONTRIBUTING.md)。