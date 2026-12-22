// dsh-release-autopilot 调用 dsh-rehearse 时的本机配置（纯函数，便于单测）。
//
// 公共树不写死个人路径：热 runtime 由自动化主机通过 DSH_REHEARSE_WARM_STORE 提供，
// 缺省时退回 dsh-rehearse 自己的默认路径；超时通过 DSH_AUTOPILOT_REHEARSE_TIMEOUT 覆盖。
// 安装段在慢网/新 major 下可能超过旧硬编码的 300s；默认 900s。
// 外层进程超时必须覆盖 dsh-rehearse 内部安装段与探针段的上限之和，再加收尾余量：
// 安装段为 timeoutSec*1000，探针段为 max(300s, timeoutSec*1000)（见 dsh-rehearse.mjs）。
// 否则慢安装成功但探针稍慢时，autopilot 会先杀掉 rehearse，拿不到 JSON 或真实失败原因。

import { resolve } from 'node:path'

export const DEFAULT_REHEARSE_TIMEOUT_SEC = 900
export const REHEARSE_PROBE_MIN_MS = 300_000
export const REHEARSE_OUTER_MARGIN_MS = 120_000

export function resolveRehearseConfig(env = process.env) {
  const rawWarm = env.DSH_REHEARSE_WARM_STORE
  const warmStore = rawWarm && rawWarm.trim() ? resolve(rawWarm.trim()) : null
  const rawTimeout = env.DSH_AUTOPILOT_REHEARSE_TIMEOUT
  let timeoutSec = DEFAULT_REHEARSE_TIMEOUT_SEC
  if (rawTimeout !== undefined && String(rawTimeout).trim() !== '') {
    const n = Number(rawTimeout)
    if (!Number.isFinite(n) || n <= 0) throw new Error('DSH_AUTOPILOT_REHEARSE_TIMEOUT 必须是正数（秒）')
    timeoutSec = n
  }
  return { warmStore, timeoutSec }
}

export function rehearseInstallArgs({ target, jsonPath, warmStore = null, timeoutSec = DEFAULT_REHEARSE_TIMEOUT_SEC }) {
  const args = ['--scenario', 'install', '--version', target, '--floor', target, '--keep', '--json', jsonPath,
    '--timeout', String(timeoutSec)]
  if (warmStore) args.push('--warm-store', warmStore)
  return args
}

/** 外层 dsh-rehearse 进程超时：覆盖安装段 + 探针段最坏路径，并保底 15 分钟。 */
export function rehearseOuterTimeoutMs(timeoutSec = DEFAULT_REHEARSE_TIMEOUT_SEC) {
  const installMs = timeoutSec * 1000
  const probeMs = Math.max(REHEARSE_PROBE_MIN_MS, installMs)
  return Math.max(15 * 60 * 1000, installMs + probeMs + REHEARSE_OUTER_MARGIN_MS)
}
