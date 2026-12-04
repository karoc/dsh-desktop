# 桥不可用时的导航兜底原生恢复入口（F1 复核 R1-9）

## 问题

`221793d`（PR #360）把导航兜底改成有界终态：连续 8 次整页重载仍收不到客户端插件的
`/alive` 就停止自动导航，写 `last_error`，并在 chrome 故障条幅暴露
`navFallback.terminal` + 「重试加载」。但条幅、按钮和 `GET /shell/status` 全部走环回桥；
`start_bridge` bind 失败时 `BRIDGE_PORT=0`，chrome 的 `bridge()` 直接返回 null ⇒ 终态对
用户完全不可见，也没有重试入口。独立复核 `docs/audits/2026-12-05-fix-verification.md`
的 R1-9 因此判 FAIL（P2）。

## 决策

原生托盘成为不依赖桥的恢复面：

- `refresh_main_page(app, source)` 是手动整页重载的唯一入口（托盘「刷新页面」、桥
  `POST /refresh`、启动页 IPC `refresh_page`）。它先调 `retry_nav_fallback_impl` 清零
  `attempts/terminal/last_error`，再 `reload()`；否则兜底线程仍停在 `Terminal`，手动刷新
  只刷一次又会静默。
- 托盘新增「重试加载」项，与 chrome 条幅按钮同义：只清零，由兜底线程在下一 tick 重载，
  避免与手动 reload 叠加。
- `refresh_main_page` 递增 `MANUAL_REFRESH_GENERATION`，兜底线程据此把 `last_nav` 对齐到
  手动刷新时刻，避免用户刚刷新、1.5s 后兜底又 navigate 一次（双重整页重载）。
- 终态判定时若 `BRIDGE_PORT == 0`，用 `show_toast` 发一条原生通知
  （`nav_fallback_terminal_notice`，纯函数可测），说明"已停止自动重载"并给出托盘动作；
  桥可用时条幅已披露，不重复弹。
- 测试：`scripts/test-shell-chrome.mjs` 第 12b 节锁死上述接线；Rust 单测
  `bridge_down_terminal_gets_a_native_notice` 锁通知语义；`scripts/test-controls.mjs` 加
  4 条注入对照（刷新不清零、退回直接 reload、删原生重试项、桥不可用不发通知）。

## 放弃的方案

- **终态时导航回 launcher 显示原因/重试**：launcher 是本地页、IPC 可用，但会把用户当前
  dsh 页面整个销毁；终态可能只是插件被隔离而页面仍可用，代价过大。
- **桥失败时自动重启服务**：与 D1「只检测 + 取证，绝不自动重启」冲突，会掩盖复现现场；
  重启进程也不能保证桥绑定成功。
- **只改托盘刷新、不加原生重试项**：刷新能恢复，但语义与条幅按钮不一致，用户无法区分
  "刷新"与"重试导航兜底"；两个入口共用同一清零路径成本很低。
- **在 chrome 里做桥不可用降级轮询**：远程页没有 Tauri IPC，拿不到状态；任何替代通道
  仍要先解决同一个桥绑定失败问题。
- **把 bridge bind 失败当致命错误弹窗**：桥失败不影响页面加载本身，升级为阻塞错误会制造
  更大面积不可用；只补一条终态通知。

## 后果

- 桥不可用时用户至少有两条原生恢复路径和一条解释性系统通知；桥可用时行为不变
  （条幅照旧、不额外弹通知）。
- 原生可见性仍限于系统通知 + 托盘菜单，没有窗口内横幅（托盘无法内嵌 UI）。真机 Windows
  上的通知/托盘点击仍未自动验证——source-contract 测试证明接线，不证明运行时线程与 tray
  事件；该覆盖缺口留给真机验收。
- 8 次上限、退避曲线、`/alive` 就绪信号与 token 脱敏均未改动。