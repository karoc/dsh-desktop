# Agent Note: heartbeat-schedule-reliability

Status: implemented

## Problem

`dsh-heartbeat-check.yml` 是「本机 watchdog 自己死了」的唯一云端兜底：本机 `dsh-doctor` 每天把 `last-ok` 写进 canary，云端 cron 在 `age > 26h` 时评论 `@owner` + 加 `priority:high` + exit 3。它只有一条 `0 3 * * *`，而 GitHub 官方明确 `schedule` 可能延迟、高负载时丢弃。2026-11-25 → 12-01 的 7 个计划日只送达 6 天（延迟 8h26m–10h03m，中位数 ≈8h55m），**2026-12-01 整日没有 schedule run**，当天 `17:43:18Z` 有一条 `workflow_dispatch`（run 46706439593）人工补检查。单条 cron 下「watchdog 死亡」的云端发现上界从 26h 拉到 ~2 天，仓库此前也没有第二个触发器。

## Decision

增加第二条 schedule cron `0 15 * * *`（23:00 CST），保留 `0 3 * * *`；run 命令显式写 `--repeat-hours 168` 把评论去重钉在文件里（等于原默认值，不改脚本逻辑），`--grace-hours 26` 不变 —— 26h 对应本机 doctor 的 24h 心跳周期，与云端一天检查几次无关。workflow 头注释与 `docs/2026-10-24-alerting-and-idempotency-patterns.md`（§0.4 / §2.3 / §3.4 / §3.5 / §7.2 / §8）同步写清：**两条 cron 仍可能被 GitHub 跳过/延迟，不是保证；强保证只能来自 GitHub 之外的外部调度（外部 cron 到点调 `workflow_dispatch`）；本机 `dsh-automation-health.timer` + `dsh-doctor` 每日心跳仍是主判据，云端只做兜底**。外部调度本轮不落地（需常开外部主机 + 调度凭据，属用户动作）。

证据命令：`./scripts/gh run list --workflow=dsh-heartbeat-check.yml --limit 40 --json event,createdAt,conclusion,updatedAt`（2026-12-02 取数；6 条 schedule run 全部 `success`、单次 7–11s）。

负向保证：不把 GitHub `schedule`（含两条 cron）当 SLA 时钟或强保证；不因为加了备份 cron 就放宽 `--grace-hours 26` 或删掉本机 watchdog 的主判据地位；不改 cron 主时间 03:00Z、不改脚本逻辑、不在本 PR 里实际 dispatch。

## Alternatives considered

**只保留单条 cron、靠人工 `workflow_dispatch` 补**：已实际发生（12-01），但补检查依赖有人记得，深夜无人值守时不成立。
**把云端 cron 改密（例如每 6h）**：每个 schedule 条目仍要经过同一条可能延迟/丢弃的队列，曝光面更大、红 run 噪声更多，26h 判据也不需要更密的检查。
**把外部调度（外部主机定时 dispatch）一起落地**：能绕开 schedule 延迟队列，但需要一台常开外部主机与另一份调度凭据，属用户动作、超出本仓库写域 ⇒ 只登记为后续，不在本 PR 假装完成。
**降低 `--grace-hours` 到 24h 或去掉 `--repeat-hours`**：前者把平台排队误判成心跳死亡，后者在停更期刷评论 —— 都是把「平台不可靠」转嫁成假告警/噪声。

## Consequences

买到：云端兜底从「一天一次、可能整日缺席」变成「一天最多两次机会」，多一次检查的成本可忽略（零新增 secret，实测单次 7–11s）；去重语义变成文件里的显式常量，停更期每天最多 2 个红 run（exit 3）、评论仍 ≤1 条/168h、label 每次确保。

代价与边界：① 两条 cron 仍可能同时被跳过/延迟（官方语义），~2 天的发现上界没有消失；② 8–10h 延迟是常态，15:00Z 的备份实际常在 23:00Z–01:00Z 执行，「23:00 CST」只是计划时间；③ 外部调度未落地，强保证仍缺位；④ README.md:794-796 与 docs/2026-10-17-dsh-upgrade-automation-plan.md:779-780 两处「每日一次 03:00 UTC + 旧命令」已随本 PR 同步（Lead 授权扩写域），其余文档未动。

Related: [canary 与反向心跳（A5）](../feature/2026-10-24-doctor-canary-and-reverse-heartbeat.md)、[双心跳架构](../architecture/2026-10-21-dsh-upgrade-heartbeat-dual.md)、[告警/幂等清单](../../../../docs/2026-10-24-alerting-and-idempotency-patterns.md) §3.5。
