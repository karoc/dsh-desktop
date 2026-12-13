//! 会话日志（`<app_data>/dsh-desktop-session.log`）的体积上界：按大小轮转，保留当前 + N 份备份。
//!
//! 为什么单独成模块：本机没有 GTK/WebKit 开发库，Tauri crate 的 `cargo test` 跑不动；
//! 与 `retention.rs` / `startup_cleanup.rs` 同一模式 —— 零依赖，`cargo test --lib` 与
//! `rustc --test src-tauri/src/log_rotation.rs` 能跑同一批断言。策略数字只有一处定义。
//!
//! 语义（每点都有单测；`scripts/test-log-rotation.mjs` 另把常量与 log_line 的接线做成源码契约）：
//! - 触发：**下一次追加之前**，若 `当前大小 + 本次写入 > max_bytes` 就轮转。正常单行日志下
//!   当前文件不超过上限；单行本身超上限时先轮转再写，那一行可以超（不为上限截断证据）。
//!   先轮转再追加还保证“最后一行”总落在当前文件里，崩溃取证的 tail 不会只剩一个空文件。
//! - 只保留当前 + `keep` 份备份（keep=1 ⇒ `.1`）；`keep` 按至少 1 处理（0 份 = 没有轮转）。
//! - 比 keep 更老的备份（历史策略从 2 变 1 留下的 `.2`）一并清掉，否则“有界”只是名义上的。
//! - Windows 的 rename 不覆盖已存在目标 ⇒ 目标先删再改名（与 `startup_cleanup.rs` 同一处理）。
//! - 失败**不阻断**调用方：`rotate_if_needed` 把错误放进返回值，`log_line` 照旧追加 ——
//!   日志是现场，不是依赖；轮转失败绝不能让壳少记一行。

use std::fs;
use std::path::{Path, PathBuf};

/// 会话日志轮转阈值（2MiB）。数字改了要同步 README / CONTRIBUTING 与 scripts/test-log-rotation.mjs。
pub(crate) const SESSION_LOG_MAX_BYTES: u64 = 2 * 1024 * 1024;
/// 备份份数：当前 + `.1`。再多一份就多 2MiB 磁盘，现场价值不随份数线性增长。
pub(crate) const SESSION_LOG_KEEP_BACKUPS: usize = 1;

/// 一次轮转尝试的结果（`rotated=false` 且 `error=None` = 没到阈值或文件不存在）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct RotationOutcome {
    /// 是否真的完成了轮转。
    pub(crate) rotated: bool,
    /// 轮转前当前文件的大小（日志/取证用）。
    pub(crate) bytes_before: u64,
    /// 失败原因；`None` 表示没有失败。
    pub(crate) error: Option<String>,
}

/// 当前文件 + 本次写入是否越过阈值。`max_bytes == 0` 视为禁用；空文件没有可轮转的内容。
/// 用饱和加法：调用方给的 incoming 是 `len()` 推导的，理论上不会溢出，但上界判断不该 panic。
pub(crate) fn should_rotate(size: u64, incoming_bytes: u64, max_bytes: u64) -> bool {
    max_bytes > 0 && size > 0 && size.saturating_add(incoming_bytes) > max_bytes
}

/// 第 `index` 份备份的路径（`dsh-desktop-session.log.1`）。非 UTF-8 路径按 OsString 拼接。
pub(crate) fn backup_path(log_path: &Path, index: usize) -> PathBuf {
    let mut name = log_path.as_os_str().to_os_string();
    name.push(format!(".{index}"));
    PathBuf::from(name)
}

/// 从文件名解析备份序号：`<base>.<digits>` 才算备份；其它同名文件（如 `.redact.tmp`）不碰。
pub(crate) fn parse_backup_index(file_name: &str, base_name: &str) -> Option<usize> {
    let suffix = file_name.strip_prefix(base_name)?.strip_prefix('.')?;
    if suffix.is_empty() || !suffix.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    suffix.parse().ok()
}

/// 按需轮转：到阈值才动文件，失败如实返回（调用方 fail-open）。
///
/// `incoming_bytes` 是**即将追加**的字节数（`log_line` 用 `msg.len()` + 时间戳/换行开销估算）：
/// 它保证正常单行日志下当前文件不超过 `max_bytes`，而不是“超了再说”。
pub(crate) fn rotate_if_needed(
    log_path: &Path,
    incoming_bytes: u64,
    max_bytes: u64,
    keep: usize,
) -> RotationOutcome {
    let mut outcome = RotationOutcome::default();
    let meta = match fs::metadata(log_path) {
        Ok(meta) => meta,
        Err(err) => {
            // 文件不存在 = 全新安装，没有可轮转的内容，也不算失败。
            if err.kind() != std::io::ErrorKind::NotFound {
                outcome.error = Some(format!("stat {}: {err}", log_path.display()));
            }
            return outcome;
        }
    };
    if !meta.is_file() {
        outcome.error = Some(format!("not a regular file: {}", log_path.display()));
        return outcome;
    }
    outcome.bytes_before = meta.len();
    if !should_rotate(meta.len(), incoming_bytes, max_bytes) {
        return outcome;
    }
    match rotate(log_path, keep) {
        Ok(()) => outcome.rotated = true,
        Err(err) => outcome.error = Some(err),
    }
    outcome
}

fn rotate(log_path: &Path, keep: usize) -> Result<(), String> {
    let keep = keep.max(1);
    let base = log_path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();
    // 1) 比 keep 更老的备份先删（历史策略从 2 变 1 时留下的 .2/.3 …）。
    let backup_dir = log_path.parent().filter(|p| !p.as_os_str().is_empty());
    if let (Some(dir), false) = (backup_dir, base.is_empty()) {
        let entries =
            fs::read_dir(dir).map_err(|err| format!("read_dir {}: {err}", dir.display()))?;
        for entry in entries {
            let entry = entry.map_err(|err| format!("read_dir entry: {err}"))?;
            let name = entry.file_name().to_string_lossy().to_string();
            if let Some(index) = parse_backup_index(&name, &base) {
                if index > keep {
                    let path = entry.path();
                    fs::remove_file(&path)
                        .map_err(|err| format!("remove stale backup {}: {err}", path.display()))?;
                }
            }
        }
    }
    // 2) 最老的一份丢弃，3) 备份从旧到新后移（keep=1 时这段循环为空）。
    remove_if_exists(&backup_path(log_path, keep))?;
    for index in (1..keep).rev() {
        let from = backup_path(log_path, index);
        let to = backup_path(log_path, index + 1);
        if from.exists() {
            remove_if_exists(&to)?;
            fs::rename(&from, &to)
                .map_err(|err| format!("rename {} -> {}: {err}", from.display(), to.display()))?;
        }
    }
    // 4) 当前文件 → .1。目标已在上一步删除；这里再兜一次（Windows 不覆盖已存在目标）。
    let target = backup_path(log_path, 1);
    remove_if_exists(&target)?;
    fs::rename(log_path, &target).map_err(|err| {
        format!(
            "rename {} -> {}: {err}",
            log_path.display(),
            target.display()
        )
    })
}

fn remove_if_exists(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("remove {}: {err}", path.display())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("dsh-log-rotation-{}-{tag}", std::process::id()));
        // fail-open-ok: 测试夹具清理，失败不影响断言
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_bytes(path: &Path, bytes: usize) {
        let mut file = fs::File::create(path).unwrap();
        file.write_all(&vec![b'x'; bytes]).unwrap();
    }

    fn append_bytes(path: &Path, bytes: usize) {
        let mut file = fs::OpenOptions::new().create(true).append(true).open(path).unwrap();
        file.write_all(&vec![b'y'; bytes]).unwrap();
    }

    // ── 阈值：严格大于、空文件不动、max=0 禁用、不溢出 ─────────────────────
    #[test]
    fn should_rotate_is_strictly_above_the_bound() {
        assert!(!should_rotate(63, 1, 64), "正好等于上限不应轮转");
        assert!(should_rotate(64, 1, 64), "越过上限必须轮转");
        assert!(!should_rotate(0, 10_000, 64), "空文件没有可轮转的内容");
        assert!(!should_rotate(100, 0, 0), "max_bytes=0 视为禁用");
        assert!(should_rotate(u64::MAX, u64::MAX, 64), "饱和加法不能 panic/回绕");
    }

    #[test]
    fn a_write_under_the_budget_is_not_rotated() {
        let dir = tmp_dir("under");
        let log = dir.join("dsh-desktop-session.log");
        write_bytes(&log, 40);
        let outcome = rotate_if_needed(&log, 10, 64, SESSION_LOG_KEEP_BACKUPS);
        assert!(!outcome.rotated, "未到阈值却轮转了：{outcome:?}");
        assert_eq!(outcome.error, None);
        assert_eq!(outcome.bytes_before, 40);
        assert!(log.is_file(), "未到阈值时当前文件必须原地保留");
        assert!(!backup_path(&log, 1).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    // ── 轮转：当前 → .1，当前从空开始；第二次轮转替换 .1 ──────────────────
    #[test]
    fn rotation_keeps_current_plus_one_backup() {
        let dir = tmp_dir("rotate");
        let log = dir.join("dsh-desktop-session.log");
        write_bytes(&log, 200);
        let first = rotate_if_needed(&log, 100, 64, SESSION_LOG_KEEP_BACKUPS);
        assert!(first.rotated, "超过阈值必须轮转：{first:?}");
        assert_eq!(first.bytes_before, 200);
        assert!(!log.exists(), "当前文件应被改名走");
        assert_eq!(fs::metadata(backup_path(&log, 1)).unwrap().len(), 200);
        // 下一轮：新当前文件 + 旧备份被替换（不是追加）。
        append_bytes(&log, 50);
        let second = rotate_if_needed(&log, 100, 64, SESSION_LOG_KEEP_BACKUPS);
        assert!(second.rotated, "第二次轮转没发生：{second:?}");
        assert_eq!(fs::metadata(backup_path(&log, 1)).unwrap().len(), 50);
        assert!(!backup_path(&log, 2).exists(), "keep=1 不应产生 .2");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn stale_backups_beyond_keep_are_removed() {
        let dir = tmp_dir("stale");
        let log = dir.join("dsh-desktop-session.log");
        write_bytes(&log, 200);
        write_bytes(&backup_path(&log, 2), 7);
        write_bytes(&backup_path(&log, 3), 7);
        let outcome = rotate_if_needed(&log, 100, 64, SESSION_LOG_KEEP_BACKUPS);
        assert!(outcome.rotated, "轮转失败：{outcome:?}");
        assert!(!backup_path(&log, 2).exists(), ".2 必须被清掉");
        assert!(!backup_path(&log, 3).exists(), ".3 必须被清掉");
        assert_eq!(fs::metadata(backup_path(&log, 1)).unwrap().len(), 200);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn keep_zero_still_keeps_one_backup() {
        let dir = tmp_dir("keep-zero");
        let log = dir.join("dsh-desktop-session.log");
        write_bytes(&log, 200);
        let outcome = rotate_if_needed(&log, 100, 64, 0);
        assert!(outcome.rotated, "keep=0 也必须轮转（按 1 处理）：{outcome:?}");
        assert!(backup_path(&log, 1).is_file(), "keep=0 不能等于“删掉现场”");
        let _ = fs::remove_dir_all(&dir);
    }

    // ── 失败路径：如实上报，当前文件不被破坏 ───────────────────────────────
    #[test]
    fn rotation_failure_is_reported_and_the_current_file_survives() {
        let dir = tmp_dir("fail");
        let log = dir.join("dsh-desktop-session.log");
        write_bytes(&log, 200);
        fs::create_dir_all(backup_path(&log, 1)).unwrap(); // 备份目标被目录占住 ⇒ 改名失败
        let outcome = rotate_if_needed(&log, 100, 64, SESSION_LOG_KEEP_BACKUPS);
        assert!(!outcome.rotated, "改名失败却报告成功（假成功）：{outcome:?}");
        assert!(outcome.error.is_some(), "失败必须带原因");
        assert_eq!(fs::metadata(&log).unwrap().len(), 200, "当前文件被破坏 ⇒ 现场丢失");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_or_non_file_paths_are_not_rotated() {
        let dir = tmp_dir("missing");
        let log = dir.join("dsh-desktop-session.log");
        let missing = rotate_if_needed(&log, 100, 64, SESSION_LOG_KEEP_BACKUPS);
        assert_eq!(missing, RotationOutcome::default(), "文件不存在不应报错");
        fs::create_dir_all(&log).unwrap();
        let as_dir = rotate_if_needed(&log, 100, 64, SESSION_LOG_KEEP_BACKUPS);
        assert!(!as_dir.rotated);
        assert!(as_dir.error.is_some(), "目录占位必须显式报错，不能静默");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_log_policy_matches_the_documented_numbers() {
        // README / CONTRIBUTING / scripts/test-log-rotation.mjs 都写「2MiB + 当前 + .1」；数字变了必须同步。
        assert_eq!(SESSION_LOG_MAX_BYTES, 2 * 1024 * 1024);
        assert_eq!(SESSION_LOG_KEEP_BACKUPS, 1);
    }

    // ── 负向对照：轮转被禁用时，“有界”断言必须为假 ─────────────────────────
    #[test]
    fn negative_control_disabled_rotation_leaves_the_log_unbounded() {
        let dir = tmp_dir("negative-control");
        let log = dir.join("dsh-desktop-session.log");
        write_bytes(&log, 4 * 1024 * 1024);
        // 禁用轮转（max=u64::MAX）：文件保持 4MiB —— 这正是“上界断言”要抓住的形态。
        let disabled = rotate_if_needed(&log, 1_000, u64::MAX, SESSION_LOG_KEEP_BACKUPS);
        assert!(!disabled.rotated, "禁用策略不应轮转");
        assert!(
            fs::metadata(&log).unwrap().len() > SESSION_LOG_MAX_BYTES,
            "负向对照失效：禁用轮转后文件仍低于 2MiB 上限"
        );
        // 同一文件 + 正式策略：必须轮转（证明上面的断言能区分启用/禁用）。
        let enabled = rotate_if_needed(&log, 1_000, SESSION_LOG_MAX_BYTES, SESSION_LOG_KEEP_BACKUPS);
        assert!(enabled.rotated, "正式策略下 4MiB 文件必须轮转：{enabled:?}");
        assert!(backup_path(&log, 1).is_file());
        let _ = fs::remove_dir_all(&dir);
    }
}
