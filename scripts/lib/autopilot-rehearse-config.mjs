// dsh-release-autopilot 调用 dsh-rehearse 时的本机配置（纯函数，便于单测）。
//
// 公共树不写死个人路径：热 runtime 由自动化主机通过 DSH_REHEARSE_WARM_STORE 提供，
// 缺省时退回 dsh-rehearse 自己的默认路径；超时通过 DSH_AUTOPILOT_REHEARSE_TIMEOUT 覆盖。
// 安装段在慢网/新 major 下可能超过旧硬编码的 300s；默认 900s，并让外层进程超时留出余量。

import { resolve } from 'node:path'

export const DEFAULT_REHEARSE_TIMEOUT_SEC = 900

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
