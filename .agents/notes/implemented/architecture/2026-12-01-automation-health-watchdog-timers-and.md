# Agent Note: automation-health-watchdog-timers-and

Status: implemented

## Problem

自动化链路的‘没有告警的告警’此前只有一层：dsh-doctor 每日写 canary 的 last-ok，云端每日读它。四份审计确认了三个盲区：① 本机 timer 停摆/被 disable/mask/删除时，没有任何本机机制开单；② timer 触发 ≠ 工作成功（service 退出非零、tag-dispatch 没被派发都看不出来）；③ 用 LastTriggerUSecMonotonic、list-timers --json、Node 直接 Date.parse(CST) 都会给出错误时间（systemd 255 实测：timespan 串 / 不存在 / 偏 14h），而只用 last-ok 的云端判据会被‘失败运行仍推进 last-ok’的历史事故重演。

## Decision

已交付 PR #328（feat/automation-health）：新增 scripts/dsh-automation-health.mjs —— 每 5 分钟只读探测 dsh-watch/dsh-tagdispatch/dsh-autopilot/dsh-doctor 四个 .timer：时间源只用 realtime LastTriggerUSec（busctl --user get-property 的微秒 epoch 优先，GNU date -d 兜底，剥掉时区缩写按本地时区解析兜底；实现明确不用 LastTriggerUSecMonotonic/list-timers --json/Node CST）；systemctl show 一律按 Key=Value 解析（不依赖多 -p 的行序），读 LoadState/ActiveState/Result/ExecMainStatus。阈值：10 分钟 unit=20min、doctor=27h、tag-dispatch 最近 run=40min、周期 5min（本机检测上界约 26–30min）。autopilot 是唯一 longRun unit：service ActiveState 为 active/activating 或 ActiveEnterTimestamp 在阈值内 ⇒ 视为新鲜。开机/恢复宽限只对‘从未触发’生效且不掩盖 disabled/masked/failed。异常时维护唯一一条 [automation-health] issue：flock -n -E 75 单写者、gh issue list --state all 按标题前缀+正文 marker 查找（label 不是去重键）、正文首行 @owner+assignee、写后 issue view 复核（读不回/不一致 ⇒ exit 1 且不重复建单）、静默 edit、发现/恢复各一条 comment、全部 unit+run 新鲜才关闭、手工关闭后仍异常 ⇒ reopen 并注明；~/.dsh/PAUSE ⇒ 零 GitHub 写。退出码 0 静默 / 3 已报警 / 1 自身故障（不推进 ~/.dsh/state/automation-health.json 的 lastSuccessAt）/ 2 用法；unit 模板在脚本头注释并带 SuccessExitStatus=3，--print-unit 打印、--install-unit 只写文件并打印 systemctl 命令、绝不执行。doctor 侧：默认模式新增 timers 探测行（required=false，不进退出码；无 user bus 时 skip 且不写 timers-*），最终正文与 last-ok 同一次写入 timers-at/timers-bad/timers=<unit>:<ISO>；--heartbeat-check 的判据是 last-ok 陈旧 OR timers-bad 非空 OR timers-at 距今>30h（timers 只相对 timers-at 判，不相对云端 now；timers-* 绝不替代 last-ok）；老正文缺 timers-* ⇒ 兼容期按旧逻辑+显式警告，2027-01-31T00:00:00Z 后 fail-loud。测试：scripts/test-dsh-automation-health.mjs 89/89（PATH stub systemctl/gh、真实形状夹具、含 4 组变异对照）；doctor self-test 82→107 条（含去掉 AND 必须不再报警的变异）；test-automation-gates --only doctor 20/20。日志 dsh-automation-health.log 进 logrotate 第 5 条。
## Alternatives considered

**用 list-timers --json 或 LastTriggerUSecMonotonic**：systemd 255 本机实测前者不存在、后者是 `14h 12min 47s` 时长串且缺失 unit 返回 0/exit 0，会让看门狗要么崩要么恒静默 —— 放弃，只用 realtime LastTriggerUSec。**用 Node 直接 Date.parse('... CST')**：实测偏 14h（CST 被当 UTC-6），会把新鲜 timer 判成陈旧 —— 放弃，改 busctl µs / date -d。**让 timers 快照替代 last-ok**：会重演 2026-10-24‘失败运行伪造心跳新鲜’的事故，且 last-ok 的语义（能力探测）与 timer 存活是两个判据 —— 放弃，只做 OR/AND 并列。**把 autopilot 一并按 20 分钟阈值判**：一轮整链可跑 25 分钟以上，会周期性误报 —— 放弃，只给 longRun unit 开 active/ActiveEnterTimestamp 豁免。**watchdog 把自己也纳入监视列表**：它报警时 exit 3，会被自己判成‘上次运行失败’，形成自指噪音 —— 放弃，自身存活交给 doctor 的 lastSuccessAt（>30min）与云端 AND。**安装脚本直接执行 systemctl enable**：仓库纪律是 systemd unit 属用户资产 —— 放弃，只写文件+打印命令。
## Consequences

代价：本机检测上界约 26–30 分钟，watchdog 自己死亡最坏 ~1–2 天才被云端发现（doctor 日频 + schedule 6.9–10.4h 抖动）；新增一个用户动作（装 dsh-automation-health.timer），未装时 doctor 只标 not-installed 不报警；timers-* 字段有 2027-01-31 兼容截止；测试文件新增，由 Lead 在合并后接入 npm test 链（package.json 不在本 PR 写域）。收益：timer 停摆/disable/mask/删除、service 上次失败、tag-dispatch run 不新鲜四类不再静默；云端 AND 让‘watchdog 自己死了’也有兜底；`--print-unit/--install-unit` 让安装可复制且不越权。相关记录：./2026-10-30-automation-runs-working-tree.md（timer 跑哪棵树）、./2026-11-17-automation-dedicated-checkout.md（~/dsh-automation 常驻 main）、../feature/2026-10-24-doctor-canary-and-reverse-heartbeat.md（last-ok 语义，本变更只扩展不改它）。

