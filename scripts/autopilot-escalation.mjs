#!/usr/bin/env node
// scripts/autopilot-escalation.mjs — 值班 agent 用的诊断请求操作台。
//
// 协议（docs/2026-11-28-autopilot-agent-escalation.md）：
//   1. `list` 看有没有 pending；
//   2. `show <target>` 拿现场；
//   3. 诊断/修复后 `finish <target> --outcome pr-opened|blocked|none [--pr N] [--note …]`；
//   4. finish 把请求从 pending/ 移到 handled/（带 finishedAt），autopilot 在冷却期内不会重复派。
//
// 只读写 <state-dir>/autopilot-escalations/，不联网、不碰仓库。

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { escalationPaths, listPending } from './lib/escalation.mjs'

const argv = process.argv.slice(2)
const stateDirArg = (() => {
  const i = argv.indexOf('--state-dir')
  if (i >= 0) return argv.splice(i, 2)[1]
  const eq = argv.find((a) => a.startsWith('--state-dir='))
  if (eq) { argv.splice(argv.indexOf(eq), 1); return eq.slice('--state-dir='.length) }
  return null
})()
const STATE_DIR = resolve(stateDirArg ?? process.env.DSH_STATE_DIR ?? join(homedir(), '.dsh'))
const cmd = argv[0]
const die = (msg) => { console.error(msg); process.exit(2) }
const safe = (s) => String(s).replace(/[^0-9A-Za-z._-]/g, '_')

if (!cmd || cmd === '--help' || cmd === '-h') {
  console.log('usage: node scripts/autopilot-escalation.mjs <list|show|finish|dir> [args] [--state-dir <dir>]')
  console.log('  list                          列出 pending 请求（JSON）')
  console.log('  show <target>                 打印一条请求的完整现场')
  console.log('  finish <target> --outcome <s> [--pr <n>] [--note <text>]')
  process.exit(cmd ? 0 : 2)
}

if (cmd === 'dir') {
  console.log(escalationPaths(STATE_DIR).root)
} else if (cmd === 'list') {
  const items = listPending(STATE_DIR)
  console.log(JSON.stringify(items, null, 1))
  if (!items.length) process.exit(0)
} else if (cmd === 'show') {
  const target = argv[1]
  if (!target) die('show 需要 <target>')
  const { pending } = escalationPaths(STATE_DIR)
  const file = join(pending, `${safe(target)}.json`)
  if (!existsSync(file)) die(`没有 pending 请求：${file}`)
  console.log(readFileSync(file, 'utf8'))
} else if (cmd === 'finish') {
  const target = argv[1]
  if (!target) die('finish 需要 <target>')
  const val = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : null }
  const outcome = val('--outcome')
  if (!outcome) die('finish 需要 --outcome pr-opened|blocked|none')
  const { pending, handled } = escalationPaths(STATE_DIR)
  const file = join(pending, `${safe(target)}.json`)
  if (!existsSync(file)) die(`没有 pending 请求：${file}`)
  const payload = JSON.parse(readFileSync(file, 'utf8'))
  mkdirSync(handled, { recursive: true })
  const out = {
    ...payload,
    status: 'handled',
    outcome,
    pr: val('--pr') ? Number(val('--pr')) : null,
    note: val('--note') ? String(val('--note')).slice(0, 2000) : null,
    finishedAt: new Date().toISOString(),
  }
  const dest = join(handled, `${safe(target)}-${Date.now()}.json`)
  writeFileSync(dest, JSON.stringify(out, null, 1) + '\n')
  renameSync(file, `${file}.consumed`)
  // 留下 consumed 文件作为审计痕迹，再删掉 pending 原名（避免 list 再次列出）。
  const fs = await import('node:fs')
  fs.rmSync(`${file}.consumed`, { force: true })
  console.log(JSON.stringify({ moved: dest, outcome, pr: out.pr }))
} else {
  die(`未知子命令 ${cmd}（list|show|finish|dir）`)
}