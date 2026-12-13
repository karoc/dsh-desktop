//! 干净退出标记（clean-exit marker）：启动期孤儿扫描的门控（P1-2，2026-12-12）。
//!
//! 背景：启动时每次都会跑一次 PowerShell/WMI 孤儿扫描（2026-12-11 实测约
//! 2.05s；历史冷扫 5–6s），用来兜底「壳崩溃后服务树没被 Job Object 清掉」。
//! 但正常退出时 `quit_app_from()` 已经 `stop_child()` 杀过整棵树，再扫一遍是
//! 白付成本。于是：正常退出在 `<runtime>/.clean-shutdown` 写标记，下次启动
//! 读到并删除它 ⇒ 跳过扫描；崩溃/强杀/关机/安装器结束进程没有标记 ⇒ 照旧扫描。
//!
//! 安全规则：标记只在「服务 Job Object 已创建且当前 manager 已 assign」时写
//! （`SERVICE_JOB_ASSIGNED`，见 lib.rs）——job 的 `KILL_ON_JOB_CLOSE` 才是
//! 「干净退出 = 树已清」的真正保证。下次启动只要有任何疑点（标记缺失/读失败/
//! 删失败）一律按脏退出处理，宁可多扫一次，也不误跳过。
//!
//! 保持 std-only（与 retention.rs 同一模式）：本机没有 GTK/WebKit 开发库，
//! Tauri crate 编不过，但本模块可以用 `rustc --test` 独立跑单测。

// 非 Windows 构建里 take/write 没有调用点（只被 cfg(windows) 的 lib.rs 调用），
// 但单元测试仍要跑；不要让 dead_code 在 `clippy -D warnings` 下变成构建失败。
#![cfg_attr(not(windows), allow(dead_code))]

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// 标记文件名。点文件是记账，不是用户数据。
pub(crate) const CLEAN_MARKER: &str = ".clean-shutdown";

pub(crate) fn marker_path(runtime: &Path) -> PathBuf {
    runtime.join(CLEAN_MARKER)
}

/// 消费标记：只有「读到内容 **且** 删除成功」才返回 `Some`；其余全部 `None`
/// （调用方据此保留扫描）。删除失败时标记仍在，若当成干净会永远跳过后续扫描。
pub(crate) fn take(runtime: &Path) -> Option<String> {
    let path = marker_path(runtime);
    let content = fs::read_to_string(&path).ok()?;
    fs::remove_file(&path).ok()?;
    Some(content)
}

/// 原子写标记（tmp + rename）；内容只用于诊断，存在本身就是信号。
pub(crate) fn write(runtime: &Path, at: u64, version: &str) -> io::Result<()> {
    fs::create_dir_all(runtime)?;
    let path = marker_path(runtime);
    // 正常情况下这里没有旧标记（启动时已消费）；万一有（例如上一轮写到一半
    // 被强杀），先删掉，否则 Windows 的 rename 不覆盖已存在目标。删不掉就
    // 返回错误：调用方记日志，下次启动继续扫描（安全方向）。
    if path.exists() {
        fs::remove_file(&path)?;
    }
    let tmp = runtime.join(format!(".clean-shutdown.tmp-{}", std::process::id()));
    fs::write(&tmp, format!("{{\"at\":{at},\"version\":\"{version}\"}}\n"))?;
    if let Err(e) = fs::rename(&tmp, &path) {
        // fail-open-ok: 临时文件清理失败不改变“写标记失败”的结果（下次写入覆盖同名 tmp）
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_runtime(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("dsh-startup-cleanup-{}-{tag}", std::process::id()));
        // fail-open-ok: 测试夹具清理，失败不影响断言
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn cleanup(dir: &Path) {
        // fail-open-ok: 测试夹具清理，失败不影响断言
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn write_then_take_is_one_shot() {
        let dir = tmp_runtime("roundtrip");
        write(&dir, 42, "1.2.3").unwrap();
        let content = take(&dir).expect("marker should be consumed once");
        assert!(content.contains("\"version\":\"1.2.3\""), "{content}");
        assert!(!marker_path(&dir).exists());
        assert!(take(&dir).is_none(), "second take must not see a marker");
        cleanup(&dir);
    }

    #[test]
    fn take_without_a_marker_is_not_clean() {
        let dir = tmp_runtime("missing");
        assert!(take(&dir).is_none());
        cleanup(&dir);
    }

    #[test]
    fn a_directory_at_the_marker_path_cannot_prove_a_clean_exit() {
        let dir = tmp_runtime("dir");
        fs::create_dir_all(marker_path(&dir)).unwrap();
        assert!(
            take(&dir).is_none(),
            "only a readable file counts as a clean exit"
        );
        assert!(
            marker_path(&dir).is_dir(),
            "take must not delete what it cannot read"
        );
        cleanup(&dir);
    }

    #[test]
    fn write_creates_the_runtime_dir() {
        let base =
            std::env::temp_dir().join(format!("dsh-startup-cleanup-nested-{}", std::process::id()));
        // fail-open-ok: 测试夹具清理，失败不影响断言
        let _ = fs::remove_dir_all(&base);
        let runtime = base.join("runtime");
        write(&runtime, 7, "9.9.9").unwrap();
        assert!(marker_path(&runtime).is_file());
        cleanup(&base);
    }
}
