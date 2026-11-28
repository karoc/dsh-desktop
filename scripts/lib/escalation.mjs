import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Autopilot → agent 诊断请求（2026-11-28，AI-in-the-loop 升级）。
 *
 * 背景：自动适配是确定性脚本，遇到「上游破坏性变更 / 门禁自身坏了 / runner 环境漂移」时只会
 * 退避重试并开 SLA 单（实测 204 轮连败 10 天）。本模块把「脚本修不了」的现场落成结构化请求，
 * 由一个定时的值班 agent 会话读取并诊断；agent **只开 PR、不合并**，合并仍由人（Lead）做。
 *
 * 目录：<state-dir>/autopilot-escalations/{pending,handled}/<target>.json
 * 纯函数（shouldEscalate / buildEscalation / mergeEscalation）与文件操作（writeEscalation）分开，
 * 前者由 gates 单测覆盖。
 */
export const ESCALATION_SCHEMA = 1
export const ESCALATION_DIRNAME = 'autopilot-escalations'
export const DEFAULT_COOLDOWN_MS = 24 * 3600 * 1000

/** pending/handled 目录路径。 */
export function escalationPaths(stateDir) {
  const root = join(stateDir, ESCALATION_DIRNAME)
  return { root, pending: join(root, 'pending'), handled: join(root, 'handled') }
}

/**
 * 是否该为一个目标请求 agent 诊断。
 * - 未达阈值 ⇒ false（脚本自己还能重试）；
 * - 最近一次已处理（handled）且未过冷却期 ⇒ false（避免每小时重复派同一个已知问题）。
 */
export function shouldEscalate({ attempts, threshold = 3, lastHandledAt = null, now = Date.now(), cooldownMs = DEFAULT_COOLDOWN_MS }) {
  if (!(Number(attempts) >= Number(threshold))) return false
  if (!lastHandledAt) return true
  const at = Date.parse(lastHandledAt)
  if (!Number.isFinite(at)) return true
  return now - at >= cooldownMs
}

/** 构造一条待诊断请求（字段是给 agent 的现场清单，不是给人看的日志）。 */
export function buildEscalation({ target, channel = null, attempts = 0, floor = null, error = null, adaptDetailPath = null, issue = null, autopilotLogPath = null, now = new Date().toISOString() }) {
  return {
    schema: ESCALATION_SCHEMA,
    status: 'pending',
    target,
    channel,
    attempts: Number(attempts) || 0,
    floor,
    firstSeenAt: now,
    lastAttemptAt: now,
    lastError: error ? String(error).slice(0, 4000) : null,
    adaptDetailPath,
    issue,
    autopilotLogPath,
    hint: '先读 lastError 与 adaptDetailPath；复现用 dsh-adapt 的同一命令；只开 PR，不合并、不重启任何服务。',
  }
}

/** 合并已有请求：保留 firstSeenAt，更新次数/错误/时间。 */
export function mergeEscalation(existing, next) {
  if (!existing || typeof existing !== 'object') return next
  return {
    ...next,
    firstSeenAt: existing.firstSeenAt ?? next.firstSeenAt,
    seenCount: (Number(existing.seenCount) || 1) + 1,
  }
}

/** 读 pending 目录（按 target 文件名）。 */
export function listPending(stateDir) {
  const { pending } = escalationPaths(stateDir)
  if (!existsSync(pending)) return []
  return readdirSync(pending).filter((f) => f.endsWith('.json')).map((f) => {
    try { return JSON.parse(readFileSync(join(pending, f), 'utf8')) } catch { return null }
  }).filter(Boolean)
}

/** 最近一次 handled 的时间（冷却期判据）。 */
export function lastHandledAt(stateDir, target) {
  const { handled } = escalationPaths(stateDir)
  if (!existsSync(handled)) return null
  const stem = target.replace(/[^0-9A-Za-z._-]/g, '_')
  const hits = readdirSync(handled).filter((f) => f.startsWith(stem) && f.endsWith('.json')).sort()
  if (!hits.length) return null
  try { return JSON.parse(readFileSync(join(handled, hits[hits.length - 1]), 'utf8')).finishedAt ?? null } catch { return null }
}

/** 写入/更新一条 pending 请求（原子写；并发轮次互相覆盖也可接受 —— 字段是同一个目标的最新现场）。 */
export function writeEscalation(stateDir, payload) {
  const { pending } = escalationPaths(stateDir)
  mkdirSync(pending, { recursive: true })
  const file = join(pending, `${payload.target.replace(/[^0-9A-Za-z._-]/g, '_')}.json`)
  let existing = null
  try { existing = JSON.parse(readFileSync(file, 'utf8')) } catch { /* 新的 */ }
  const merged = mergeEscalation(existing, payload)
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(merged, null, 1) + '\n')
  renameSync(tmp, file)
  return { path: file, payload: merged }
}