import { cmpVersion } from './version-compare.mjs'

/**
 * 目标选择 / 逐级回退（2026-11-28）。
 *
 * 背景：`dsh-watch` 取「三通道中高于地板的最高版本」。当最高版本是**不可适配**的预发布
 * （实测 0.2.3-alpha.2 ⇒ 探针 RED；2026-11-28 值班复核：RED 来自探针里已退役的锚点
 * `settings.plugins.tab`，不是真的不可适配 —— 但**当时**它确实堵住了链）时，
 * autopilot 每轮都重试它，永远不会去装可适配的次高版本 —— 整条链被一个版本堵死（实测 10 天）。
 * 这里按「连续失败次数」把不可适配的候选跳过：达到阈值就降级到下一个高于地板的候选。
 *
 * 纯函数：不读写文件、不调用 gh；调用方负责持久化 attempts 与记录日志。
 *
 * @param {object} p
 * @param {string|null} p.target   dsh-watch 选出的目标
 * @param {string|null} p.channel  对应通道（latest|next|alpha）
 * @param {string} p.floor         壳地板
 * @param {Record<string,string>} [p.tags] npm dist-tags
 * @param {Record<string,number>} [p.attempts] 每个版本的连续失败次数
 * @param {number} [p.failoverAfter] 连续失败多少次后跳过该版本（默认 3）
 * @returns {{target: string|null, channel: string|null, reason: string, from?: object, exhausted?: object[]}}
 */
export function chooseTarget({ target = null, channel = null, floor, tags = {}, attempts = {}, failoverAfter = 3 }) {
  const candidates = [['alpha', tags.alpha], ['next', tags.next], ['latest', tags.latest]]
    .filter(([, v]) => typeof v === 'string' && v.length > 0)
    .filter(([, v]) => cmpVersion(v, floor) > 0)
    .sort((a, b) => cmpVersion(b[1], a[1]))
  if (candidates.length === 0) return { target: null, channel: null, reason: 'none-above-floor' }
  const available = candidates.find(([, v]) => (Number(attempts[v]) || 0) < failoverAfter)
  if (!available) {
    return {
      target: null,
      channel: null,
      reason: 'all-exhausted',
      exhausted: candidates.map(([c, v]) => ({ channel: c, version: v, attempts: Number(attempts[v]) || 0 })),
    }
  }
  if (!target) return { target: available[1], channel: available[0], reason: 'pick' }
  if (available[1] !== target) {
    return { target: available[1], channel: available[0], reason: 'fallback', from: { target, channel } }
  }
  return { target, channel, reason: 'keep' }
}