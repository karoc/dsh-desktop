# Agent Note: notification-session-status-service

Status: implemented

## Problem

2026-12-02 生产版 v0.29.1（壳 0.29.1 + dsh 0.2.3-alpha.3）启动后，`dsh-desktop-session.log` 出现：
`client/log status-error cannot get property "uiSession.sessionStatus" without inject`，随后 `status-dump error`。结果是托盘 ●/○、pending 状态和「需要你」toast 被降级；turn-end 通知仍工作，但这是 v0.29.1 的真实兼容回归。

dsh 0.2.3-alpha.3 把 `ctx.uiSession.sessionStatus` 变成独立的 Cordis 服务 `uiSession.sessionStatus`。没有在 `inject` 里声明就读取它会抛 `cannot get property ... without inject`；本插件为了不让任一服务缺失把整个 dsh boot 卡住，刻意保持 `inject: []`，所以旧读法在 alpha.3 上必然失败。

## Decision

新增 `statusService(ctx)`：先用 `ctx.get('uiSession.sessionStatus')` 按**完整服务名**解析（这是 dsh 0.2.3 的独立服务，可无 inject 查找）；找不到再回退旧的 `svc(ctx,'uiSession').sessionStatus` 形态。`statusOf`、one-shot `status-dump`、`wireStatus` 三处统一走该函数，缺服务时仍按原逻辑重试并打印 `degraded`，不阻塞 boot。

保留 `inject: []`：声明 `'uiSession.sessionStatus'` 会让服务未出现时 fiber pending，dsh web boot fail-closed，白屏风险大于托盘状态收益；这是刻意的 fail-open（通知降级）而不是 fail-closed（整站白屏）。

测试：`scripts/test-client-notifications.mjs` 新增 scenario 40，构造 `ctx.get('uiSession.sessionStatus')` 返回状态表、`ctx.uiSession` getter 抛 `without inject` 的上下文，断言 pending 通知仍触发、`ready uiSession.sessionStatus wired` 出现、无 `cannot get property`；负向对照把 direct lookup 改成 `undefined` 时该测试必须失败（已实跑 exit 1）。资源副本经 `npm run sync:resources` 同步，`test-copy-consistency` PASS。

## Alternatives considered

**把 `'uiSession.sessionStatus'` 加进 inject**：服务缺失时插件 fiber pending，dsh web 对 pending 插件 fail-closed，整站白屏；这正是本插件 2025-11 之后坚持 `inject: []` 的原因——否决。
**只改 `ctx.uiSession.sessionStatus` 的读法而不做完整服务名查找**：在新 dsh 上仍抛 `without inject`，不能修——否决。
**接受降级，不做修改**：托盘 ●/○ 和「需要你」通知是用户可见功能，生产日志已证明回归；不能以“turn-end 仍工作”放过——否决。
**在壳侧把状态服务强行 inject 到插件**：耦合上游内部服务图，版本一变又会白屏——否决。

## Consequences

dsh 0.2.2-rc.5 与 0.2.3-alpha.3 都走同一条 optional 查找：旧版本回退 nested shape，新版本走完整服务名；boot 仍不依赖任何服务。代价是每次首次状态扫描仍可能多一次 `ctx.get` 探测（可忽略），且未来若上游把服务名再改一次，仍会以 `degraded` 暴露而不是白屏。

关联：[plugin-first-open-harness](../testing/2026-12-02-plugin-first-open-harness.md)、[README 托盘说明](../../../../README.md#托盘显示会话明细)。