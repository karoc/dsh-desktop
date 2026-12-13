//! 跨 URL 的挂起 dump 预算（card-6cffbf64，2026-12-14）。
//!
//! 为什么单独成模块（两道旧防线都不按**进程**记账）：
//! 1. `web_dump::decide_hang_action` 的 `already_dumped` 是**按 dsh web URL** 去重的 ——
//!    manager 每次重启 dsh 都换一个新端口，也就是新 URL ⇒ 预算随 URL 一起重置，
//!    重启风暴里每一轮都能再抓一份。
//! 2. `retention::HANG_DUMP_POLICY`（最新 2 份 + 14 天 + 总量 ≤1GiB）是**抓完之后**
//!    才执行的清理：它挡不住「连续抓」这个过程本身，只限制留存。
//!
//! 现场（2026-12-13 23:37）：单份 dump 1,063,732,171 字节（≈1GiB），风暴里每轮一份。
//! v0.34.5 把 manager 的连续重启收敛到 2 次之后，壳侧仍会为每个新 URL 各抓一份 ——
//! 本模块补的就是这份跨 URL 的进程级预算。
//!
//! 纯策略：无 IO、无 tauri、只用 std。`rustc --test src-tauri/src/dump_budget.rs` 可
//! 直接跑（与 retention.rs 同一套理由：本机与 CI 的 Linux 都可能没有 tauri 需要的
//! gtk/webkit 开发包，把策略抽成零依赖文件后判据才跑得动）。
//!
//! 安全边界（「真挂起至少有一份现场」）：全新进程（`dumps = 0`、`last_dump_at = None`）
//! 的第一个决定**永远是 `Allow`** —— 预算只负责把**风暴**挡在第二份之后，绝不能把
//! 取证整个关掉。默认策略的两个数字由单测钉住；改数字 = 同时改 README「dump / 备份」
//! 一节与调用点日志。
//!
//! 记账口径：记录的是**尝试**份数，包含失败的 dump（`MiniDumpWriteDump` 失败前可能
//! 已经 `CREATE_ALWAYS` 截断并写了一半，仍占磁盘与 IO），也包含「解析不到 pid」。
//! 这样策略保持纯函数（不需要结果回传），两个调用点只有一个判定点。

use std::time::Duration;

/// 两次 dump 的最小间隔（秒）：10 分钟。
///
/// 选值理由：manager 的重启风暴一轮约 105s（2026-12-13 实测），10 分钟意味着
/// 风暴期间最多落下**一份**现场；而一次「真挂起 + 用户手动重启后再真挂起」只要
/// 隔了 10 分钟以上仍然抓得到。比它更短（如 1 分钟）挡不住风暴，比它更长（如 30
/// 分钟）会让第二次真实故障常常拿不到现场。
pub(crate) const DUMP_COOLDOWN_SECS: u64 = 10 * 60;

/// 每个**壳进程**最多抓几份 dump（硬上限，与时间无关）。
///
/// 选值理由：v0.34.5 起 manager 连续 unresponsive 重启上限是 2 次，壳侧上限与它
/// 对齐 —— 一次故障生命周期里最多两份现场（第一份 + 冷却过后的第二份）。再大的
/// 上限在风暴里等于没有上限；更小（1 份）则让「第一份抓失败/进程已死」之后再无
/// 取证机会。壳进程重启（用户退出/系统注销）会重置预算，这是有意的：那是有界的
/// 用户动作，不是自旋循环。
pub(crate) const DUMP_MAX_PER_PROCESS: u32 = 2;

/// 挂起 dump 的预算策略（单一定义点：调用方只引用这一个常量）。
pub(crate) const HANG_DUMP_BUDGET: DumpBudgetPolicy = DumpBudgetPolicy {
    cooldown: Duration::from_secs(DUMP_COOLDOWN_SECS),
    max_dumps: DUMP_MAX_PER_PROCESS,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DumpBudgetPolicy {
    /// 任意两份 dump 之间的最小间隔。
    pub(crate) cooldown: Duration,
    /// 每个壳进程允许的**尝试**份数上限（0 表示连第一份都不抓 —— 只用于负向对照）。
    pub(crate) max_dumps: u32,
}

/// 一次壳进程内的 dump 记账（按 URL 无关：跨地址共享）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct DumpBudget {
    /// 已尝试的份数（含失败尝试，见模块注释）。
    dumps: u32,
    /// 上一次尝试的时刻（调用方提供的**单调**时钟偏移；`None` = 本进程还没抓过）。
    last_dump_at: Option<Duration>,
}

/// 预算判定结果。三种结果的日志措辞不同，所以必须是可区分的枚举而不是 bool。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DumpDecision {
    /// 允许抓。`ordinal` 是这份的序号（从 1 开始），`max` 是上限。
    Allow { ordinal: u32, max: u32 },
    /// 冷却未到：距上次 dump 只有 `elapsed`，还要等 `retry_in`。
    SkipCooldown {
        used: u32,
        max: u32,
        elapsed: Duration,
        retry_in: Duration,
    },
    /// 本进程的硬上限已用尽（无论过了多久都不再抓）。
    SkipExhausted { max: u32 },
}

/// 只判定、不记账（纯函数，无 IO）。顺序即语义：
/// ① 硬上限优先（用尽后「再等一会」没有意义，日志也不该说成冷却）；
/// ② 没过冷却 ⇒ 拒绝；③ 否则允许。
///
/// 时钟倒退（`now < last_dump_at`，例如调用方误用墙上时钟遇到校时）按 `elapsed = 0`
/// 处理 ⇒ **保守地继续冷却**：倒退绝不能变成「白送一次 dump」。
pub(crate) fn decide(
    budget: &DumpBudget,
    now: Duration,
    policy: &DumpBudgetPolicy,
) -> DumpDecision {
    if budget.dumps >= policy.max_dumps {
        return DumpDecision::SkipExhausted {
            max: policy.max_dumps,
        };
    }
    if let Some(last) = budget.last_dump_at {
        let elapsed = now.saturating_sub(last);
        if elapsed < policy.cooldown {
            return DumpDecision::SkipCooldown {
                used: budget.dumps,
                max: policy.max_dumps,
                elapsed,
                retry_in: policy.cooldown.saturating_sub(elapsed),
            };
        }
    }
    DumpDecision::Allow {
        ordinal: budget.dumps.saturating_add(1),
        max: policy.max_dumps,
    }
}

impl DumpBudget {
    /// 判定并（仅当 `Allow` 时）记账。**判定与记账必须原子**：两个线程同时调用
    /// 时，后者必须看得见前者刚花掉的额度，否则上限会被并发撑破。调用方用同一
    /// 把锁包住这一次调用即可。
    pub(crate) fn try_acquire(&mut self, now: Duration, policy: &DumpBudgetPolicy) -> DumpDecision {
        let decision = decide(self, now, policy);
        if matches!(decision, DumpDecision::Allow { .. }) {
            self.dumps = self.dumps.saturating_add(1);
            self.last_dump_at = Some(now);
        }
        decision
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn secs(n: u64) -> Duration {
        Duration::from_secs(n)
    }

    fn policy(cooldown_secs: u64, max_dumps: u32) -> DumpBudgetPolicy {
        DumpBudgetPolicy {
            cooldown: secs(cooldown_secs),
            max_dumps,
        }
    }

    fn acquire(budget: &mut DumpBudget, at: Duration) -> DumpDecision {
        budget.try_acquire(at, &HANG_DUMP_BUDGET)
    }

    #[test]
    fn default_policy_pins_the_chosen_constants() {
        // 数字变了必须先改这条断言（README「dump / 备份」一节也写着同一组数字）。
        assert_eq!(DUMP_COOLDOWN_SECS, 600);
        assert_eq!(DUMP_MAX_PER_PROCESS, 2);
        assert_eq!(HANG_DUMP_BUDGET.cooldown, Duration::from_secs(600));
        assert_eq!(HANG_DUMP_BUDGET.max_dumps, 2);
        // 安全边界的前提：默认策略必须至少允许一份，且冷却必须真的非零。
        assert!(HANG_DUMP_BUDGET.max_dumps >= 1);
        assert!(!HANG_DUMP_BUDGET.cooldown.is_zero());
    }

    #[test]
    fn first_dump_is_always_allowed() {
        // 「真挂起至少有一份现场」：无论何时（刚启动 / 跑了 30 天），全新预算都放行。
        let mut fresh = DumpBudget::default();
        assert_eq!(
            acquire(&mut fresh, Duration::ZERO),
            DumpDecision::Allow { ordinal: 1, max: 2 }
        );
        let mut old = DumpBudget::default();
        assert_eq!(
            acquire(&mut old, secs(30 * 24 * 60 * 60)),
            DumpDecision::Allow { ordinal: 1, max: 2 }
        );
    }

    #[test]
    fn default_policy_allows_one_dump_per_cooldown() {
        let mut budget = DumpBudget::default();
        assert_eq!(
            acquire(&mut budget, secs(0)),
            DumpDecision::Allow { ordinal: 1, max: 2 }
        );
        // 重启风暴的节奏：105s 后就是新一轮 URL，落在 10 分钟冷却里 ⇒ 拒绝。
        assert_eq!(
            acquire(&mut budget, secs(105)),
            DumpDecision::SkipCooldown {
                used: 1,
                max: 2,
                elapsed: secs(105),
                retry_in: secs(495),
            }
        );
        // 599s 仍然不行，恰好 600s 才可以（>= 边界）。
        assert!(matches!(
            acquire(&mut budget, secs(599)),
            DumpDecision::SkipCooldown { .. }
        ));
        assert_eq!(
            acquire(&mut budget, secs(600)),
            DumpDecision::Allow { ordinal: 2, max: 2 }
        );
    }

    #[test]
    fn hard_cap_wins_over_cooldown_and_never_expires() {
        let mut budget = DumpBudget::default();
        assert_eq!(
            acquire(&mut budget, secs(0)),
            DumpDecision::Allow { ordinal: 1, max: 2 }
        );
        assert_eq!(
            acquire(&mut budget, secs(600)),
            DumpDecision::Allow { ordinal: 2, max: 2 }
        );
        // 上限判定必须在冷却之前：此时早已过热，日志要说「抓满」而不是「冷却中」。
        assert_eq!(
            acquire(&mut budget, secs(600)),
            DumpDecision::SkipExhausted { max: 2 }
        );
        // 一天后再来也不放行：这是进程级硬上限，不是滚动窗口。
        assert_eq!(
            acquire(&mut budget, secs(24 * 60 * 60)),
            DumpDecision::SkipExhausted { max: 2 }
        );
    }

    #[test]
    fn skips_never_spend_the_budget() {
        // 被拒的尝试不能计入份数，否则第一份抓完后每次探测都会把上限越推越高。
        let mut budget = DumpBudget::default();
        assert!(matches!(
            acquire(&mut budget, secs(0)),
            DumpDecision::Allow { .. }
        ));
        for t in 1..=500 {
            assert!(matches!(
                acquire(&mut budget, secs(t)),
                DumpDecision::SkipCooldown { .. }
            ));
        }
        assert_eq!(budget.dumps, 1);
        assert_eq!(
            acquire(&mut budget, secs(600)),
            DumpDecision::Allow { ordinal: 2, max: 2 }
        );
        assert_eq!(budget.dumps, 2);
    }

    #[test]
    fn restart_storm_shape_spends_the_budget_twice_per_hour_at_most() {
        // 事故形态复现：每 105s 一个新 URL/一次挂起判定，持续 1 小时。
        // 旧实现（按 URL 去重）= 34 份 × ≈1GiB；新预算 ⇒ 恰好 2 份。
        let mut budget = DumpBudget::default();
        let mut allowed = 0u32;
        let mut t = 0u64;
        while t <= 3600 {
            if matches!(acquire(&mut budget, secs(t)), DumpDecision::Allow { .. }) {
                allowed += 1;
            }
            t += 105;
        }
        assert_eq!(allowed, 2, "一小时风暴只允许两份（实际 {allowed}）");
        assert_eq!(
            acquire(&mut budget, secs(3600 + 600)),
            DumpDecision::SkipExhausted { max: 2 }
        );
    }

    #[test]
    fn zero_cap_blocks_even_the_first_dump() {
        // 负向对照：若把上限语义写成恒真（永远 Allow），本断言立刻红。
        let mut budget = DumpBudget::default();
        assert_eq!(
            budget.try_acquire(Duration::ZERO, &policy(600, 0)),
            DumpDecision::SkipExhausted { max: 0 }
        );
        assert_eq!(budget.dumps, 0);
    }

    #[test]
    fn zero_cooldown_leaves_only_the_cap() {
        // 负向对照：若把冷却写成恒真（永远拒绝/永远接受），本断言与上一条至少红一条。
        let mut budget = DumpBudget::default();
        for ordinal in 1..=3 {
            assert_eq!(
                budget.try_acquire(Duration::ZERO, &policy(0, 3)),
                DumpDecision::Allow { ordinal, max: 3 }
            );
        }
        assert_eq!(
            budget.try_acquire(Duration::ZERO, &policy(0, 3)),
            DumpDecision::SkipExhausted { max: 3 }
        );
    }

    #[test]
    fn a_backwards_clock_does_not_grant_a_free_dump() {
        // 调用方用单调时钟；这仍是纯函数，必须对倒退输入保守（宁可少抓）。
        let mut budget = DumpBudget::default();
        assert!(matches!(
            acquire(&mut budget, secs(1000)),
            DumpDecision::Allow { .. }
        ));
        assert_eq!(
            acquire(&mut budget, secs(0)),
            DumpDecision::SkipCooldown {
                used: 1,
                max: 2,
                elapsed: Duration::ZERO,
                retry_in: secs(600),
            }
        );
    }

    #[test]
    fn cooldown_boundary_is_inclusive() {
        let mut boundary = DumpBudget::default();
        assert!(matches!(
            boundary.try_acquire(Duration::ZERO, &policy(10, 9)),
            DumpDecision::Allow { .. }
        ));
        assert_eq!(
            boundary.try_acquire(secs(9), &policy(10, 9)),
            DumpDecision::SkipCooldown {
                used: 1,
                max: 9,
                elapsed: secs(9),
                retry_in: secs(1),
            }
        );
        assert_eq!(
            boundary.try_acquire(secs(10), &policy(10, 9)),
            DumpDecision::Allow { ordinal: 2, max: 9 }
        );
    }

    #[test]
    fn try_acquire_is_the_only_mutator() {
        // 判定本身不改记账：`decide` 纯函数、可反复调用（日志/预演不需要副作用）。
        let mut budget = DumpBudget::default();
        let before = budget;
        let decision = decide(&budget, secs(42), &HANG_DUMP_BUDGET);
        assert_eq!(budget, before);
        assert_eq!(decision, DumpDecision::Allow { ordinal: 1, max: 2 });
        assert_eq!(budget.try_acquire(secs(42), &HANG_DUMP_BUDGET), decision);
        assert_eq!(budget.dumps, 1);
    }
}
