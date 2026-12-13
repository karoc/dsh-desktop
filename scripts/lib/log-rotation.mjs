// 追加型日志的体积上界：按大小轮转、保留有界备份（manager.log 的第一个使用者）。
//
// 为什么单独成模块：manager 的 log() 是所有日志的唯一落盘点（dsh 子进程的
// stdout/stderr 也从这里过），它有两项互相冲突的要求：
//   ① 磁盘占用有界 —— 没有轮转时 manager.log 只增不减；历史事故（reports 1381MB、
//      manager.log 数百 MB）都是同一形态，磁盘写满后写入会连锁失败；
//   ② 记录不能因为轮转而丢 —— 日志是“服务已经出问题”时的唯一现场，轮转只是清理。
//      任何 stat/删除/rename/追加失败都必须 fail-open（继续写 / 不抛异常），
//      绝不能反过来打断 manager。
// 纯规划（shouldRotate / planRotation）与真正落盘（applyRotation / appendWithRotation）
// 分开：规划是纯函数，可以在临时目录里逐条断言；落盘只做“照单执行”。
//
// 轮转语义（keep = 备份份数；keep=1 ⇒ 当前 + .1）：
//   - 触发条件：当前大小 + 本次要写入的字节数 > maxBytes。正常单行日志下当前文件
//     **不超过**上限；单行本身超上限时先轮转再写，那一行可以超（不为上限截断证据）。
//   - 备份从旧到新：索引 keep 的一份被丢弃，.i 后移到 .i+1，当前文件改名为 .1。
//   - 目标已存在时先删（Windows 的 rename 不覆盖已存在目标）。
//   - 比 keep 更老的备份（历史策略从 2 变 1 时留下的 .2/.3）一并清掉，否则“有界”只是名义上的。
//   - 文件不存在（或不是普通文件）时不轮转：没有内容可转，别把既有备份误删。
//
// 可失败证明：scripts/test-log-rotation.mjs 用真源 --self-test-log-rotation 证明接线与逐条语义，
// 再在临时副本上注入变异（禁用轮转 / 忽略上限 / 丢弃备份后移 / 轮转抛错）—— 每个变异必须让它变红。
import { appendFileSync, existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/**
 * 当前文件 + 本次写入是否越过上限。`maxBytes <= 0` / 非有限值 = 关闭轮转（显式用作负向对照）。
 * 没有可轮转的内容（size 为 0，比如文件刚被删除）时返回 false。
 */
export function shouldRotate({ size, incomingBytes = 0, maxBytes }) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return false
  const current = Number.isFinite(size) && size > 0 ? size : 0
  const incoming = Number.isFinite(incomingBytes) && incomingBytes > 0 ? incomingBytes : 0
  return current > 0 && current + incoming > maxBytes
}

/** 第 index 份备份的路径（`manager.log.1`）。 */
export function backupPath(logPath, index) {
  return `${logPath}.${index}`
}

/**
 * 纯规划：轮转一次要删哪些、按什么顺序改名（不碰文件系统）。
 * `keep` 按至少 1 份处理 —— “保留几份”不交给调用方决定（0 份等于没有轮转）。
 */
export function planRotation(logPath, keep) {
  const backups = Math.max(1, Math.trunc(Number(keep) || 0))
  const remove = [backupPath(logPath, backups)]
  const renames = []
  for (let index = backups - 1; index >= 1; index -= 1) {
    renames.push({ from: backupPath(logPath, index), to: backupPath(logPath, index + 1) })
  }
  renames.push({ from: logPath, to: backupPath(logPath, 1) })
  return { remove, renames }
}

/**
 * 照单执行轮转。失败会抛出（由 appendWithRotation 捕获成 fail-open），
 * 不在半途假装成功：调用方要么看到完整轮转、要么看到错误。
 * `ops` 只给单测注入失败用（默认就是 node:fs）。
 */
export function applyRotation(logPath, keep, ops = {}) {
  const { readdir = readdirSync, rm = rmSync, rename = renameSync, exists = existsSync } = ops
  const backups = Math.max(1, Math.trunc(Number(keep) || 0))
  const dir = dirname(logPath)
  const base = basename(logPath)
  const plan = planRotation(logPath, backups)
  // 先清掉比 keep 更老的备份（.2/.3 …）：历史策略调小备份数后，“有界”必须真的成立。
  let entries = []
  try {
    entries = readdir(dir)
  } catch {
    // fail-open-ok: 目录读不到 ⇒ 没有可清理的旧备份；轮转本身仍要执行（.1 换代不依赖这次枚举）
    entries = []
  }
  for (const name of entries) {
    if (!name.startsWith(`${base}.`)) continue
    const suffix = name.slice(base.length + 1)
    if (!/^\d+$/.test(suffix)) continue
    if (Number(suffix) > backups) rm(join(dir, name), { force: true })
  }
  for (const target of plan.remove) {
    if (exists(target)) rm(target, { force: true })
  }
  for (const { from, to } of plan.renames) {
    // Windows 上 rename 不覆盖已存在目标；目标刚被上面删除，这里再兜一次。
    if (exists(to)) rm(to, { force: true })
    if (!exists(from)) continue
    rename(from, to)
  }
}

/**
 * 追加一行（带轮转）。**永不抛异常**：轮转/追加错误只进返回值，调用方按需上报。
 * 返回 { rotated, sizeBefore, error }；error 为字符串（无错误时 undefined）。
 */
export function appendWithRotation(logPath, text, { maxBytes, keep = 1 } = {}) {
  const line = String(text ?? '')
  let size = 0
  let regular = false
  try {
    const info = statSync(logPath)
    size = info.size
    regular = info.isFile()
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      // 日志写入优先于体积管理：stat 失败（权限等）仍然追加，问题如实进返回值。
      return appendNow(logPath, line, { rotated: false, sizeBefore: 0, error: errorText(err) })
    }
  }
  let rotated = false
  let error
  if (regular && shouldRotate({ size, incomingBytes: Buffer.byteLength(line), maxBytes })) {
    try {
      applyRotation(logPath, keep)
      rotated = true
    } catch (err) {
      // fail-open：轮转失败时继续追加到原文件（下次写入会再试），不丢这一行。
      error = errorText(err)
    }
  }
  return appendNow(logPath, line, { rotated, sizeBefore: size, error })
}

function appendNow(logPath, line, outcome) {
  try {
    appendFileSync(logPath, line)
  } catch (err) {
    if (outcome.error === undefined) outcome.error = errorText(err)
  }
  return outcome
}

function errorText(err) {
  return String(err?.code ?? err?.message ?? err)
}
