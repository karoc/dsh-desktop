// dsh-rehearse 内部超时上限的唯一真源（纯函数，便于测试与跨脚本复用）。
//
// 任何调用 dsh-rehearse 的外层进程都必须覆盖「安装段 + 探针段」最坏路径，
// 否则慢安装成功但探针稍慢时会被外层提前杀掉（拿不到 JSON / 真实失败原因）。
// dsh-rehearse.mjs 与 autopilot-rehearse-config.mjs 共用本模块，禁止各自内联同一公式。

export const REHEARSE_PROBE_MIN_MS = 300_000
export const REHEARSE_OUTER_MARGIN_MS = 120_000
export const REHEARSE_OUTER_MIN_MS = 15 * 60 * 1000

export function installTimeoutMs(timeoutSec) {
  return timeoutSec * 1000
}

export function probeTimeoutMs(timeoutSec) {
  return Math.max(REHEARSE_PROBE_MIN_MS, installTimeoutMs(timeoutSec))
}

export function outerTimeoutMs(timeoutSec) {
  return Math.max(
    REHEARSE_OUTER_MIN_MS,
    installTimeoutMs(timeoutSec) + probeTimeoutMs(timeoutSec) + REHEARSE_OUTER_MARGIN_MS,
  )
}
