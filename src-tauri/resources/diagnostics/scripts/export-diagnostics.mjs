#!/usr/bin/env node
// DSH Desktop 支持诊断包（P1 第一批）：默认**预览**；只有显式 --consent 才写本地 zip；永不联网/上传。
//
// 为什么需要：用户报障时没有可共享的最小证据集，只能靠截图/口述；而完整日志可能带
// bearer token（dsh web 启动 URL 的 ?token=）、cookie、authorization 头、绝对用户路径。
// 本工具把"可共享的最小证据"做成**用户可先看清单、再逐次同意、只落本地**的 zip。
//
// 隐私负向保证（任何一条被破坏，scripts/test-export-diagnostics.mjs 的负向对照必须变红）：
//   1. 不读会话/prompt/response：只读固定白名单文件；dsh-home/sessions、storages 从不进入输入；
//   2. 不读凭据内容：settings.yaml / .credentials.yaml 只 stat 存在性与大小，从不读内容；
//   3. proxy.json 只输出 enabled/protocol/host 是否配置/条目数；host/username 仅用于把日志里
//      出现的值替换掉，password 不进入任何输出；
//   4. 日志与所有文本先脱敏（URL 查询凭据、authorization/cookie 头、已知 token 形状、
//      Windows/POSIX 绝对用户路径、真实用户名/主机名、邮箱、proxy host/username）；
//   5. 写盘前再过一道 leak gate：任何一条脱敏规则失效 ⇒ 拒绝生成（exit 3），绝不带密写出；
//   6. 无网络代码：自检对自身源码做静态扫描（scripts/test-export-diagnostics.mjs 再验一遍）；
//   7. 预览（默认）不读日志内容、不创建任何文件；
//   8. 不覆盖已有文件（O_EXCL 语义），zip 权限 0600。
//
// 用法见 USAGE；退出码：0 成功/预览，1 内部错误，2 用法/拒绝（no-consent 不写盘），3 leak gate 拒绝。

import { execFileSync } from 'node:child_process'
import { chmodSync, closeSync, existsSync, fstatSync, openSync, readFileSync, readdirSync, readSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { arch as osArch, homedir, hostname, platform as osPlatform, release as osRelease, userInfo, version as osVersion } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deflateRawSync } from 'node:zlib'

export const TOOL_NAME = 'dsh-desktop-support-diagnostics'
export const TOOL_VERSION = '1.0.0'
export const FORMAT_VERSION = 1
export const DEFAULT_TAIL_LINES = 200
export const MAX_TAIL_LINES = 2000
export const MAX_LOG_BYTES = 512 * 1024
export const MAX_LINE_CHARS = 2000
export const MAX_JSON_BYTES = 256 * 1024
export const DEFAULT_PROFILE = 'web'
export const DEFAULT_OUT_PREFIX = 'dsh-support-'

export const EXIT_OK = 0
export const EXIT_INTERNAL = 1
export const EXIT_USAGE = 2
export const EXIT_LEAK = 3

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const EXCLUDED_BY_DESIGN = [
  'session transcripts, prompts and model responses (dsh-home/sessions, dsh-home/storages)',
  'contents of settings.yaml and .credentials.yaml (only presence and byte size are recorded)',
  'proxy credentials and proxy hostnames (config summary keeps only enabled/protocol/counts; known values are replaced in logs)',
  'cookies and authorization headers (redacted in every text entry)',
  'absolute user paths, user names and host name (redacted in every text entry)',
  'hang dump / crash report contents (only file names and sizes are listed)',
  'rotated log contents (only file names and sizes are listed)',
  'environment variable values (only two DSH_DESKTOP_* booleans are summarized)',
]

export const USAGE = [
  'DSH Desktop support diagnostics (local only, never uploads)',
  '',
  'Default is a PREVIEW: it lists what would be included and writes NOTHING.',
  'Add --consent to actually create the local zip.',
  '',
  'Usage: node scripts/export-diagnostics.mjs [options]',
  '',
  '  --consent             Explicit consent for THIS run; required to write the zip.',
  '  --out <file>          Output path (default: ./dsh-support-<timestamp>.zip). Never overwrites.',
  '  --lines <n>           Manager log tail lines (default 200, clamped to 2000).',
  '  --no-logs             Exclude the manager log tail entirely (stricter privacy).',
  '  --runtime-dir <dir>   Override the runtime directory (default: platform app-data).',
  '  --resource-dir <dir>  Override the resources directory (default: <repo>/src-tauri/resources).',
  '  --json                Machine-readable summary on stdout (no sensitive values).',
  '  --self-test           Run the built-in pure-function checks (no files read/written).',
  '  -h, --help            Show this help.',
  '',
  'Exit codes: 0 ok/preview, 1 internal error, 2 usage or overwrite refusal, 3 leak gate refused.',
].join('\n')

export class DiagnosticsUsageError extends Error {
  constructor(message) {
    super(message)
    this.name = 'DiagnosticsUsageError'
  }
}

export class DiagnosticsLeakError extends Error {
  constructor(problems) {
    const rules = [...new Set(problems.flatMap((p) => p.rules))].join(', ')
    super('refusing to write the bundle: sensitive patterns remain (' + rules + ')')
    this.name = 'DiagnosticsLeakError'
    // 只保留条目名 + 规则名：**不保留命中的明文**，避免拒绝信息本身泄露。
    this.problems = problems
  }
}

// ── redaction ─────────────────────────────────────────────────────────────
// 规则顺序有意义：先具体（AppData 前缀）再泛化（用户目录、任意盘符路径）。
const SECRET_RULES = [
  { name: 'url-secret', re: /([?&](?:token|access_token|refresh_token|id_token|api[_-]?key|apikey|key|secret|password|passwd|pwd|auth|authorization|cookie|session|sessionid|sid|sig|signature)=)([^&\s"'<>]+)/gi, replace: (m, prefix) => prefix + '[REDACTED]' },
  { name: 'url-userinfo', re: /(\/\/[^\/\s@]+)@/g, replace: (m, prefix) => prefix + '[REDACTED]@' },
  { name: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replace: () => '[REDACTED-EMAIL]' },
  { name: 'authorization-header', re: /(\b(?:proxy-authorization|authorization)[ \t]*:[ \t]*)(.+)$/gim, replace: (m, prefix) => prefix + '[REDACTED]' },
  { name: 'cookie-header', re: /(\b(?:set-cookie|cookie)[ \t]*:[ \t]*)(.+)$/gim, replace: (m, prefix) => prefix + '[REDACTED]' },
  { name: 'api-key-header', re: /(\b(?:x-api-key|api-key|x-auth-token|x-access-token)[ \t]*:[ \t]*)(.+)$/gim, replace: (m, prefix) => prefix + '[REDACTED]' },
  { name: 'bearer', re: /\b(Bearer[ \t]+)[A-Za-z0-9._~+\/=-]{8,}/gi, replace: (m, prefix) => prefix + '[REDACTED]' },
  { name: 'basic', re: /\b(Basic[ \t]+)[A-Za-z0-9+\/=]{8,}/gi, replace: (m, prefix) => prefix + '[REDACTED]' },
  { name: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, replace: () => '[REDACTED]' },
  { name: 'sk-token', re: /\bsk-[A-Za-z0-9_-]{16,}/g, replace: () => '[REDACTED]' },
  { name: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, replace: () => '[REDACTED]' },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, replace: () => '[REDACTED]' },
  { name: 'key-value-secret', re: /\b(password|passwd|secret|token|api[_-]?key|authorization)[ \t]*[:=][ \t]*(?!\[REDACTED\])(?:"[^"]*"|'[^']*'|[^\s,;"'<>]+)/gi, replace: (m, key) => key + '=[REDACTED]' },
]

const PATH_RULES = [
  { name: 'win-local-appdata', re: /\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'<>]+[\\/]+AppData[\\/]+Local\b/gi, replace: () => '%LOCALAPPDATA%' },
  { name: 'win-roaming-appdata', re: /\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'<>]+[\\/]+AppData[\\/]+Roaming\b/gi, replace: () => '%APPDATA%' },
  { name: 'win-user-profile', re: /\b[A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+[^\\/\s"'<>]+/gi, replace: () => '%USERPROFILE%' },
  { name: 'win-users-relative', re: /\b(?:Users|Documents and Settings)\\[^\\\s"'<>\\]+/gi, replace: () => '%USERPROFILE%' },
  { name: 'wsl-user-profile', re: /\/mnt\/[a-z]\/(?:Users|Documents and Settings)\/[^\/\s"'<>]+/gi, replace: () => '%USERPROFILE%' },
  { name: 'posix-var-home', re: /\/var\/home\/[A-Za-z0-9._-]+/g, replace: () => '$HOME' },
  { name: 'posix-home', re: /(?:\/(?:home|Users)\/[A-Za-z0-9._-]+)/g, replace: () => '$HOME' },
  { name: 'posix-root', re: /\/root\b/g, replace: () => '$HOME' },
  { name: 'unc-path', re: /\\\\[^\\\s"'<>]+\\[^\\\s"'<>]+/g, replace: () => '<UNC-PATH>' },
  { name: 'win-absolute', re: /\b[A-Za-z]:[\\/][^\s"'<>|,;)]*/g, replace: () => '<ABS-PATH>' },
]

const GENERIC_IDENTIFIERS = new Set([
  'root', 'admin', 'administrator', 'user', 'users', 'runner', 'node', 'system', 'desktop',
  'windows', 'localhost', 'ubuntu', 'debian', 'fedora', 'cloud', 'guest', 'default',
])

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function applyRule(text, counts, rule) {
  const re = new RegExp(rule.re.source, rule.re.flags)
  let hits = 0
  const next = text.replace(re, (...args) => {
    hits += 1
    return rule.replace(...args)
  })
  if (hits > 0) counts[rule.name] = (counts[rule.name] ?? 0) + hits
  return next
}

function applyRules(input, options) {
  let text = input
  const counts = {}
  for (const rule of SECRET_RULES) text = applyRule(text, counts, rule)
  for (const rule of PATH_RULES) text = applyRule(text, counts, rule)
  const identifiers = Array.isArray(options.identifiers) ? options.identifiers : []
  for (const id of identifiers) {
    if (!id || typeof id.value !== 'string' || id.value.length < 3) continue
    text = applyRule(text, counts, {
      name: id.kind || 'identifier',
      re: new RegExp('\\b' + escapeRegExp(id.value) + '\\b', 'gi'),
      replace: () => id.token || '<redacted>',
    })
  }
  return { text, counts }
}

/** 把一段文本里的凭据/绝对路径/真实用户名与主机名替换掉。纯函数。 */
export function redactText(input, options = {}) {
  const { text, counts } = applyRules(String(input ?? ''), options)
  return { text, counts }
}

/** 只从 proxy.json 取"出现在日志里也应替换"的值：upstream.host / upstream.username。 */
function proxyLogIdentifiers(runtimeDir) {
  const doc = readJsonBounded(join(runtimeDir, 'proxy.json'))
  const upstream = doc && doc.upstream && typeof doc.upstream === 'object' ? doc.upstream : null
  if (!upstream) return []
  const out = []
  for (const pair of [['host', 'proxy-host'], ['username', 'proxy-user']]) {
    const key = pair[0]
    const kind = pair[1]
    const value = upstream[key]
    if (typeof value !== 'string' || value.length < 3) continue
    const low = value.toLowerCase()
    if (GENERIC_IDENTIFIERS.has(low) || ['127.0.0.1', '::1', 'localhost', '0.0.0.0'].includes(low)) continue
    out.push({ value, token: '<' + kind + '>', kind })
  }
  return out.sort((a, b) => b.value.length - a.value.length)
}

function defaultIdentifiers() {
  const ids = []
  try {
    const name = userInfo().username
    if (name && name.length >= 3 && !GENERIC_IDENTIFIERS.has(name.toLowerCase())) {
      ids.push({ value: name, token: '<user>', kind: 'user-name' })
    }
  } catch { /* userInfo can fail in exotic environments; identifiers are best effort */ }
  try {
    const name = hostname()
    if (name && name.length >= 3 && !GENERIC_IDENTIFIERS.has(name.toLowerCase())) {
      ids.push({ value: name, token: '<host>', kind: 'host-name' })
    }
  } catch { /* hostname is best effort */ }
  return ids.sort((a, b) => b.value.length - a.value.length)
}

// ── leak gate ─────────────────────────────────────────────────────────────
// 与 redaction 是**两套实现**：redaction 写规则，gate 独立判断"成品是否仍像含密"。
// 任何一条 redaction 规则被改坏，gate 会在写盘前拒绝（exit 3），而不是带着秘密写出。
const LEAK_RULES = [
  ['url-secret', /[?&](?:token|access_token|refresh_token|id_token|api[_-]?key|apikey|key|secret|password|passwd|pwd|auth|authorization|cookie|session|sessionid|sid|sig|signature)=(?!\[REDACTED\])[^&\s"'<>]+/i],
  ['authorization-header', /\b(?:proxy-authorization|authorization)[ \t]*:[ \t]*(?!\[REDACTED\])[^\s]/i],
  ['cookie-header', /\b(?:set-cookie|cookie)[ \t]*:[ \t]*(?!\[REDACTED\])[^\s]/i],
  ['api-key-header', /\b(?:x-api-key|api-key|x-auth-token|x-access-token)[ \t]*:[ \t]*(?!\[REDACTED\])[^\s]/i],
  ['bearer', /\bBearer[ \t]+(?!\[REDACTED\])[A-Za-z0-9._~+\/=-]{8,}/i],
  ['basic', /\bBasic[ \t]+(?!\[REDACTED\])[A-Za-z0-9+\/=]{8,}/i],
  ['known-token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,})\b/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/],
  ['email', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/],
  ['win-user-path', /\b[A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+[^\\/\s"'<>]+/i],
  ['win-users-relative', /\b(?:Users|Documents and Settings)\\[^\\\s"'<>\\]+/i],
  ['posix-home', /\/(?:home|Users)\/[A-Za-z0-9._-]+(?:\/|$)/m],
  ['posix-var-home', /\/var\/home\/[A-Za-z0-9._-]+(?:\/|$)/m],
  ['posix-root', /\/root(?:\/|$)/m],
  ['unc-path', /\\\\[^\\\s"'<>]+\\/],
  ['win-absolute', /\b[A-Za-z]:[\\/][^\s"'<>|,;)]*/],
]

/** 返回命中的规则名（不含命中明文）。identifiers 只用于日志类条目。 */
export function findLeaks(text, options = {}) {
  const haystack = String(text ?? '')
  const hits = []
  for (const [name, re] of LEAK_RULES) if (re.test(haystack)) hits.push(name)
  const identifiers = Array.isArray(options.identifiers) ? options.identifiers : []
  for (const id of identifiers) {
    if (!id || typeof id.value !== 'string' || id.value.length < 3) continue
    if (new RegExp('\\b' + escapeRegExp(id.value) + '\\b', 'i').test(haystack)) hits.push(id.kind || 'identifier')
  }
  return [...new Set(hits)]
}

export function assertBundleSafe(entries, options = {}) {
  const problems = []
  for (const entry of entries) {
    const isLog = entry.name.startsWith('logs/')
    const leaks = findLeaks(entry.data.toString('utf8'), { identifiers: isLog ? (options.identifiers ?? []) : [] })
    if (leaks.length > 0) problems.push({ entry: entry.name, rules: leaks })
  }
  if (problems.length > 0) throw new DiagnosticsLeakError(problems)
  return true
}

// ── network-API scan（防"诊断包偷偷联网"） ───────────────────────────────
// 注意：这些 pattern 自身的字面量会出现在源码里，所以会把"会自我命中"的词拆开拼接。
const NETWORK_API_PATTERNS = [
  ['fetch', /\bfetch\s*\(/],
  ['xhr', new RegExp('\\bXML' + 'HttpRequest\\b')],
  ['websocket', new RegExp('\\bWeb' + 'Socket\\b')],
  ['eventsource', new RegExp('\\bEvent' + 'Source\\b')],
  ['node-network-import', /(?:from\s*|require\s*\(\s*)['"](?:node:)?(?:http|https|net|tls|dns|http2|dgram)['"]/],
  ['socket-connect', /\.connect\s*\(/],
  ['http-request', /https?\.request\s*\(/],
  ['http-client-lib', new RegExp('\\b' + 'und' + 'ici' + '\\b')],
]

/** 静态扫描源码里的联网能力；返回命中的规则名数组。 */
export function scanForNetworkApis(source) {
  const text = String(source ?? '')
  const hits = []
  for (const [name, re] of NETWORK_API_PATTERNS) if (re.test(text)) hits.push(name)
  return hits
}
// ── zip（store/deflate，Node 内建 zlib；不依赖外部 zip 命令） ─────────────
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(buffer) {
  let crc = 0xFFFFFFFF
  for (let i = 0; i < buffer.length; i++) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xFF] ^ (crc >>> 8)
  return (crc ^ 0xFFFFFFFF) >>> 0
}

function dosDateTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date()
  const year = Math.min(Math.max(d.getFullYear(), 1980), 2107)
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  }
}

/** 最小 ZIP writer：UTF-8 文件名、每项 store 或 deflate（取更小者）、Unix 0600 外部属性。 */
export function buildZip(entries, options = {}) {
  const now = options.now ?? new Date()
  const { time, date } = dosDateTime(now)
  const localChunks = []
  const centralChunks = []
  let offset = 0
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8')
    const name = Buffer.from(String(entry.name), 'utf8')
    const crc = crc32(data)
    let method = 0
    let payload = data
    try {
      const packed = deflateRawSync(data)
      if (packed.length < data.length) { method = 8; payload = packed }
    } catch { /* keep store */ }
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034B50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    localChunks.push(local, name, payload)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014B50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE((0o100600 << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    centralChunks.push(central, name)
    offset += 30 + name.length + payload.length
  }
  const centralStart = offset
  const centralSize = centralChunks.reduce((n, b) => n + b.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054B50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(centralStart, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...localChunks, ...centralChunks, end])
}

// ── filesystem helpers ────────────────────────────────────────────────────
function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function safeStat(path) {
  try {
    const st = statSync(path)
    return { present: true, isFile: st.isFile(), isDirectory: st.isDirectory(), bytes: st.isFile() ? st.size : null }
  } catch {
    return { present: false, isFile: false, isDirectory: false, bytes: null }
  }
}

function readJsonBounded(path, maxBytes = MAX_JSON_BYTES) {
  try {
    const st = statSync(path)
    if (!st.isFile() || st.size > maxBytes) return null
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function readFileTail(path, maxBytes) {
  const fd = openSync(path, 'r')
  try {
    const st = fstatSync(fd)
    const start = Math.max(0, st.size - maxBytes)
    const length = st.size - start
    const buffer = Buffer.alloc(length)
    let read = 0
    while (read < length) {
      const n = readSync(fd, buffer, read, length - read, start + read)
      if (n <= 0) break
      read += n
    }
    return { buffer: buffer.subarray(0, read), truncatedFromStart: start > 0, sourceBytes: st.size }
  } finally {
    closeSync(fd)
  }
}

function existsDir(path) {
  if (!path) return false
  try { return statSync(path).isDirectory() } catch { return false }
}

// ── platform defaults ─────────────────────────────────────────────────────
export function defaultRuntimeDir(platform = osPlatform(), env = process.env, home = homedir()) {
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming')
    return join(appData, 'dev.dsh.desktop', 'runtime')
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'dev.dsh.desktop', 'runtime')
  }
  const dataHome = env.XDG_DATA_HOME || join(home, '.local', 'share')
  return join(dataHome, 'dev.dsh.desktop', 'runtime')
}

export function defaultResourceDir(rootDir = REPO_ROOT) {
  const candidate = join(rootDir, 'src-tauri', 'resources')
  return existsDir(candidate) ? candidate : null
}

export function defaultOutPath(now = new Date(), cwd = process.cwd()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-')
  return join(cwd, DEFAULT_OUT_PREFIX + stamp + '.zip')
}

function clampLines(value) {
  const n = Number.isInteger(value) ? value : DEFAULT_TAIL_LINES
  return Math.min(Math.max(n, 1), MAX_TAIL_LINES)
}

// ── WebView2（Windows only；best effort，失败不影响其余字段） ──────────────
const WEBVIEW2_CLIENT_GUID = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
const WEBVIEW2_REGISTRY_KEYS = [
  'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\' + WEBVIEW2_CLIENT_GUID,
  'HKLM\\SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\' + WEBVIEW2_CLIENT_GUID,
  'HKCU\\SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\' + WEBVIEW2_CLIENT_GUID,
]

export function parseWebView2Registry(output) {
  const match = /(?:^|\r?\n)[ \t]*pv[ \t]+REG_SZ[ \t]+([0-9]+(?:\.[0-9]+){1,3})[ \t]*(?:\r?\n|$)/i.exec(String(output ?? ''))
  return match ? match[1] : null
}

function compareDotVersions(a, b) {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

export function pickWebView2DirectoryVersion(names) {
  const versions = (names ?? []).filter((name) => /^[0-9]+(?:\.[0-9]+){1,3}$/.test(String(name)))
  versions.sort(compareDotVersions)
  return versions.length > 0 ? versions[versions.length - 1] : null
}

function defaultRegQuery(key) {
  try {
    return execFileSync('reg', ['query', key, '/v', 'pv'], {
      encoding: 'utf8', timeout: 2000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return null
  }
}

function defaultListDir(path) {
  try { return readdirSync(path) } catch { return [] }
}

function webView2DirCandidates(env) {
  const roots = [
    env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA,
    'C:\\Program Files (x86)', 'C:\\Program Files',
  ].filter(Boolean)
  return [...new Set(roots.map((root) => join(root, 'Microsoft', 'EdgeWebView', 'Application')))]
}

export function detectWebView2(options = {}) {
  const platform = options.platform ?? osPlatform()
  if (platform !== 'win32') return { detected: false, reason: 'not-a-windows-host' }
  const env = options.env ?? process.env
  const regQuery = options.regQuery ?? defaultRegQuery
  for (const key of WEBVIEW2_REGISTRY_KEYS) {
    const version = parseWebView2Registry(regQuery(key))
    if (version) return { detected: true, version, source: 'registry' }
  }
  const listDir = options.listDir ?? defaultListDir
  const names = []
  for (const dir of webView2DirCandidates(env)) names.push(...listDir(dir))
  const version = pickWebView2DirectoryVersion(names)
  if (version) return { detected: true, version, source: 'install-directory' }
  return { detected: false, reason: 'not-found' }
}
// ── data collection ───────────────────────────────────────────────────────
function readShellVersion(rootDir) {
  const doc = readJsonBounded(join(rootDir, 'package.json'))
  const version = doc && typeof doc.version === 'string' ? doc.version : null
  return version && /^[0-9A-Za-z.+-]{1,64}$/.test(version) ? version : null
}

function detectDsh(runtimeDir) {
  const base = join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh')
  const pkgPath = join(base, 'package.json')
  const doc = readJsonBounded(pkgPath)
  return {
    present: existsSync(pkgPath),
    version: doc && typeof doc.version === 'string' && /^[0-9A-Za-z.+-]{1,64}$/.test(doc.version) ? doc.version : null,
    entryOk: existsSync(join(base, 'lib', 'bin.js')),
  }
}

function detectDistro() {
  try {
    const text = readFileSync('/etc/os-release', 'utf8')
    const match = /^PRETTY_NAME="?([^"\r\n]+)"?/m.exec(text)
    return match ? match[1].slice(0, 120) : null
  } catch {
    return null
  }
}

function embeddedNodePath(resourceDir, platform = osPlatform(), arch = osArch()) {
  if (!resourceDir) return null
  return join(resourceDir, 'node', platform + '-' + arch, platform === 'win32' ? 'node.exe' : 'node')
}

function renderVersions({ rootDir, runtimeDir, resourceDir, platform, env }) {
  const embedded = embeddedNodePath(resourceDir, platform)
  return {
    shell: { version: readShellVersion(rootDir), source: 'package.json' },
    dsh: detectDsh(runtimeDir),
    node: { version: process.version, embedded: { present: Boolean(embedded && existsSync(embedded)) } },
    webview2: detectWebView2({ platform, env }),
    profile: DEFAULT_PROFILE,
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
  }
}

function renderOs() {
  return {
    platform: osPlatform(),
    arch: osArch(),
    release: osRelease(),
    version: osVersion(),
    distro: detectDistro(),
  }
}

function sanitizeId(value) {
  const text = String(value ?? '')
  return text.length > 0 && text.length <= 128 && /^[@A-Za-z0-9._/-]+$/.test(text) ? text : null
}

function summarizeProxy(runtimeDir) {
  const path = join(runtimeDir, 'proxy.json')
  const doc = readJsonBounded(path)
  if (!doc) return { present: existsSync(path), valid: false }
  const upstream = doc.upstream && typeof doc.upstream === 'object' ? doc.upstream : {}
  const rawProtocol = String(upstream.protocol ?? 'http').toLowerCase()
  return {
    present: true,
    valid: true,
    enabled: upstream.enabled === true,
    protocol: ['http', 'https', 'socks5'].includes(rawProtocol) ? rawProtocol : 'unknown',
    hostConfigured: Boolean(upstream.host),
    proxiedHostCount: Array.isArray(doc.proxiedHosts) ? doc.proxiedHosts.length : 0,
    knownHostCount: Array.isArray(doc.knownHosts) ? doc.knownHosts.length : 0,
  }
}

function summarizeDshJson(runtimeDir) {
  const path = join(runtimeDir, 'dsh.json')
  const doc = readJsonBounded(path)
  if (!doc) return { present: existsSync(path), valid: false }
  const preinstalled = {}
  if (doc.preinstalledVersions && typeof doc.preinstalledVersions === 'object') {
    for (const [name, version] of Object.entries(doc.preinstalledVersions).slice(0, 50)) {
      const key = sanitizeId(name)
      const val = sanitizeId(version)
      if (key && val) preinstalled[key] = val
    }
  }
  const quarantined = [];
  if (Array.isArray(doc.quarantinedPatchPlugins)) {
    for (const item of doc.quarantinedPatchPlugins.slice(0, 20)) {
      const name = sanitizeId(item && item.name)
      if (name) quarantined.push(name)
    }
  }
  return { present: true, valid: true, devMode: doc.devMode === true, preinstalledVersions: preinstalled, quarantinedPatchPlugins: quarantined }
}

function summarizeProfile(runtimeDir) {
  const path = join(runtimeDir, 'dsh-home', 'profiles', 'web', 'package.json')
  const doc = readJsonBounded(path)
  if (!doc) return { present: existsSync(path), valid: false }
  const bundles = []
  const rawBundles = doc.dsh && doc.dsh.profile && Array.isArray(doc.dsh.profile.bundles) ? doc.dsh.profile.bundles : []
  for (const item of rawBundles.slice(0, 50)) {
    const name = sanitizeId(item)
    if (name) bundles.push(name)
  }
  const dependencies = {}
  if (doc.dependencies && typeof doc.dependencies === 'object') {
    for (const [name, version] of Object.entries(doc.dependencies).slice(0, 100)) {
      const key = sanitizeId(name)
      const val = sanitizeId(version)
      if (key && val) dependencies[key] = val
    }
  }
  return { present: true, valid: true, name: sanitizeId(doc.name), bundles, dependencies }
}

function summarizeRegistry(env) {
  const raw = env.DSH_DESKTOP_REGISTRY
  if (!raw) return { configured: false, origin: 'https://registry.npmjs.org/', isDefault: true }
  try {
    const url = new URL(String(raw))
    return { configured: true, origin: url.protocol + '//' + url.host, isDefault: false }
  } catch {
    return { configured: true, origin: '<invalid>', isDefault: false }
  }
}

function presenceList({ runtimeDir, resourceDir }) {
  const entries = [
    ['runtime/proxy.json', join(runtimeDir, 'proxy.json'), 'file'],
    ['runtime/dsh.json', join(runtimeDir, 'dsh.json'), 'file'],
    ['runtime/manager.log', join(runtimeDir, 'manager.log'), 'file'],
    ['runtime/dsh-home/settings.yaml', join(runtimeDir, 'dsh-home', 'settings.yaml'), 'file'],
    ['runtime/dsh-home/.credentials.yaml', join(runtimeDir, 'dsh-home', '.credentials.yaml'), 'file'],
    ['runtime/dsh-home/profiles/web/package.json', join(runtimeDir, 'dsh-home', 'profiles', 'web', 'package.json'), 'file'],
    ['runtime/dsh-home/profiles/web/cordis.patch.yml', join(runtimeDir, 'dsh-home', 'profiles', 'web', 'cordis.patch.yml'), 'file'],
    ['runtime/dsh-home/profiles/web/cordis.yml', join(runtimeDir, 'dsh-home', 'profiles', 'web', 'cordis.yml'), 'file'],
    ['runtime/node_modules/@deepseek-ai/dsh/package.json', join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'file'],
  ]
  if (resourceDir) {
    entries.push(
      ['resources/manager/server-manager.mjs', join(resourceDir, 'manager', 'server-manager.mjs'), 'file'],
      ['resources/patch/dsh-desktop.patch.yml', join(resourceDir, 'patch', 'dsh-desktop.patch.yml'), 'file'],
      ['resources/preinstalled', join(resourceDir, 'preinstalled'), 'dir'],
    )
  }
  return entries.map(([label, path, type]) => {
    const st = safeStat(path)
    const present = type === 'dir' ? st.isDirectory : st.isFile
    return { path: label, type, present, bytes: present && type === 'file' ? st.bytes : null }
  })
}

function listReports(runtimeDir) {
  const dir = join(runtimeDir, 'reports')
  let names = []
  try {
    names = readdirSync(dir).filter((name) => /\.(dmp|json|txt|log)$/i.test(name))
  } catch {
    return { present: existsDir(dir), total: 0, listed: [] }
  }
  names.sort().reverse()
  const listed = []
  for (const name of names.slice(0, 20)) {
    const st = safeStat(join(dir, name))
    if (st.isFile) listed.push({ name: name.slice(0, 160), bytes: st.bytes })
  }
  return { present: true, total: names.length, listed }
}

function listRotatedLogs(runtimeDir) {
  let names = []
  try {
    names = readdirSync(runtimeDir).filter((name) => /^manager\.log\.[0-9]+$/.test(name))
  } catch {
    return []
  }
  names.sort()
  const listed = []
  for (const name of names.slice(0, 10)) {
    const st = safeStat(join(runtimeDir, name))
    if (st.isFile) listed.push({ name, bytes: st.bytes })
  }
  return listed
}

function renderConfigSummary({ runtimeDir, resourceDir, env }) {
  return {
    profile: DEFAULT_PROFILE,
    runtime: { present: existsDir(runtimeDir) },
    proxy: summarizeProxy(runtimeDir),
    dshJson: summarizeDshJson(runtimeDir),
    profileManifest: summarizeProfile(runtimeDir),
    registry: summarizeRegistry(env),
    envFlags: {
      DSH_DESKTOP_REGISTRY: Boolean(env.DSH_DESKTOP_REGISTRY),
      DSH_DESKTOP_NO_UPDATE: Boolean(env.DSH_DESKTOP_NO_UPDATE),
    },
    files: presenceList({ runtimeDir, resourceDir }),
    reports: listReports(runtimeDir),
    rotatedLogs: listRotatedLogs(runtimeDir),
  }
}

function renderLogTail(logPath, options) {
  const requestedLines = clampLines(options.requestedLines)
  const maxBytes = options.maxBytes ?? MAX_LOG_BYTES
  const maxLineChars = options.maxLineChars ?? MAX_LINE_CHARS
  const now = options.now ?? new Date()
  const tail = readFileTail(logPath, maxBytes)
  let text = tail.buffer.toString('utf8')
  if (tail.truncatedFromStart) {
    const newline = text.indexOf('\n')
    if (newline >= 0) text = text.slice(newline + 1)
  }
  let lines = text.split(/\r?\n/)
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const linesRead = lines.length
  if (lines.length > requestedLines) lines = lines.slice(lines.length - requestedLines)
  let truncatedLines = 0
  lines = lines.map((line) => {
    if (line.length <= maxLineChars) return line
    truncatedLines += 1
    return line.slice(0, maxLineChars) + '...'
  })
  const header = [
    '# DSH Desktop manager.log tail',
    '# generatedAt: ' + now.toISOString(),
    '# source: runtime/manager.log',
    '# requestedLines: ' + requestedLines,
    '# linesIncluded: ' + lines.length,
    '# omittedOlderLines: ' + Math.max(0, linesRead - lines.length) + (tail.truncatedFromStart ? ' (plus a partial line at the byte boundary)' : ''),
  ].join('\n')
  const body = lines.join('\n')
  return {
    text: header + '\n' + (body ? body + '\n' : ''),
    meta: {
      requestedLines,
      linesIncluded: lines.length,
      linesRead,
      truncatedFromStart: tail.truncatedFromStart,
      truncatedLines,
      sourceBytes: tail.sourceBytes,
    },
  }
}

function renderReadme({ now, entryNames }) {
  return [
    'DSH Desktop support bundle',
    '==========================',
    '',
    'Generated: ' + now.toISOString(),
    'Tool: ' + TOOL_NAME + ' v' + TOOL_VERSION,
    'Consent: created only after an explicit --consent on this run.',
    '',
    'What this is',
    '  A small local-only snapshot of DSH Desktop diagnostics: versions, OS facts,',
    '  allowlisted configuration facts, the tail of the manager log, and a manifest.',
    '',
    'Included entries',
    ...entryNames.filter((name) => name !== 'README.txt' && name !== 'manifest.json').map((name) => '  - ' + name),
    '  - manifest.json (inventory, redaction counts, consent record)',
    '',
    'Not included (by design)',
    ...EXCLUDED_BY_DESIGN.map((item) => '  - ' + item),
    '',
    'Redaction',
    '  Credential-shaped values (URL query credentials, authorization and cookie',
    '  headers, known API key shapes, e-mail addresses) are replaced with [REDACTED].',
    '  Absolute user paths are replaced with tokens such as %USERPROFILE% or $HOME; user',
    '  names and',
    '  host names are replaced in log text. A leak gate re-checks every entry before',
    '  the file is written: if a sensitive pattern still matches, no file is created.',
    '',
    'How to share',
    '  This tool does not upload anything and has no network code. Inspect the zip,',
    '  then send it yourself through the support channel you trust (ticket or email).',
    '',
    'Retention',
    '  The zip is yours: keep it only as long as the support case needs, then delete',
    '  it. Do not attach it to a public issue. Support deletes received bundles after',
    '  the case is closed (see docs/privacy/2026-12-06-support-diagnostics.md).',
    '',
  ].join('\n')
}

function limitsJson(plan) {
  return {
    tailLines: plan.tailLines,
    maxTailLines: MAX_TAIL_LINES,
    maxLogBytes: MAX_LOG_BYTES,
    maxLineChars: MAX_LINE_CHARS,
    maxJsonBytes: MAX_JSON_BYTES,
  }
}

// ── plan / build / write ──────────────────────────────────────────────────
export function createPlan(options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? osPlatform()
  const now = options.now ?? new Date()
  const rootDir = options.rootDir ?? REPO_ROOT
  const cwd = options.cwd ?? process.cwd()
  const runtimeDir = options.runtimeDir ?? defaultRuntimeDir(platform, env)
  const resourceDir = options.resourceDir === undefined ? defaultResourceDir(rootDir) : options.resourceDir
  const profile = options.profile ?? DEFAULT_PROFILE
  const tailLines = clampLines(options.tailLines)
  const includeLogs = options.includeLogs !== false
  const runtimePresent = existsDir(runtimeDir)
  const resourcePresent = Boolean(resourceDir) && existsDir(resourceDir)
  const warnings = []
  if (!runtimePresent) warnings.push('runtime directory not found; log tail and config facts are marked missing')
  if (Number(options.requestedTailLines) > MAX_TAIL_LINES) warnings.push('log tail lines clamped to ' + MAX_TAIL_LINES)
  const entries = [
    { name: 'versions.json', kind: 'generated', description: 'shell / dsh / node / WebView2 versions' },
    { name: 'os.json', kind: 'generated', description: 'OS platform, kernel release and distro (no host name)' },
    { name: 'config-summary.json', kind: 'generated', description: 'allowlisted configuration facts; credential contents never read' },
  ]
  if (includeLogs) {
    const logStat = runtimePresent ? safeStat(join(runtimeDir, 'manager.log')) : { isFile: false, bytes: null }
    if (logStat.isFile) {
      entries.push({
        name: 'logs/manager-tail.log',
        kind: 'log',
        description: 'last ' + tailLines + ' lines (max ' + MAX_LOG_BYTES + ' bytes)',
        estimatedBytes: Math.min(logStat.bytes ?? 0, MAX_LOG_BYTES),
      })
    } else {
      warnings.push('manager.log not found; log tail omitted')
    }
  }
  entries.push({ name: 'README.txt', kind: 'generated', description: 'what is included/excluded, redaction and sharing guidance' })
  entries.push({ name: 'manifest.json', kind: 'generated', description: 'inventory, redaction counts and consent record' })
  return { rootDir, runtimeDir, resourceDir, runtimePresent, resourcePresent, profile, tailLines, includeLogs, now, platform, env, entries, warnings, outDefault: defaultOutPath(now, cwd) }
}

export function buildDiagnostics(options = {}) {
  const plan = createPlan(options)
  const now = plan.now
  const identifiers = Array.isArray(options.identifiers) ? options.identifiers : defaultIdentifiers()
  const logIdentifiers = identifiers.concat(proxyLogIdentifiers(plan.runtimeDir))
  const entries = []
  const redaction = {}
  const addEntry = (name, text, useIdentifiers = false) => {
    const { text: clean, counts } = redactText(text, { identifiers: useIdentifiers ? logIdentifiers : [] })
    for (const [rule, hits] of Object.entries(counts)) redaction[rule] = (redaction[rule] ?? 0) + hits
    const data = Buffer.from(clean, 'utf8')
    const entry = { name, data, redactions: counts, sha256: sha256(data) }
    entries.push(entry)
    return entry
  }
  addEntry('versions.json', JSON.stringify(renderVersions({ rootDir: plan.rootDir, runtimeDir: plan.runtimeDir, resourceDir: plan.resourceDir, platform: plan.platform, env: plan.env }), null, 2) + '\n')
  addEntry('os.json', JSON.stringify(renderOs(), null, 2) + '\n')
  addEntry('config-summary.json', JSON.stringify(renderConfigSummary({ runtimeDir: plan.runtimeDir, resourceDir: plan.resourceDir, env: plan.env }), null, 2) + '\n')
  let logTail = null
  if (plan.includeLogs && plan.runtimePresent) {
    const logPath = join(plan.runtimeDir, 'manager.log')
    if (existsSync(logPath)) {
      const rendered = renderLogTail(logPath, { requestedLines: plan.tailLines, now })
      const entry = addEntry('logs/manager-tail.log', rendered.text, true)
      logTail = { ...rendered.meta, bytesIncluded: entry.data.length }
    }
  }
  addEntry('README.txt', renderReadme({ now, entryNames: entries.map((entry) => entry.name) }))
  const manifest = {
    tool: { name: TOOL_NAME, version: TOOL_VERSION, node: process.version },
    format: FORMAT_VERSION,
    generatedAt: now.toISOString(),
    consent: options.consent === true,
    profile: plan.profile,
    sources: {
      runtime: plan.runtimePresent ? 'present' : 'missing',
      resources: plan.resourceDir ? (plan.resourcePresent ? 'present' : 'missing') : 'not-configured',
    },
    entries: entries.map((entry) => ({ name: entry.name, bytes: entry.data.length, sha256: entry.sha256, redactions: entry.redactions })),
    redaction: { rules: redaction, total: Object.values(redaction).reduce((n, hits) => n + hits, 0) },
    logTail,
    limits: limitsJson(plan),
    warnings: plan.warnings,
    excludedByDesign: EXCLUDED_BY_DESIGN,
  }
  addEntry('manifest.json', JSON.stringify(manifest, null, 2) + '\n')
  assertBundleSafe(entries, { identifiers: logIdentifiers })
  return { entries, manifest, plan, redaction }
}

export function writeBundle(entries, outPath, options = {}) {
  const buffer = buildZip(entries, { now: options.now })
  writeFileSync(outPath, buffer, { mode: 0o600, flag: 'wx' })
  try { chmodSync(outPath, 0o600) } catch { /* best effort on filesystems without chmod */ }
  return { bytes: buffer.length, sha256: sha256(buffer) }
}

export function resolveOutPath(outPath, cwd = process.cwd()) {
  const resolved = resolve(cwd, outPath)
  if (existsSync(resolved)) throw new DiagnosticsUsageError('refusing to overwrite an existing file: ' + resolved)
  if (!existsDir(dirname(resolved))) throw new DiagnosticsUsageError('output directory does not exist: ' + dirname(resolved))
  return resolved
}
// ── CLI ───────────────────────────────────────────────────────────────────
export function parseArgs(argv) {
  const args = {
    consent: false,
    out: null,
    lines: DEFAULT_TAIL_LINES,
    noLogs: false,
    json: false,
    selfTest: false,
    help: false,
    runtimeDir: null,
    resourceDir: null,
    linesClamped: false,
    requestedLines: DEFAULT_TAIL_LINES,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--consent') args.consent = true
    else if (arg === '--no-logs') args.noLogs = true
    else if (arg === '--json') args.json = true
    else if (arg === '--self-test') args.selfTest = true
    else if (arg === '--help' || arg === '-h') args.help = true
    else if (arg === '--out' || arg === '--runtime-dir' || arg === '--resource-dir' || arg === '--lines') {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) throw new DiagnosticsUsageError(arg + ' requires a value')
      i += 1
      if (arg === '--out') args.out = value
      else if (arg === '--runtime-dir') args.runtimeDir = value
      else if (arg === '--resource-dir') args.resourceDir = value
      else {
        if (!/^[0-9]+$/.test(value)) throw new DiagnosticsUsageError('--lines must be a positive integer')
        const requested = Number(value)
        if (requested < 1) throw new DiagnosticsUsageError('--lines must be at least 1')
        args.requestedLines = requested
        if (requested > MAX_TAIL_LINES) {
          args.lines = MAX_TAIL_LINES
          args.linesClamped = true
        } else {
          args.lines = requested
        }
      }
    } else {
      throw new DiagnosticsUsageError('unknown option: ' + arg)
    }
  }
  return args
}

function displayPath(path) {
  if (!path) return null
  return redactText(String(path), { identifiers: [] }).text
}

function previewJson(plan, args, cwd) {
  return {
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
    preview: true,
    consent: false,
    out: displayPath(args.out ? resolve(cwd, args.out) : plan.outDefault),
    profile: plan.profile,
    runtime: { present: plan.runtimePresent, path: displayPath(plan.runtimeDir) },
    resources: plan.resourceDir ? { present: plan.resourcePresent, path: displayPath(plan.resourceDir) } : null,
    entries: plan.entries,
    warnings: plan.warnings,
    excludedByDesign: EXCLUDED_BY_DESIGN,
    limits: limitsJson(plan),
  }
}

function printPreview(plan, args, cwd, stdout) {
  const outPath = args.out ? resolve(cwd, args.out) : plan.outDefault
  const lines = [
    'DSH Desktop support bundle — PREVIEW (dry run)',
    'No file has been written. This tool does not upload anything.',
    '',
    'Sources:',
    '  runtime:   ' + plan.runtimeDir + (plan.runtimePresent ? ' (present)' : ' (missing)'),
    '  resources: ' + (plan.resourceDir ? plan.resourceDir + (plan.resourcePresent ? ' (present)' : ' (missing)') : '(not configured)'),
    '',
    'Entries that would be written:',
  ]
  for (const entry of plan.entries) {
    const size = entry.estimatedBytes === undefined ? '' : '~' + entry.estimatedBytes + ' B'
    lines.push('  ' + entry.name.padEnd(26) + size.padEnd(12) + entry.description)
  }
  lines.push('')
  lines.push('Output if you re-run with --consent: ' + outPath)
  if (plan.warnings.length > 0) {
    lines.push('')
    lines.push('Warnings:')
    for (const warning of plan.warnings) lines.push('  - ' + warning)
  }
  lines.push('')
  lines.push('Redaction (applied to every text entry): URL query credentials, authorization and cookie');
  lines.push('headers, known API key shapes, e-mail addresses, absolute user paths, and user/host names in log text.');
  lines.push('A leak gate checks every entry again before writing: if a sensitive pattern survives, no');
  lines.push('file is created and the command exits with code 3.');
  lines.push('')
  lines.push('Excluded by design:')
  for (const item of EXCLUDED_BY_DESIGN) lines.push('  - ' + item)
  lines.push('')
  lines.push('Limits: manager log tail ' + plan.tailLines + ' lines / ' + MAX_LOG_BYTES + ' bytes; each line ' + MAX_LINE_CHARS + ' chars.')
  lines.push('Next step: review the list, then re-run the same command with --consent to write the zip.')
  stdout.write(lines.join('\n') + '\n')
}

function resultJson(result, outPath, written) {
  return {
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
    preview: false,
    consent: true,
    out: displayPath(outPath),
    bytes: written.bytes,
    sha256: written.sha256,
    entries: result.manifest.entries,
    redaction: result.manifest.redaction,
    logTail: result.manifest.logTail,
    warnings: result.manifest.warnings,
    excludedByDesign: EXCLUDED_BY_DESIGN,
  }
}

function printResult(result, outPath, written, stdout) {
  const rules = Object.entries(result.manifest.redaction.rules)
    .map(([rule, hits]) => rule + '=' + hits)
    .join(', ')
  const lines = [
    'DSH Desktop support bundle — WRITTEN (consent granted)',
    'File:    ' + outPath,
    'Size:    ' + written.bytes + ' bytes',
    'SHA-256: ' + written.sha256,
    'Entries: ' + result.manifest.entries.length + ' (' + result.manifest.entries.map((entry) => entry.name).join(', ') + ')',
    'Redaction: ' + result.manifest.redaction.total + ' replacement(s)' + (rules ? ' (' + rules + ')' : ''),
    'Log tail: ' + (result.manifest.logTail ? result.manifest.logTail.linesIncluded + ' line(s) included' : 'excluded'),
    '',
    'Upload: none. Inspect the zip and send it yourself through your support channel.',
    'Retention: delete the zip when the support case is closed.',
  ]
  if (result.manifest.warnings.length > 0) {
    lines.push('')
    lines.push('Warnings:')
    for (const warning of result.manifest.warnings) lines.push('  - ' + warning)
  }
  stdout.write(lines.join('\n') + '\n')
}

export function runCli(argv, context = {}) {
  const env = context.env ?? process.env
  const cwd = context.cwd ?? process.cwd()
  const stdout = context.stdout ?? process.stdout
  const stderr = context.stderr ?? process.stderr
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    if (error instanceof DiagnosticsUsageError) {
      stderr.write('error: ' + error.message + '\n\n' + USAGE + '\n')
      return EXIT_USAGE
    }
    throw error
  }
  if (args.help) {
    stdout.write(USAGE + '\n')
    return EXIT_OK
  }
  if (args.selfTest) return runSelfTest(stdout, stderr) ? EXIT_OK : EXIT_INTERNAL
  const options = {
    rootDir: REPO_ROOT,
    runtimeDir: args.runtimeDir ?? defaultRuntimeDir(osPlatform(), env),
    resourceDir: args.resourceDir ?? defaultResourceDir(REPO_ROOT),
    tailLines: args.lines,
    requestedTailLines: args.requestedLines,
    includeLogs: !args.noLogs,
    now: new Date(),
    env,
    identifiers: defaultIdentifiers(),
    consent: args.consent,
    platform: osPlatform(),
    cwd,
  }
  if (!args.consent) {
    const plan = createPlan(options)
    if (args.json) stdout.write(JSON.stringify(previewJson(plan, args, cwd), null, 2) + '\n')
    else printPreview(plan, args, cwd, stdout)
    return EXIT_OK
  }
  let outPath = null
  try {
    outPath = resolveOutPath(args.out ?? defaultOutPath(options.now, cwd), cwd)
    const result = buildDiagnostics(options)
    const written = writeBundle(result.entries, outPath, { now: options.now })
    if (args.json) stdout.write(JSON.stringify(resultJson(result, outPath, written), null, 2) + '\n')
    else printResult(result, outPath, written, stdout)
    return EXIT_OK
  } catch (error) {
    if (error instanceof DiagnosticsLeakError) {
      stderr.write('REFUSED: ' + error.message + '\n')
      stderr.write('No file was written. Run without --consent to preview instead.\n')
      return EXIT_LEAK
    }
    if (error instanceof DiagnosticsUsageError) {
      stderr.write('error: ' + error.message + '\n')
      return EXIT_USAGE
    }
    stderr.write('error: ' + (error && error.message ? error.message : String(error)) + '\n')
    return EXIT_INTERNAL
  }
}

// ── built-in self-test（不读写用户文件；套件脚本另测夹具与负向对照） ──────
export function runSelfTest(stdout = process.stdout, stderr = process.stderr) {
  let passed = 0
  let failed = 0
  const ensure = (condition, message) => {
    if (!condition) throw new Error(message || 'assertion failed')
  }
  const check = (name, fn) => {
    try {
      fn()
      passed += 1
      stdout.write('  ok   ' + name + '\n')
    } catch (error) {
      failed += 1
      stderr.write('  FAIL ' + name + ': ' + error.message + '\n')
    }
  }
  check('url query credential is redacted', () => {
    const result = redactText('http://127.0.0.1:3080/?token=SECRET-abc123')
    ensure(result.text.includes('token=[REDACTED]'), 'token value not replaced')
    ensure(!result.text.includes('SECRET-abc123'), 'secret still present')
  })
  check('authorization header is redacted', () => {
    const result = redactText('Authorization: Bearer abcdefghijklmnop')
    ensure(result.text.includes('Authorization: [REDACTED]'), 'header not replaced')
    ensure(!result.text.includes('abcdefghijklmnop'), 'bearer value still present')
  })
  check('cookie header is redacted', () => {
    const result = redactText('Cookie: dsh-auth=COOKIESECRET; theme=dark')
    ensure(!result.text.includes('COOKIESECRET'), 'cookie value still present')
  })
  check('email addresses are redacted', () => {
    const result = redactText('contact alice@example.com for details')
    ensure(!result.text.includes('alice@example.com'), 'email survived')
    ensure(result.text.includes('[REDACTED-EMAIL]'), 'email token missing')
    ensure(findLeaks('contact alice@example.com').includes('email'), 'leak gate missed the email')
  })
  check('known token shapes are redacted', () => {
    ensure(!redactText('ghp_ABCDEFGHIJKLMNOPQRSTUVWX').text.includes('ghp_'), 'github token survived')
    ensure(!redactText('sk-abcdefghijklmnopqrstuvwx').text.includes('sk-abcdefghij'), 'sk token survived')
  })
  check('windows local appdata path is tokenized', () => {
    const result = redactText('open C:\\Users\\alice\\AppData\\Local\\Temp\\dsh.log failed')
    ensure(!result.text.includes('alice'), 'user name survived')
    ensure(result.text.includes('%LOCALAPPDATA%'), 'local appdata token missing')
  })
  check('posix home path is tokenized', () => {
    const result = redactText('open /home/alice/.dsh/secret failed')
    ensure(!result.text.includes('alice'), 'user name survived')
    ensure(result.text.includes('$HOME'), 'home token missing')
  })
  check('configured identifiers are redacted', () => {
    const result = redactText('owner=alice', { identifiers: [{ value: 'alice', token: '<user>', kind: 'user-name' }] })
    ensure(result.text === 'owner=<user>', 'identifier not replaced')
  })
  check('leak gate catches authorization headers', () => {
    ensure(findLeaks('Authorization: Bearer abcdefghijklmnop').length > 0, 'missed bearer header')
    ensure(findLeaks('Authorization: [REDACTED]').length === 0, 'false positive on redacted header')
  })
  check('leak gate catches query credentials and raw paths', () => {
    ensure(findLeaks('http://x/?token=SECRET').length > 0, 'missed query credential')
    ensure(findLeaks('http://x/?token=[REDACTED]').length === 0, 'false positive on redacted query')
    ensure(findLeaks('open /home/alice/x').length > 0, 'missed posix home path')
    ensure(findLeaks('open /home/alice').length > 0, 'missed posix home path at end of line')
    ensure(findLeaks('open $HOME/x').length === 0, 'false positive on tokenized home')
    ensure(findLeaks('owner=alice', { identifiers: [{ value: 'alice', kind: 'user-name' }] }).length > 0, 'missed identifier')
  })
  check('assertBundleSafe refuses a leaking bundle', () => {
    const entries = [{ name: 'logs/manager-tail.log', data: Buffer.from('Cookie: dsh-auth=SECRET') }]
    let threw = false
    try { assertBundleSafe(entries) } catch (error) { threw = error instanceof DiagnosticsLeakError }
    ensure(threw, 'leak gate did not throw')
  })
  check('zip writer emits a valid local header', () => {
    const zip = buildZip([{ name: 'a.txt', data: 'hello' }], { now: new Date('2026-12-06T03:04:05Z') })
    ensure(zip.readUInt32LE(0) === 0x04034B50, 'bad local header signature')
    ensure(zip.readUInt32LE(zip.length - 22) === 0x06054B50, 'bad end-of-central-directory signature')
  })
  check('preview is the default (no consent)', () => {
    ensure(parseArgs([]).consent === false, 'default run must not consent')
    ensure(parseArgs(['--consent']).consent === true, '--consent not parsed')
    ensure(parseArgs(['--lines', '5000']).lines === MAX_TAIL_LINES, '--lines not clamped')
    ensure(parseArgs(['--no-logs']).noLogs === true, '--no-logs not parsed')
  })
  check('webview2 helpers', () => {
    ensure(parseWebView2Registry('    pv    REG_SZ    141.0.3537.85\r\n') === '141.0.3537.85', 'registry parse failed')
    ensure(pickWebView2DirectoryVersion(['141.0.9.0', '142.0.1.0', 'Application']) === '142.0.1.0', 'directory pick failed')
    ensure(detectWebView2({ platform: 'linux' }).detected === false, 'non-windows host must report not detected')
    const detected = detectWebView2({ platform: 'win32', env: {}, regQuery: () => null, listDir: () => ['143.0.1.0'] })
    ensure(detected.detected === true && detected.source === 'install-directory', 'directory fallback failed')
  })
  check('source has no network API', () => {
    const source = readFileSync(fileURLToPath(import.meta.url), 'utf8')
    const hits = scanForNetworkApis(source)
    ensure(hits.length === 0, 'network API found: ' + hits.join(', '))
    const injected = scanForNetworkApis('const response = ' + 'fetch' + '("https://example.invalid")')
    ensure(injected.includes('fetch'), 'network scanner is not able to detect an injected call')
  })
  check('default output name', () => {
    const path = defaultOutPath(new Date('2026-12-06T03:04:05Z'), '/tmp')
    ensure(path === join('/tmp', 'dsh-support-20261206-030405.zip'), 'unexpected default output name')
  })
  if (failed > 0) {
    stderr.write('FAILED: diagnostics self-test (' + passed + ' passed, ' + failed + ' failed)\n')
    return false
  }
  stdout.write('PASS: diagnostics self-test (' + passed + '/' + passed + ')\n')
  return true
}

const __invoked = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null
if (__invoked && import.meta.url === __invoked) {
  process.exitCode = runCli(process.argv.slice(2))
}
