# Agent Note: autopilot-attempt-decay

Status: implemented

## Problem

autopilot 的目标回退计数是纯数字且只增不减：某版本连续失败达到 --failover-after（3）次后会被永久跳过，即使根因（探针锚点、门禁缺陷、瞬时 ENOMEM/镜像滞后）已经修好。实测 0.2.3-alpha.3 在 2026-11-28 达到 3 次失败后，autopilot 每 10 分钟只打印 [fallback]、从不重试，SLA issue #315 因此挂 70+ 小时；手工清零只是临时解除，下一次瞬时失败仍会永久隔离。需要把「跳过」从永久状态改成有证据、有期限的状态。

## Decision

失败计数条目现在是 {count, fingerprint, lastFailureAt}（~/.dsh/state/dsh-release-autopilot-attempts.json），autopilot 每轮在 chooseTarget 之前调用 decayAttempts（scripts/lib/target-fallback.mjs 的纯函数；不读写文件、不调 gh）。规则：旧纯数字条目无法证明与当前根因相同 ⇒ 迁移为对象并清零；count >= failoverAfter 且根因指纹与记录不同 ⇒ 清零（根因变了=很可能已修）；同指纹但 now-lastFailureAt > 24h（TTL）⇒ 清零；同指纹且未过 TTL ⇒ 保留跳过；低于阈值的计数不衰减。指纹由 pipelineFingerprint 计算：7 个管线文件（scripts/dsh-adapt.mjs、dsh-compat-probe.mjs、dsh-rehearse.mjs、dsh-release-autopilot.mjs、lib/target-fallback.mjs、test-autopilot-release-resume.mjs、fixtures/dsh-web-app-patch-ids.json）按路径排序后的内容 sha256；文件缺失以固定占位符参与哈希（缺失也是稳定状态，不产生假新指纹）。指纹变化触发的重置受最短重试间隔 5 分钟约束；调用方算不出指纹时不做指纹重置（只留 TTL/legacy 兜底），避免把「未知」当「根因变了」而永不跳过。失败时 recordAttemptFailure 写 {count+1, fingerprint, lastFailureAt}；适配成功由 clearAttempt 删除条目；dry-run 不写盘。chooseTarget 改为读对象格式的 count（旧实现 Number(obj) 恒 0，会让回退失效）。日志逐条打印 [fallback] <ver> 根因指纹变化（…）/距上次失败超过 TTL（24h），重置失败计数。测试在 scripts/test-automation-gates.mjs 的 sla 组（legacy 迁移、同指纹保持、指纹变化重置、TTL 重置、成功删除、对象格式计数驱动回退、指纹稳定性），同套件新增 2 条变异对照：删掉指纹比较、删掉 TTL，sla 组都必须变红。
## Alternatives considered

**只手工清零 alpha.3**：Lead 已在 00:27 做过；不修计数器的话下一次瞬时失败（11-28 的 3 次失败正是 ENOMEM/镜像滞后）又会永久隔离——这正是本 P0 的形态，否决。

**只加 TTL**：不可适配版本会周期性重试、反复吃 SLA（看板卡的 rejected 同此判断）；且根因当天修好也要等满 TTL 才重试，否决。

**用错误文本哈希当根因指纹**：错误里带临时目录、时间戳、端口等易变内容，指纹每次运行都可能不同 ⇒ 假重置、计数器等于失效，否决。

**把指纹写进独立的旁路文件**：多一份状态、多一个并发写点；放进计数条目只是格式扩展，旧读法可兼容，否决。

**只重置低于阈值的计数**：不解决「达到阈值后被永久跳过」这个 P0，否决。

**让调用方各自实现重置逻辑**：格式/边界会分叉且不可单测；收口成 lib 的纯函数（decayAttempts/recordAttemptFailure/clearAttempt/pipelineFingerprint），autopilot 只做持久化与日志，否决。
## Consequences

计数文件格式从纯数字变为对象（读兼容、首读迁移，旧 state 目录无需手工处理）；任何管线源码/夹具改动都会重置所有目标的计数，一次无关的夹具编辑也可能带来一次额外重试——这是刻意的 fail-open 取舍；同一根因仍受 24h TTL 与 3 次阈值约束，不会每 10 分钟重试。覆盖缺口：成功路径的「删除条目」由 clearAttempt 单测覆盖，没有端到端跑一次真实 autopilot 成功轮（成本高；调用点是一行，失败与选目标路径已由 gates 覆盖）；Windows 未单独验证（纯 Node，无平台差异）。关联：docs/2026-11-28-autopilot-agent-escalation.md、.dsh/skills/dsh-upstream-adaptation/SKILL.md §2.5、Agent Note process/2026-11-28-autopilot-agent-escalation.md（escalation 与回退共用计数文件）。

