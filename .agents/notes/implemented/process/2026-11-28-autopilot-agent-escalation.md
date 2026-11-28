# Agent Note: autopilot-agent-escalation

Status: implemented

## Problem

自动适配是确定性脚本链，只会退避重试 + 开 SLA 单；遇到「上游破坏性变更 / 门禁自身坏了 / runner 环境漂移」时无法自我修复。2026-11-18→28 实测 204 轮连败、停摆 10 天（alpha.2 删 seam、release PR 悬空、Windows 解压 API 失效），三类根因都只能由 agent 定位。

## Decision

autopilot 在同一目标连续失败 ≥ `--escalate-after`（默认 3）次时，把现场写进 `~/.dsh/state/autopilot-escalations/pending/<target>.json`（原子写、按 target 合并、保留 firstSeenAt、累计 seenCount；同一 target 在 handled/ 里有 24h 内的 finishedAt 则冷却不重复派），日志打 `[escalate]`。值班 agent 通过 `scripts/autopilot-escalation.mjs list|show|finish` 消费请求（一次性迁移到 handled/ 并写 outcome/pr/note），由 harness 定时任务「自动适配值班」（每 2 小时、`new_once` 单会话复用）驱动。边界：agent 只开 PR 不合并、不 push main、不重启任何服务、不动运行中的正式版壳；一次最多处理 1 条、时间盒 30 分钟，修不动就 `finish --outcome blocked`。它与 `scripts/lib/target-fallback.mjs` 分工：回退保证链不被堵死，escalation 保证被跳过的版本仍有人跟进，两者共用 `dsh-release-autopilot-attempts.json`。
## Alternatives considered

**定时轮询改成脚本直接拉起 agent**：dsh CLI 没有 headless agent 运行入口（只有 web/profile/plugin/dump-config），要另写 SDK 宿主并处理模型凭据与工具权限，风险远大于收益。
**每个失败都派一次**：会每小时重复派同一个已知问题；改成按 target 合并 + 24h 冷却。
**让 agent 自行合并 PR**：违反既有纪律（执行方只 push + 开 PR，合并由 Lead 看 CI 后做），且 agent 误合并会直接把坏版本推到用户。
**只做 failover 不做 escalation**：failover 只会跳过不可适配的版本，SLA 上它永远欠账、没人跟进。
## Consequences

代价：值班会话每 2 小时至少一次「空转检查」（成本很低但会占一个会话槽）；请求文件是弱一致状态，需要 agent 主动 `finish`，否则会一直 pending（协议要求 30 分钟内必须 finish，哪怕是 blocked）。
买到的：脚本修不了的失败在 2 小时内被 agent 接手；现场结构化（target/channel/attempts/floor/lastError/detail 路径/issue/日志路径），不需要人从 journal 里拼。
覆盖缺口：值班会话本身若没跑（harness 未启动/任务被停），请求会积压 —— 用 `list` 可查，且 SLA 单仍会照常开。

