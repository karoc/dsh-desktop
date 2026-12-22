//! 导航兜底的**有界**状态机（纯 std，零依赖）。
//!
//! 为什么单独成模块：这套逻辑只关心"次数 / 时间 / 就绪信号"，与 tauri 无关；
//! 而 `lib.rs` 依赖 tauri（Linux 上要 gtk/webkit 开发包，本机装不了 ⇒ `cargo test`
//! 跑不动）。抽成零依赖文件后 `cargo test --lib`（CI 的 check job）覆盖它，只有
//! rustc 的机器也能 `rustc --test src-tauri/src/nav_recovery.rs` 跑同一批断言 ——
//! 判据不再被"跑不动"掩盖。同 `retention.rs` 的取舍。
//!
//! ## 2026-12-13 死胡同（本模块要修的事故）
//!
//! 症状：dsh 换端口后 webview 停在旧端口的 Chrome 错误页（ERR_CONNECTION_REFUSED），
//! 页面一直不往下走。session.log 的原文（时间戳为 session 内单调秒）：
//!
//! ```text
//! [1797176477] nav-fallback: navigate -> http://127.0.0.1:60916
//! [1797176477] nav-guard: navigate -> http://127.0.0.1:60916 (attempt 0)
//! [1797176477] main page load: http://127.0.0.1:56721   ← 仍是旧 URL
//! ```
//!
//! 根因（wry 0.55.1 源码 + 日志）：`on_page_load` 的 Finished 事件绑定在 WebView2
//! 的 `NavigationCompleted` 上，回调里报的是 `ICoreWebView2::Source()`（**当前文档**）
//! —— 失败导航（连接被拒）同样会触发该事件，但 Source 还是上一次的文档，于是
//! "main page load 一直是旧 URL"。结论：**URL 层不能当就绪证据**，唯一可信的是
//! 桥收到本页 nonce 匹配的 `/alive`（`ALIVE_GATE.is_ready()`）。
//!
//! 旧实现因此有两个洞：
//! 1) 兜底只会在同一个 URL 上反复 navigate（3/6/12/24/30s，8 次后终态），从不换
//!    手段：目标端口没起来时，每次尝试只是把页面重新钉在错误页上；
//! 2) 页面（含终态）停在 Chrome 错误页上：壳自己的状态/重试 UI（启动页 + 顶栏
//!    条幅）根本不在文档里，用户只能看到"连接被拒"。
//!
//! ## 修复：有界的两步恢复
//!
//! * **逃逸**：同一 live URL 连续 `NAV_ESCAPE_AFTER_ATTEMPTS` 次整页导航都没等到
//!   `/alive` ⇒ 先把页面导回启动页（本地文档，任何情况下都能加载；`src/app.js`
//!   见到 `#nav-recovery` 会抑制它自己跳回 live），**下一轮再回 live URL**。
//!   每个 live URL 最多逃逸 `NAV_ESCAPE_MAX` 次，且逃逸**不重置** attempts。
//! * **终态停车**：自动重载达到 `NAV_FALLBACK_MAX_ATTEMPTS` ⇒ 最后一次动作是
//!   导回启动页并停在那里（可见的失败态 + 「重试加载」入口），而不是留在
//!   Chrome 错误页上静默停住。
//!
//! 负向保证（`#[cfg(test)]` 逐条钉住）：
//! * 同一 live URL 的 live 导航次数上界 = `NAV_FALLBACK_MAX_ATTEMPTS`；逃逸另计
//!   且自身有上界；到上界恰好一次 `GiveUp`，之后每个 tick 都是 `Terminal`；
//! * 逃逸只在"启动页 URL 已知可用"时发生（没有可去的本地文档 ⇒ 不逃逸）；
//! * 逃逸后必须先有一次 live 导航才可能再次逃逸（杜绝 launcher↔错误页空转）；
//! * 任何恢复路径（`/alive`、新 live URL、手动重试）都清零逃逸预算 —— 正常冷
//!   启动与"服务晚起来"不受影响。

/// 导航兜底的节流曲线（秒）：前 3 次保持 3s（覆盖"冷启动 navigate 丢失"这一
/// 主场景），之后 6/12/24s，封顶 30s。任何"页面起不来"的原因都不该变成 3s
/// 无限重载——2026-09-20 cookie-431 事故实测 535 次 nav-fallback，页面永远停在
/// 错误页并持续刷网络/CPU（详见 docs/2026-09-20-webview2-cookie-431-fix-plan.md）。
pub(crate) fn nav_fallback_interval_secs(attempts: u32) -> u64 {
    match attempts {
        0..=2 => 3,
        3 => 6,
        4 => 12,
        5 => 24,
        _ => 30,
    }
}

/// 自动整页重载的**硬上限**（F1）。达到该次数仍没有 /alive ⇒ 进入终态：停止
/// 自动导航（不再每 30s 清空用户页面状态），写可见横幅并等待手动重试。
/// 正常冷启动/服务重启不受影响：新 live URL、/alive、手动重试都会清零计数。
pub(crate) const NAV_FALLBACK_MAX_ATTEMPTS: u32 = 8;

/// 连续多少次同目标整页导航都没等到 /alive ⇒ 换手段（先回启动页）。取 3 与
/// 退避曲线的前三档（3s/3s/3s）对齐：快速回路已经试过三次，再撞同一面墙没有
/// 新信息，此时值得换一个"必然能提交"的本地文档把 WebView 从错误页里拉出来。
pub(crate) const NAV_ESCAPE_AFTER_ATTEMPTS: u32 = 3;

/// 每个 live URL 最多逃逸几次启动页。2 次覆盖"新 URL 起来了但页面还停在错误页"
/// 与"连错误页都卡住"两种状态；再多就退化成 launcher ↔ 错误页 ping-pong。
pub(crate) const NAV_ESCAPE_MAX: u32 = 2;

/// nav-guard（on_page_load 守卫）对**同一目标**的自动重试上界。达到后不再导航：
/// 交给兜底的终态停车与手动重试。没有它，同一个死目标会被 30s 节奏无限重试
/// （2026-12-13 事故日志里 272 次 nav-guard 全是同一类失败）。
pub(crate) const NAV_GUARD_MAX_ATTEMPTS: u32 = 8;

/// 终态横幅文案（纯函数，便于断言用户看到的是可执行动作而非技术术语）。
pub(crate) fn nav_fallback_terminal_message(attempts: u32) -> String {
    format!(
        "页面已停止自动重载：连续 {attempts} 次重载后仍未收到页面就绪信号（客户端插件可能被隔离，或环回桥不可用）。点条幅的「重试加载」重新尝试；桥不可用时用托盘菜单的「重试加载」/「刷新页面」。"
    )
}

/// 桥不可用时终态的**原生**可见通知（F1 复核 R1-9）。
///
/// 终态横幅与「重试加载」按钮都由 `GET /shell/status` 驱动；桥 bind 失败时
/// chrome 连状态都拿不到，用户只会看到"页面不再刷新"。桥可用时横幅已披露，
/// 不再重复弹通知；桥不可用时用系统通知给出原因与原生恢复入口。
pub(crate) fn nav_fallback_terminal_notice(bridge_available: bool, attempts: u32) -> Option<String> {
    if bridge_available {
        return None;
    }
    Some(format!(
        "连续 {attempts} 次重载后仍未收到页面就绪信号，已停止自动重载。点托盘菜单的「重试加载」（或「刷新页面」）重新尝试；服务本身不可用请点「重启」。"
    ))
}

/// 一次恢复决策（纯函数，无副作用）：调用方据此执行导航。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NavRecoveryPlan {
    /// 不额外动作。
    None,
    /// 先把页面导回启动页，下一轮再回 live URL。
    EscapeToLauncher,
    /// 终态：最后一次动作是导回启动页并停在那里。
    ParkOnLauncher,
}

/// 恢复决策的**唯一判定点**（纯函数，可单测）。
///
/// 优先级：终态停车 > 逃逸预算 > **目标不可用** > 逃逸阈值 > 不动作。
/// `terminal` 一票否决逃逸：到达重载上限的那一次不再"换手段重试"，否则上限
/// 会被逃逸绕过。`launcher_available=false`（启动页 URL 还没捕获 / 不是本地
/// 壳页）时一律不动作：没有可去的已知良好文档，逃逸只会变成一个 no-op 循环。
///
/// `target_ready=false`（HTTP 探测不到应答）时**只允许一次逃逸**，然后必须
/// 等目标可用再导航 —— 2026-12-14 的"停在启动页"死胡同就是反例：目标进程还
/// 没起来/不应答时每次 navigate 都只是发起一个永远 pending 的请求，下一轮
/// navigate 又把它取消，页面永远停在原文档上。
pub(crate) fn plan_recovery(
    attempts: u32,
    escapes: u32,
    attempts_at_last_escape: u32,
    launcher_available: bool,
    terminal: bool,
    target_ready: bool,
) -> NavRecoveryPlan {
    if !launcher_available {
        return NavRecoveryPlan::None;
    }
    if terminal {
        return NavRecoveryPlan::ParkOnLauncher;
    }
    if escapes >= NAV_ESCAPE_MAX {
        return NavRecoveryPlan::None;
    }
    if !target_ready {
        // 目标明确不可用：先把页面（可能是 Chrome 错误页）拉回启动页一次，
        // 让用户看到壳的状态/重试入口；之后不要再发起注定 pending 的导航。
        return if escapes == 0 {
            NavRecoveryPlan::EscapeToLauncher
        } else {
            NavRecoveryPlan::None
        };
    }
    if attempts < NAV_ESCAPE_AFTER_ATTEMPTS || attempts <= attempts_at_last_escape {
        return NavRecoveryPlan::None;
    }
    NavRecoveryPlan::EscapeToLauncher
}

/// nav-guard 是否已耗尽对同一目标的自动重试（纯函数）。
pub(crate) fn nav_guard_exhausted(attempts: u32) -> bool {
    attempts >= NAV_GUARD_MAX_ATTEMPTS
}

/// 导航兜底一次轮询 tick 的决策（纯函数，可单测）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum NavFallbackStep {
    /// 页面已回 /alive：状态清零，本 tick 不动作。
    Ready,
    /// 没有 live URL / 退避窗口未到：等待。
    Wait,
    /// 导航到 live（调用方执行 navigate 并记录时刻）。
    Navigate,
    /// 先把页面导回启动页（调用方执行 navigate 并记录时刻）；下一轮回 live。
    EscapeToLauncher,
    /// live URL 的 HTTP 探测没有应答：**这次不要导航**（调用方只把退避基准
    /// 前移、可选地记一行日志），否则会制造一个永远 pending 的导航。
    TargetDown,
    /// 刚刚进入终态：调用方写一次性横幅/日志/事件，并（`park_on_launcher`）
    /// 把页面停回启动页。
    GiveUp { park_on_launcher: bool },
    /// 已在终态：除非 /alive、新 URL 或手动重试，不再自动导航。
    Terminal,
}

/// 目标可用性探测结果（由 `web_dump::probe_liveness` 映射）。
/// 关键区分：`Slow`（TCP 可达但 HTTP 超时）不是 down —— 据此逃逸或永久停导航
/// 正是 2026-12-15 线上失败（dsh 忙但健康，401 首字节 1.19s > 800ms 探测预算）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TargetState {
    /// 收到任意 HTTP 状态码应答（含 401/403/4xx/5xx）：正常走重载/逃逸状态机。
    Responding,
    /// TCP 连通/连接超时但超时内无 HTTP 应答：目标存在但忙，不是 down。
    Slow,
    /// URL 解析/DNS 失败或 TCP 连接被拒：端口确实无人监听，保留有界探测门。
    Unreachable,
}

/// 导航兜底的进程级状态机（`lib.rs` 的 `NAV_FALLBACK` 持有）。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct NavFallbackState {
    /// 已执行的自动整页重载次数（只有真正 navigate 才计数；逃逸不占额度）。
    pub(crate) attempts: u32,
    /// 是否已进入终态（停止自动重载，等待手动重试 / 新 URL / 就绪信号）。
    pub(crate) terminal: bool,
    /// 本轮观测到的 live URL；变化 = 新一轮（新端口），清零计数、终态与逃逸预算。
    pub(crate) live: Option<String>,
    /// 本轮已逃逸启动页的次数。
    escapes: u32,
    /// 最近一次逃逸时的 attempts 快照：保证"逃逸 → live → 才可能再逃逸"的顺序。
    attempts_at_last_escape: u32,
}

impl NavFallbackState {
    /// `const` 构造：`lib.rs` 的 `static NAV_FALLBACK` 初始化必须是常量表达式，
    /// 不能走 `Default::default()`。
    pub(crate) const fn new() -> Self {
        Self {
            attempts: 0,
            terminal: false,
            live: None,
            escapes: 0,
            attempts_at_last_escape: 0,
        }
    }

    /// 观测当前 live URL；地址变化（server-url 带来新端口）⇒ 新一轮，清零。
    /// 返回是否发生变化（调用方据此清掉上一轮的终态横幅）。
    pub(crate) fn observe_live(&mut self, live: &str) -> bool {
        if self.live.as_deref() == Some(live) {
            return false;
        }
        self.live = Some(live.to_string());
        self.reset();
        true
    }

    /// 手动重试（chrome 条幅 / 桥 / IPC）⇒ 清零终态、计数与逃逸预算，下一次
    /// tick 立即重载。
    pub(crate) fn retry(&mut self) {
        self.reset();
    }

    fn reset(&mut self) {
        self.attempts = 0;
        self.terminal = false;
        self.escapes = 0;
        self.attempts_at_last_escape = 0;
    }

    /// 一次轮询 tick。since_last_secs = 距上次实际导航的秒数；
    /// `launcher_available` = 启动页 URL 是否已知可用（决定能否逃逸/停车）；
    /// `target_ready` = live URL 的 HTTP 探测是否有应答（401 也算有应答）。
    ///
    /// 顺序很重要：就绪信号 > 终态 > 退避 > 上限 > 恢复决策 > 目标可用性 > 导航。
    /// 上限判断放在恢复决策与导航之前 —— 达到上限的那一次**不再**执行任何重试
    /// （否则等于多发一次），并只宣布一次终态。`target_ready=false` 不消耗
    /// attempts：目标没起来不算"页面加载失败"，否则上限会被一段长故障吃掉。
    #[allow(dead_code)] // legacy bool API kept for existing tests; production uses tick_with_target
    pub(crate) fn tick(
        &mut self,
        client_ready: bool,
        since_last_secs: u64,
        launcher_available: bool,
        target_ready: bool,
    ) -> NavFallbackStep {
        // 旧布尔接口保留给纯状态机测试：true = 收到 HTTP 应答，false = 连接被拒。
        let target = if target_ready {
            TargetState::Responding
        } else {
            TargetState::Unreachable
        };
        self.tick_with_target(client_ready, since_last_secs, launcher_available, target)
    }

    /// 三态探测版本（`lib.rs` 的导航兜底使用）。`Slow` 不逃逸：逃逸会取消
    /// in-flight 的文档加载；首轮（attempts == 0）fail-open 先导航一次（覆盖冷
    /// 启动首次 navigate 丢失），已有导航在途时返回 `TargetDown` 保持等待，让
    /// pending 导航有机会完成。`Unreachable` 沿用 `plan_recovery` 的有界门。
    pub(crate) fn tick_with_target(
        &mut self,
        client_ready: bool,
        since_last_secs: u64,
        launcher_available: bool,
        target: TargetState,
    ) -> NavFallbackStep {
        if client_ready {
            self.reset();
            return NavFallbackStep::Ready;
        }
        if self.terminal {
            return NavFallbackStep::Terminal;
        }
        if since_last_secs < nav_fallback_interval_secs(self.attempts) {
            return NavFallbackStep::Wait;
        }
        if self.attempts >= NAV_FALLBACK_MAX_ATTEMPTS {
            self.terminal = true;
            let park = plan_recovery(
                self.attempts,
                self.escapes,
                self.attempts_at_last_escape,
                launcher_available,
                true,
                target != TargetState::Unreachable,
            ) == NavRecoveryPlan::ParkOnLauncher;
            return NavFallbackStep::GiveUp { park_on_launcher: park };
        }
        if target == TargetState::Slow {
            // 目标存在但忙：不逃逸；首轮 fail-open 先发起一次导航，之后等待。
            if self.attempts == 0 {
                self.attempts = self.attempts.saturating_add(1);
                return NavFallbackStep::Navigate;
            }
            return NavFallbackStep::TargetDown;
        }
        let target_ready = target == TargetState::Responding;
        match plan_recovery(
            self.attempts,
            self.escapes,
            self.attempts_at_last_escape,
            launcher_available,
            false,
            target_ready,
        ) {
            NavRecoveryPlan::EscapeToLauncher => {
                self.escapes = self.escapes.saturating_add(1);
                self.attempts_at_last_escape = self.attempts;
                return NavFallbackStep::EscapeToLauncher;
            }
            NavRecoveryPlan::ParkOnLauncher => {
                // 非终态不会得到 Park（plan_recovery 只在 terminal=true 时给）。
                return NavFallbackStep::Terminal;
            }
            NavRecoveryPlan::None => {}
        }
        if !target_ready {
            return NavFallbackStep::TargetDown;
        }
        self.attempts = self.attempts.saturating_add(1);
        NavFallbackStep::Navigate
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIVE: &str = "http://127.0.0.1:3080/?token=SECRET-TOKEN-A";
    const NEW_LIVE: &str = "http://127.0.0.1:3090/?token=SECRET-TOKEN-B";

    fn fresh() -> NavFallbackState {
        let mut state = NavFallbackState::new();
        assert!(state.observe_live(LIVE), "首次观测 = 变化");
        state
    }

    /// 跑到终态并返回那一步（100 个 tick 上限：断言不会挂死）。
    fn drive_to_terminal(state: &mut NavFallbackState) -> NavFallbackStep {
        for _ in 0..100 {
            if let NavFallbackStep::GiveUp { park_on_launcher } = state.tick(false, 30, true, true) {
                return NavFallbackStep::GiveUp { park_on_launcher };
            }
        }
        panic!("100 个 tick 内必须进入终态（上限 {NAV_FALLBACK_MAX_ATTEMPTS}）");
    }

    #[test]
    fn backoff_keeps_fast_retries_first_then_caps() {
        // 前 3 次仍是 3s（黑屏修复依赖的快速回路）
        assert_eq!(nav_fallback_interval_secs(0), 3);
        assert_eq!(nav_fallback_interval_secs(2), 3);
        // 之后指数退避并封顶 30s
        assert_eq!(nav_fallback_interval_secs(3), 6);
        assert_eq!(nav_fallback_interval_secs(4), 12);
        assert_eq!(nav_fallback_interval_secs(5), 24);
        assert_eq!(nav_fallback_interval_secs(6), 30);
        assert_eq!(nav_fallback_interval_secs(NAV_FALLBACK_MAX_ATTEMPTS), 30);
        assert_eq!(nav_fallback_interval_secs(u32::MAX), 30, "no overflow at the cap");
    }

    /// 本修复的核心正向对照：同一 live URL 连续失败 3 次后，第 4 个决策必须是
    /// 逃逸到启动页，而不是第 4 次继续撞同一个错误页。
    #[test]
    fn escape_to_launcher_happens_after_three_failed_same_target_attempts() {
        let mut state = fresh();
        for expected in 1..=NAV_ESCAPE_AFTER_ATTEMPTS {
            assert_eq!(state.tick(false, 30, true, true), NavFallbackStep::Navigate);
            assert_eq!(state.attempts, expected, "逃逸前的第 {expected} 次 live 导航");
        }
        assert_eq!(
            state.tick(false, 30, true, true),
            NavFallbackStep::EscapeToLauncher,
            "连续 {NAV_ESCAPE_AFTER_ATTEMPTS} 次同目标失败后必须换手段"
        );
        assert_eq!(
            state.attempts, NAV_ESCAPE_AFTER_ATTEMPTS,
            "逃逸不占 live 导航额度，也不重置计数（否则上限会被绕过）"
        );
        assert_eq!(state.escapes, 1);
        // 「先启动页、再 live」：逃逸后的下一个决策必须是回 live，不能原地再逃逸。
        assert_eq!(
            state.tick(false, 30, true, true),
            NavFallbackStep::Navigate,
            "逃逸后必须先回 live（启动页只是重置点，不是终点）"
        );
        assert_eq!(state.attempts, NAV_ESCAPE_AFTER_ATTEMPTS + 1);
    }

    /// 负向对照：阈值之前**不得**逃逸（否则正常慢启动会被无谓地打断）。
    #[test]
    fn no_escape_before_the_threshold() {
        let mut state = fresh();
        for _ in 0..NAV_ESCAPE_AFTER_ATTEMPTS {
            assert_eq!(state.tick(false, 30, true, true), NavFallbackStep::Navigate);
            assert_eq!(state.escapes, 0, "尝试次数未到阈值前不得逃逸");
        }
    }

    /// 负向对照：启动页 URL 不可用（未捕获 / 不是本地壳页）时**不得**逃逸 ——
    /// 没有可去的已知良好文档，逃逸只会变成一个 no-op 的死循环。
    #[test]
    fn no_escape_without_a_known_launcher_page() {
        let mut state = fresh();
        let mut navigations = 0u32;
        let mut give_up = None;
        for _ in 0..100 {
            match state.tick(false, 30, false, true) {
                NavFallbackStep::Navigate => navigations += 1,
                NavFallbackStep::EscapeToLauncher => panic!("没有启动页时不得逃逸"),
                NavFallbackStep::GiveUp { park_on_launcher } => {
                    give_up = Some(park_on_launcher);
                    break;
                }
                _ => {}
            }
        }
        assert_eq!(navigations, NAV_FALLBACK_MAX_ATTEMPTS, "无启动页时仍受重载上限约束");
        assert_eq!(give_up, Some(false), "没有启动页可停 ⇒ 终态不承诺停车");
        assert_eq!(state.escapes, 0);
    }

    /// 负向对照：逃逸预算用尽后**不得**再逃逸（否则 launcher ↔ 错误页 ping-pong）。
    #[test]
    fn escape_budget_is_capped() {
        let mut state = fresh();
        let mut escapes = 0u32;
        for _ in 0..100 {
            match state.tick(false, 30, true, true) {
                NavFallbackStep::EscapeToLauncher => {
                    escapes += 1;
                    assert!(escapes <= NAV_ESCAPE_MAX, "逃逸次数必须封顶");
                }
                NavFallbackStep::GiveUp { .. } => break,
                _ => {}
            }
        }
        assert_eq!(escapes, NAV_ESCAPE_MAX, "预算内应恰好用完 {NAV_ESCAPE_MAX} 次");
        assert_eq!(state.escapes, NAV_ESCAPE_MAX);
    }

    /// F1 的核心负向对照：没有 /alive 时自动重载必须在硬上限处停下，而不是无限
    /// 每 30s 重载。循环固定跑 100 tick（不是 while true）：若上限判断被删掉，
    /// navigations 会等于 100、give_ups 为 0，本测试变红而不会挂死。
    #[test]
    fn automatic_reloads_stop_at_the_cap_and_enter_terminal_state() {
        let mut state = fresh();
        let (mut navigations, mut give_ups, mut terminal_ticks) = (0u32, 0u32, 0u32);
        for _ in 0..100 {
            match state.tick(false, 30, true, true) {
                NavFallbackStep::Navigate => navigations += 1,
                NavFallbackStep::EscapeToLauncher => {}
                NavFallbackStep::GiveUp { park_on_launcher } => {
                    assert!(park_on_launcher, "启动页可用时终态必须停在启动页");
                    give_ups += 1;
                }
                NavFallbackStep::Terminal => terminal_ticks += 1,
                // target_ready=true ⇒ TargetDown 不可达；显式列出以保持穷尽匹配。
                NavFallbackStep::TargetDown | NavFallbackStep::Ready | NavFallbackStep::Wait => {}
            }
        }
        assert_eq!(navigations, NAV_FALLBACK_MAX_ATTEMPTS, "live 自动重载恰好到上限，逃逸不得占用额度");
        assert_eq!(give_ups, 1, "终态只宣布一次（横幅/日志/事件各一次）");
        assert_eq!(
            terminal_ticks,
            100 - NAV_FALLBACK_MAX_ATTEMPTS - NAV_ESCAPE_MAX - 1,
            "终态后每个 tick 都是 no-op"
        );
        assert!(state.terminal, "终态必须被记住");
        assert_eq!(state.attempts, NAV_FALLBACK_MAX_ATTEMPTS);
    }

    #[test]
    fn terminal_state_never_navigates_again_until_manual_retry() {
        let mut state = fresh();
        assert_eq!(drive_to_terminal(&mut state), NavFallbackStep::GiveUp { park_on_launcher: true });
        for _ in 0..10 {
            assert_eq!(state.tick(false, 300, true, true), NavFallbackStep::Terminal, "终态后不得再自动整页重载");
        }
        state.retry();
        assert_eq!(state.tick(false, 300, true, true), NavFallbackStep::Navigate, "手动重试后下一次 tick 必须允许重载");
    }

    /// 四种恢复路径都必须清零终态/计数/逃逸预算（否则用户会被永久困在终态，
    /// 或新的一轮里逃逸预算已经被上一轮吃掉）。
    #[test]
    fn recovery_paths_reset_terminal_attempts_and_escape_budget() {
        for recovery in ["retry", "new-live", "client-ready"] {
            let mut state = fresh();
            assert_eq!(drive_to_terminal(&mut state), NavFallbackStep::GiveUp { park_on_launcher: true });
            assert_eq!(state.escapes, NAV_ESCAPE_MAX, "终态前预算已用完");
            match recovery {
                "retry" => state.retry(),
                "new-live" => assert!(state.observe_live(NEW_LIVE), "新 URL 必须被识别为变化"),
                "client-ready" => assert_eq!(state.tick(true, 0, true, true), NavFallbackStep::Ready),
                _ => unreachable!(),
            }
            assert!(!state.terminal, "{recovery}: 终态必须被清零");
            assert_eq!(state.attempts, 0, "{recovery}: 计数必须清零");
            assert_eq!(state.escapes, 0, "{recovery}: 逃逸预算必须清零");
            // 新一轮能重新走完整的"逃逸 → 回 live"序列
            for _ in 0..NAV_ESCAPE_AFTER_ATTEMPTS {
                assert_eq!(state.tick(false, 300, true, true), NavFallbackStep::Navigate, "{recovery}");
            }
            assert_eq!(
                state.tick(false, 300, true, true),
                NavFallbackStep::EscapeToLauncher,
                "{recovery}: 新一轮的逃逸预算必须可用"
            );
        }
    }

    /// 重启风暴里的语义：每个新 live URL 是新一轮（预算/终态清零），但同一 URL
    /// 永远受同一组上限约束。
    #[test]
    fn new_live_url_starts_a_fresh_bounded_round() {
        let mut state = fresh();
        for _ in 0..100 {
            if let NavFallbackStep::GiveUp { .. } = state.tick(false, 30, true, true) {
                break;
            }
        }
        assert!(state.terminal);
        assert!(state.observe_live(NEW_LIVE));
        assert!(!state.terminal);
        assert_eq!(state.escapes, 0);
        let mut navigations = 0u32;
        let mut escapes = 0u32;
        for _ in 0..100 {
            match state.tick(false, 30, true, true) {
                NavFallbackStep::Navigate => navigations += 1,
                NavFallbackStep::EscapeToLauncher => escapes += 1,
                NavFallbackStep::GiveUp { .. } => break,
                _ => {}
            }
        }
        assert_eq!(navigations, NAV_FALLBACK_MAX_ATTEMPTS, "新 URL 也是同一组上限");
        assert_eq!(escapes, NAV_ESCAPE_MAX);
    }

    #[test]
    fn backoff_window_is_still_respected() {
        let mut state = fresh();
        assert_eq!(state.tick(false, 2, true, true), NavFallbackStep::Wait, "3s 窗口内不得重载");
        assert_eq!(state.tick(false, 3, true, true), NavFallbackStep::Navigate);
        assert_eq!(state.tick(false, 2, true, true), NavFallbackStep::Wait, "第 2 次仍是 3s 档");
        assert_eq!(state.tick(false, 3, true, true), NavFallbackStep::Navigate, "3s 后允许第 2 次重载");
    }

    /// 纯决策函数本身的边界：终态优先于逃逸；阈值/预算/可用性各自是否决项。
    #[test]
    fn plan_recovery_boundaries_and_priority() {
        // 终态一票否决：即使 attempts 很大、预算未用尽，也只停车不逃逸。
        assert_eq!(plan_recovery(8, 0, 0, true, true, true), NavRecoveryPlan::ParkOnLauncher);
        assert_eq!(plan_recovery(8, 0, 0, false, true, true), NavRecoveryPlan::None);
        // 目标不可用：只允许一次逃逸（让人先看到启动页），之后必须等目标可用。
        assert_eq!(plan_recovery(0, 0, 0, true, false, false), NavRecoveryPlan::EscapeToLauncher);
        assert_eq!(plan_recovery(7, 1, 3, true, false, false), NavRecoveryPlan::None);
        assert_eq!(plan_recovery(0, 0, 0, false, false, false), NavRecoveryPlan::None);
        // 阈值前 / 预算尽 / 刚逃逸过：都不逃逸
        assert_eq!(plan_recovery(2, 0, 0, true, false, true), NavRecoveryPlan::None);
        assert_eq!(plan_recovery(8, NAV_ESCAPE_MAX, 4, true, false, true), NavRecoveryPlan::None);
        assert_eq!(plan_recovery(4, 1, 4, true, false, true), NavRecoveryPlan::None);
        // 正常逃逸点
        assert_eq!(plan_recovery(3, 0, 0, true, false, true), NavRecoveryPlan::EscapeToLauncher);
        assert_eq!(plan_recovery(4, 1, 3, true, false, true), NavRecoveryPlan::EscapeToLauncher);
    }

    /// 2026-12-14 的线上复现（dsh 健康、页面停在启动页）的回归测试：目标 HTTP
    /// 探测可疑时**不得**发起导航 —— 否则每次 navigate 都创建一个永远 pending 的
    /// 请求，下一轮又取消它，页面永远停在原文档上。
    /// 负向对照：若 TargetDown 分支被删掉（无条件 Navigate），这里会看到
    /// `Navigate` 且 attempts 增长 ⇒ 变红。
    #[test]
    fn target_down_never_starts_a_pending_navigation() {
        let mut state = fresh();
        // 目标不可用时先逃逸一次（离开可能的 Chrome 错误页）。
        assert_eq!(
            state.tick(false, 30, true, false),
            NavFallbackStep::EscapeToLauncher,
            "目标不可用时先把页面拉回启动页"
        );
        assert_eq!(state.escapes, 1);
        for _ in 0..10 {
            assert_eq!(
                state.tick(false, 30, true, false),
                NavFallbackStep::TargetDown,
                "目标不可用时不得再发起导航（pending 导航正是死胡同机制）"
            );
        }
        assert_eq!(state.attempts, 0, "目标不可用不算页面加载失败，不得消耗重载额度");
        assert_eq!(state.escapes, 1, "目标不可用期间只逃逸一次，不得反复跳启动页");
        assert!(!state.terminal, "目标不可用时不得进入终态（服务还没起来）");
        // 目标恢复了 ⇒ 立即恢复导航；此前的"等待"不占额度。
        assert_eq!(state.tick(false, 30, true, true), NavFallbackStep::Navigate);
        assert_eq!(state.attempts, 1);
    }

    /// 负向对照：没有启动页时，目标不可用也不得逃逸（没有已知良好的本地文档）。
    #[test]
    fn target_down_without_launcher_waits_instead_of_escaping() {
        let mut state = fresh();
        for _ in 0..5 {
            assert_eq!(state.tick(false, 30, false, false), NavFallbackStep::TargetDown);
        }
        assert_eq!(state.escapes, 0);
        assert_eq!(state.attempts, 0);
    }

    /// 2026-12-15 回归（忙但健康的 dsh）：HTTP 探测超时（TCP 通）必须归类为
    /// Slow —— 首轮 fail-open 导航一次，之后保持等待且**不得**逃逸；探测恢复
    /// 应答后回到正常有界状态机。
    #[test]
    fn slow_target_fails_open_once_then_holds_without_escaping() {
        let mut state = fresh();
        assert_eq!(
            state.tick_with_target(false, 30, true, TargetState::Slow),
            NavFallbackStep::Navigate,
            "没有在途导航时 fail-open，先发起首轮导航"
        );
        for _ in 0..10 {
            assert_eq!(
                state.tick_with_target(false, 30, true, TargetState::Slow),
                NavFallbackStep::TargetDown,
                "已有导航在途时保持等待，不再取消 pending 导航"
            );
        }
        assert_eq!(state.attempts, 1, "Slow 等待不消耗重载额度");
        assert_eq!(state.escapes, 0, "Slow 不是 down，不得逃逸到启动页");
        assert!(!state.terminal, "Slow 不是失败，不得进入终态");
        assert_eq!(
            state.tick_with_target(false, 30, true, TargetState::Responding),
            NavFallbackStep::Navigate,
            "探测恢复应答后恢复正常重试"
        );
        assert_eq!(state.attempts, 2);
    }

    /// Slow 在已有 attempts（比如服务刚变忙）时也不能触发逃逸。
    #[test]
    fn slow_target_never_triggers_escape_after_navigations() {
        let mut state = fresh();
        for _ in 0..NAV_ESCAPE_AFTER_ATTEMPTS {
            assert_eq!(state.tick_with_target(false, 30, true, TargetState::Responding), NavFallbackStep::Navigate);
        }
        assert_eq!(state.tick_with_target(false, 30, true, TargetState::Slow), NavFallbackStep::TargetDown);
        assert_eq!(state.escapes, 0, "Slow 不得把页面导回启动页（会取消 pending 加载）");
    }

    /// nav-guard 的同目标重试上界（避免 30s 一次无限重试）。
    #[test]
    fn nav_guard_gives_up_after_the_cap() {
        assert!(!nav_guard_exhausted(0));
        assert!(!nav_guard_exhausted(NAV_GUARD_MAX_ATTEMPTS - 1));
        assert!(nav_guard_exhausted(NAV_GUARD_MAX_ATTEMPTS));
        assert!(nav_guard_exhausted(u32::MAX), "大 attempts 不得溢出成 false");
    }

    #[test]
    fn terminal_message_is_actionable_and_does_not_leak_url() {
        let msg = nav_fallback_terminal_message(NAV_FALLBACK_MAX_ATTEMPTS);
        assert!(msg.contains("停止自动重载"), "文案必须说明已停止自动重载：{msg}");
        assert!(msg.contains("重试加载"), "文案必须给出可执行动作：{msg}");
        assert!(msg.contains("托盘"), "文案必须给出桥不可用时的原生恢复入口：{msg}");
        assert!(!msg.contains("http://") && !msg.contains("token"), "文案不得携带 URL/token：{msg}");
    }

    /// R1-9（桥不可用恢复）：终态条幅/「重试加载」都经环回桥，BRIDGE_PORT=0 时
    /// chrome 连 navFallback 都拿不到 ⇒ 必须有一条不依赖桥的原生可见通知。
    /// 桥可用时条幅已经披露，不重复弹通知。
    #[test]
    fn bridge_down_terminal_gets_a_native_notice() {
        assert!(
            nav_fallback_terminal_notice(true, NAV_FALLBACK_MAX_ATTEMPTS).is_none(),
            "桥可用时由 chrome 条幅披露，不重复弹通知"
        );
        let notice = nav_fallback_terminal_notice(false, NAV_FALLBACK_MAX_ATTEMPTS)
            .expect("桥不可用时必须给出原生可见通知");
        assert!(notice.contains("停止自动重载"), "通知必须说明已停止：{notice}");
        assert!(
            notice.contains("托盘") && notice.contains("重试加载") && notice.contains("刷新页面"),
            "通知必须给出无桥也能执行的动作：{notice}"
        );
        assert!(
            !notice.contains("http://") && !notice.contains("token"),
            "通知不得携带 URL/token：{notice}"
        );
    }
}
