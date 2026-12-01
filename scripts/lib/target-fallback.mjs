import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cmpVersion } from './version-compare.mjs'

/**
 * 目标选择 / 逐级回退（2026-11-28）+ 失败计数衰减（2026-12-02）。
 *
 * 背景：`dsh-watch` 取「三通道中高于地板的最高版本」。当最高版本是**不可适配**的预发布
 * （实测 0.2.3-alpha.2 ⇒ 探针 RED；2026-11-28 值班复核：RED 来自探针里已退役的锚点
 * `settings.plugins.tab`，不是真的不可适配 —— 但**当时**它确实堵住了链）时，
 * autopilot 每轮都重试它，永远不会去装可适配的次高版本 —— 整条链被一个版本堵死（实测 10 天）。
 * 这里按「连续失败次数」把不可适配的候选跳过：达到阈值就降级到下一个高于地板的候选。
 *
 * 2026-12-02 追加「失败计数衰减」：纯数字计数只会单调递增，一旦达到阈值就**永久**跳过该版本，
 * 哪怕根因（管线代码/夹具）已经修好。实测 0.2.3-alpha.3 被 `{alpha.3:3}` 卡了 70+ 小时。
 * 现在每条计数带「根因指纹 + 上次失败时间」：
 *   - 旧格式（纯数字）首次读到即迁移并清零（它无法证明与当前根因相同）；
 *   - 指纹变化（管线源码/夹具被改 = 很可能修了根因）⇒ 清零重试；
 *   - 距上次失败超过 TTL（默认 24h）⇒ 清零重试；
 *   - 同指纹且未过 TTL ⇒ 保留（同一个根因不会反复重试吃 SLA）；
 *   - 低于 `failoverAfter` 的计数不做衰减：它本来就不会被跳过，下一次失败会带着当前指纹写回。
 *
 * 纯函数：decayAttempts / recordAttemptFailure / clearAttempt 不读写文件、不调用 gh；
 * 调用方负责持久化与记录日志。唯一做 I/O 的是 pipelineFingerprint（读固定清单的源码算哈希）。
 */

/** 失败计数在完全相同的根因下最多被信任多久（之后强制给一次重试窗口）。 */
export const DEFAULT_ATTEMPT_TTL_MS = 24 * 60 * 60 * 1000
/** 两次失败之间至少间隔多久才允许「指纹变化」触发重置（避免同一波失败在相邻运行间被反复清零）。 */
export const DEFAULT_MIN_RETRY_MS = 5 * 60 * 1000

/**
 * 参与「根因指纹」的管线文件（相对仓库根，排序后按内容算 sha256）。
 * 这七项覆盖了 autopilot 失败链上「人能修的东西」：适配脚本、探针、演练、编排、回退本身、
 * 适配回归套件与夹具。任何一项改了 ⇒ 旧失败计数的根因证据失效。
 */
export const PIPELINE_FILES = [
  'scripts/dsh-adapt.mjs',
  'scripts/dsh-compat-probe.mjs',
  'scripts/dsh-rehearse.mjs',
  'scripts/dsh-release-autopilot.mjs',
  'scripts/lib/target-fallback.mjs',
  'scripts/test-autopilot-release-resume.mjs',
  'scripts/fixtures/dsh-web-app-patch-ids.json',
]

/**
 * 计算当前管线源码的根因指纹（固定清单、路径排序、内容 sha256）。
 * 文件缺失时以固定占位符参与哈希（不抛错）：缺失是**稳定**状态，否则每次运行都会得到假的新指纹。
 * 这是本模块唯一的 I/O 函数；decayAttempts 本身仍是纯函数。
 *
 * @param {object} [p]
 * @param {string} [p.root] 仓库根（默认按本文件位置推两层）
 * @param {string[]} [p.files] 覆盖清单（测试用）
 * @returns {string} 64 位小写十六进制
 */
export function pipelineFingerprint({ root, files = PIPELINE_FILES } = {}) {
  const base = root ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const hash = createHash('sha256')
  for (const rel of [...files].sort()) {
    hash.update(`file:${String(rel).replace(/\\/g, '/')}\0`)
    try {
      hash.update(readFileSync(join(base, rel)))
    } catch {
      hash.update('<missing>')
    }
    hash.update('\0')
  }
  return hash.digest('hex')
}

function toMs(now) {
  if (typeof now === 'number' && Number.isFinite(now)) return now
  if (now instanceof Date && Number.isFinite(now.getTime())) return now.getTime()
  if (typeof now === 'string') {
    const parsed = Date.parse(now)
    if (Number.isFinite(parsed)) return parsed
  }
  return Date.now()
}

function normalizeFingerprint(fingerprint) {
  return typeof fingerprint === 'string' && fingerprint.length > 0 ? fingerprint : null
}

/**
 * 计数条目的唯一形状：{count, fingerprint, lastFailureAt}。
 * 旧格式（纯数字）与垃圾值标记 legacy=true —— 它们无法证明与当前根因相同，调用方应重置。
 */
function normalizeEntry(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return { count: Math.max(0, Math.floor(raw)), fingerprint: null, lastFailureAt: null, legacy: true }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return {
      count: Math.max(0, Math.floor(Number(raw.count) || 0)),
      fingerprint: normalizeFingerprint(raw.fingerprint),
      lastFailureAt: typeof raw.lastFailureAt === 'string' ? raw.lastFailureAt : null,
      legacy: false,
    }
  }
  return { count: 0, fingerprint: null, lastFailureAt: null, legacy: true }
}

/**
 * 读取某个版本的连续失败次数，兼容旧纯数字格式。
 * @param {Record<string, number|object>} attempts
 * @param {string} version
 * @returns {number}
 */
export function attemptCount(attempts, version) {
  return normalizeEntry(attempts?.[version]).count
}

/**
 * 目标选择（纯函数，不读写文件）：达到失败阈值的目标跳过，降到下一个高于地板的候选。
 *
 * @param {object} p
 * @param {string|null} p.target   dsh-watch 选出的目标
 * @param {string|null} p.channel  对应通道（latest|next|alpha）
 * @param {string} p.floor         壳地板
 * @param {Record<string,string>} [p.tags] npm dist-tags
 * @param {Record<string, number|{count:number}>} [p.attempts] 每个版本的连续失败次数（兼容旧纯数字）
 * @param {number} [p.failoverAfter] 连续失败多少次后跳过该版本（默认 3）
 * @returns {{target: string|null, channel: string|null, reason: string, from?: object, exhausted?: object[]}}
 */
export function chooseTarget({ target = null, channel = null, floor, tags = {}, attempts = {}, failoverAfter = 3 }) {
  const candidates = [['alpha', tags.alpha], ['next', tags.next], ['latest', tags.latest]]
    .filter(([, v]) => typeof v === 'string' && v.length > 0)
    .filter(([, v]) => cmpVersion(v, floor) > 0)
    .sort((a, b) => cmpVersion(b[1], a[1]))
  if (candidates.length === 0) return { target: null, channel: null, reason: 'none-above-floor' }
  const available = candidates.find(([, v]) => attemptCount(attempts, v) < failoverAfter)
  if (!available) {
    return {
      target: null,
      channel: null,
      reason: 'all-exhausted',
      exhausted: candidates.map(([c, v]) => ({ channel: c, version: v, attempts: attemptCount(attempts, v) })),
    }
  }
  if (!target) return { target: available[1], channel: available[0], reason: 'pick' }
  if (available[1] !== target) {
    return { target: available[1], channel: available[0], reason: 'fallback', from: { target, channel } }
  }
  return { target, channel, reason: 'keep' }
}

/**
 * 失败计数衰减（纯函数，不读写文件、不调 gh）。选择目标前调用一次，调用方负责把返回的
 * attempts 写回（dry-run 不写）并为 reset 列表打日志。
 *
 * 规则：
 *   1. 旧纯数字（legacy）⇒ 迁移为对象并清零（reason=legacy；previousCount 记原值）；
 *   2. count >= failoverAfter 且「指纹变化」或「距上次失败 > ttlMs」⇒ 清零（reason=fingerprint|ttl）；
 *   3. 同指纹且未过 TTL ⇒ 原样保留；
 *   4. 指纹比较要求**调用方给了当前指纹**；调用方算不出指纹（null）时不做指纹重置，只留 TTL/legacy
 *      —— 否则「算不出指纹」会被当成「根因变了」，等于永远不跳过任何版本；
 *      条目自身没记录指纹（null）则视为无根因证据，到阈值后按「根因未知」重置（fail-open，不永久堵链）；
 *   5. lastFailureAt 缺失/不可解析 ⇒ 视为「很久以前」（按 TTL 重置）；
 *   6. 指纹变化触发的重置要满足 minRetryMs 最短重试间隔（lastFailureAt 距今不足该值 ⇒ 本轮先保留），
 *      避免同一波失败在相邻两次运行之间被反复清零；
 *   7. 低于 failoverAfter 的条目不做衰减（它们不会被跳过），只在格式迁移时改写。
 *
 * @param {object} p
 * @param {Record<string, number|object>} [p.attempts] 磁盘上的计数（兼容旧纯数字）
 * @param {string|null} [p.fingerprint] 当前根因指纹（pipelineFingerprint 的结果）
 * @param {number|string|Date} [p.now] 当前时间（测试注入；默认 Date.now()）
 * @param {number} [p.ttlMs] 同根因计数的存活时间（默认 24h）
 * @param {number} [p.minRetryMs] 指纹变化触发重置的最短间隔（默认 5min）
 * @param {number} [p.failoverAfter] 达到多少次才被视为「已跳过」（默认 3，与 chooseTarget 同源）
 * @returns {{attempts: Record<string, {count:number, fingerprint:string|null, lastFailureAt:string|null}>, reset: Array<{version:string, reason:'legacy'|'fingerprint'|'ttl', previousCount:number, fingerprint:string|null, currentFingerprint:string|null}>, changed: boolean}}
 */
export function decayAttempts({
  attempts = {},
  fingerprint = null,
  now = Date.now(),
  ttlMs = DEFAULT_ATTEMPT_TTL_MS,
  minRetryMs = DEFAULT_MIN_RETRY_MS,
  failoverAfter = 3,
} = {}) {
  const nowMs = toMs(now)
  const currentFingerprint = normalizeFingerprint(fingerprint)
  const next = {}
  const reset = []
  let changed = false

  for (const [version, raw] of Object.entries(attempts ?? {})) {
    const entry = normalizeEntry(raw)
    if (entry.legacy) {
      // 旧纯数字：没有根因指纹也没有时间戳，无法证明与当前根因相同 ⇒ 迁移并清零。
      changed = true
      if (entry.count > 0) {
        reset.push({ version, reason: 'legacy', previousCount: entry.count, fingerprint: null, currentFingerprint })
      }
      next[version] = { count: 0, fingerprint: currentFingerprint, lastFailureAt: null }
      continue
    }
    if (entry.count < failoverAfter) {
      next[version] = { count: entry.count, fingerprint: entry.fingerprint, lastFailureAt: entry.lastFailureAt }
      continue
    }
    const lastAt = entry.lastFailureAt ? Date.parse(entry.lastFailureAt) : NaN
    const age = Number.isFinite(lastAt) ? nowMs - lastAt : Infinity
    const aged = age > ttlMs
    const fingerprintChanged = Boolean(currentFingerprint) && entry.fingerprint !== currentFingerprint
    const tooSoon = Number.isFinite(age) && age >= 0 && age < minRetryMs
    if ((fingerprintChanged && !tooSoon) || aged) {
      changed = true
      reset.push({
        version,
        reason: fingerprintChanged && !tooSoon ? 'fingerprint' : 'ttl',
        previousCount: entry.count,
        fingerprint: entry.fingerprint,
        currentFingerprint,
      })
      next[version] = { count: 0, fingerprint: currentFingerprint, lastFailureAt: null }
      continue
    }
    next[version] = { count: entry.count, fingerprint: entry.fingerprint, lastFailureAt: entry.lastFailureAt }
  }
  return { attempts: next, reset, changed }
}

/**
 * 记录一次目标失败（纯函数）：count+1，并写入当前根因指纹与失败时间。
 * 调用方应先用 decayAttempts 归一化/衰减，再把返回值写盘（dry-run 不写）。
 *
 * @param {object} p
 * @param {Record<string, number|object>} [p.attempts]
 * @param {string} p.version
 * @param {string|null} [p.fingerprint]
 * @param {number|string|Date} [p.now]
 * @returns {{attempts: Record<string, {count:number, fingerprint:string|null, lastFailureAt:string|null}>, count: number}}
 */
export function recordAttemptFailure({ attempts = {}, version, fingerprint = null, now = Date.now() } = {}) {
  if (typeof version !== 'string' || version.length === 0) throw new Error('recordAttemptFailure：version 不能为空')
  const next = {}
  for (const [v, raw] of Object.entries(attempts ?? {})) {
    const entry = normalizeEntry(raw)
    next[v] = { count: entry.count, fingerprint: entry.fingerprint, lastFailureAt: entry.lastFailureAt }
  }
  const previous = next[version] ? next[version].count : 0
  const count = previous + 1
  next[version] = {
    count,
    fingerprint: normalizeFingerprint(fingerprint),
    lastFailureAt: new Date(toMs(now)).toISOString(),
  }
  return { attempts: next, count }
}

/**
 * 目标适配成功时清除其失败计数（纯函数）：删除条目，下次同一目标重新获得完整重试窗口。
 *
 * @param {object} p
 * @param {Record<string, number|object>} [p.attempts]
 * @param {string} p.version
 * @returns {{attempts: Record<string, number|object>, cleared: boolean}}
 */
export function clearAttempt({ attempts = {}, version } = {}) {
  const next = { ...(attempts ?? {}) }
  const cleared = Object.prototype.hasOwnProperty.call(next, version)
  if (cleared) delete next[version]
  return { attempts: next, cleared }
}
