#!/usr/bin/env node
// 插件页首开测量 harness（P2 测量阶段，2026-12-02）。
//
// 目标：给出可复跑、可跨平台的口径，量化「dsh web 侧边栏 Plugins 页首次打开」的耗时，
// 并在同一窗口内测量服务端响应性（每 100ms GET / 的最大延迟），供 OS 缓存预暖闸门判定。
//
// 纪律：
//   · 只读页面：不重启 dsh web、不 kill 进程、不改 profile、不写 settings；
//   · 默认拦截 POST /api/session/create —— 冷 context 打开 GUI 时宿主会自动建会话，
//     测量不该污染用户的会话列表（--allow-session-create 关掉该拦截）；
//   · token 是 bearer 凭据：无论来自 ~/.local/bin/dsh-web-url 还是 --url / --url-file，
//     一律不进入 stdout / 报告 / 错误信息，展示统一打码 token=***。
//
// 用法（Linux，token 自动取）：
//   node scripts/measure-plugin-first-open.mjs --runs 5 --out /tmp/plugin-first-open-linux.json
// Windows（用户手工跑）：token 不再落 manager.log（P0 脱敏后只有 ?<redacted>），
//   用 --url 传受保护渠道拿到的带 token URL（或指向 0600 凭据文件的 --url-file），不要从日志取：
//   node scripts/measure-plugin-first-open.mjs --url "<带 token 的 URL>" --runs 5 --out plugin-first-open-windows.json
// 自检（负向对照：注入 3s 延迟，脚本必须报出 ~3s，而不是静默通过）：
//   node scripts/measure-plugin-first-open.mjs --runs 2 --inject-delay-ms 3000
//
// 退出码：0 = 全部 run 成功；1 = 至少一个 run 失败/超时；2 = 环境/参数错误。

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { arch, cpus, homedir, loadavg, platform as osPlatform, release, totalmem } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

const TOOL = 'measure-plugin-first-open'
const require = createRequire(import.meta.url)

// ── token 打码（所有对外文本都必须过这一层）────────────────────────────────
const maskSecrets = (text) =>
  String(text)
    // 只打码「看起来像 token 的值」，避免把帮助文本里的 ?token= 说明也吃掉。
    .replace(/([?&]token=)[A-Za-z0-9_%+./-]{6,}/gi, '$1***')
    .replace(/(token\s*[=:]\s*)([A-Za-z0-9_%+./-]{16,})/gi, '$1***')

const HELP = [
  'measure-plugin-first-open — dsh web Plugins 页首开测量（Playwright）',
  '',
  '  --url <url>              带 token 的 dsh web URL（与 --url-file 二选一；默认取 ~/.local/bin/dsh-web-url）',
  '  --url-file <path>        从受保护文件里取最后一条带 token 的 URL（manager.log 已脱敏，不能再用）',
  '  --runs <n>               测量次数（默认 5）',
  '  --out <path>             报告路径（默认 plugin-first-open-<platform>.json）',
  '  --dsh-version <v>        指定 dsh 版本（默认从页面 UI 读）',
  '  --headed                 有头模式（需要可用桌面会话）',
  '  --browser <path>         Chromium/Chrome 可执行文件（默认自带 → 系统 Chrome/Edge 回退）',
  '  --timeout-ms <ms>        单次 run 的 ready 超时（默认 30000）',
  '  --settle-ms <ms>         run 之间的间隔（默认 750）',
  '  --inject-delay-ms <ms>   自检用：延迟插件管理 RPC，验证 harness 能测出人为变慢',
  '  --allow-session-create   不拦截 POST /api/session/create（默认拦截，避免污染会话列表）',
  '  --help                   打印本帮助',
].join('\n')

const parseArgs = (argv) => {
  const opts = {
    runs: 5,
    out: 'plugin-first-open-' + process.platform + '.json',
    timeoutMs: 30000,
    settleMs: 750,
    preClickMs: 800,
    injectDelayMs: 0,
    headed: false,
    allowSessionCreate: false,
    url: null,
    urlFile: null,
    dshVersion: null,
    browser: null,
  }
  const need = (i, flag) => {
    const v = argv[i + 1]
    if (v === undefined || v.startsWith('--')) throw new Error(flag + ' 需要一个值')
    return v
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--url') { opts.url = need(i, a); i++ }
    else if (a === '--url-file') { opts.urlFile = need(i, a); i++ }
    else if (a === '--runs') { opts.runs = Number.parseInt(need(i, a), 10); i++ }
    else if (a === '--out') { opts.out = need(i, a); i++ }
    else if (a === '--dsh-version') { opts.dshVersion = need(i, a); i++ }
    else if (a === '--browser') { opts.browser = need(i, a); i++ }
    else if (a === '--timeout-ms') { opts.timeoutMs = Number.parseInt(need(i, a), 10); i++ }
    else if (a === '--settle-ms') { opts.settleMs = Number.parseInt(need(i, a), 10); i++ }
    else if (a === '--inject-delay-ms') { opts.injectDelayMs = Number.parseInt(need(i, a), 10); i++ }
    else if (a === '--headed') { opts.headed = true }
    else if (a === '--allow-session-create') { opts.allowSessionCreate = true }
    else if (a === '--help' || a === '-h') { console.log(HELP); process.exit(0) }
    else throw new Error('未知参数：' + a + '（--help 查看用法）')
  }
  if (!Number.isInteger(opts.runs) || opts.runs < 1) throw new Error('--runs 必须是 >=1 的整数')
  if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs < 1000) throw new Error('--timeout-ms 必须是 >=1000 的整数')
  if (!Number.isInteger(opts.injectDelayMs) || opts.injectDelayMs < 0) throw new Error('--inject-delay-ms 必须是 >=0 的整数')
  return opts
}

// ── URL 解析（三条来源；token 只在内存里）──────────────────────────────────
const URL_RE = /https?:\/\/[^\s'\"<>]+/g

const readUrlFromFile = (path) => {
  const text = readFileSync(path, 'utf8')
  const hits = text.match(URL_RE)
  if (!hits || hits.length === 0) throw new Error(path + ' 里没有找到 http(s) URL')
  // 追加写文件：优先取最后一条带 token 的（当前进程的启动 URL）。
  const withToken = hits.filter((h) => h.includes('token='))
  // 旧流程把 --url-file 指向 manager.log；P0 脱敏后那里只有 ?<redacted>。
  // 明确报错，避免拿无 token URL 去跑再得到一串 401/超时的误导性失败。
  if (withToken.length === 0 && /dsh web: http:\/\/127\.0\.0\.1:\d+\/\?<redacted>/.test(text)) {
    throw new Error(
      path + ' 是已脱敏的 manager.log：启动 token 不再落日志。' +
        '请用 --url 传入受保护渠道的 URL，或 --url-file 指向 0600 凭据文件（如 ~/.dsh/web-url）。',
    )
  }
  return withToken.length > 0 ? withToken[withToken.length - 1] : hits[hits.length - 1]
}

const readUrlFromHelper = () => {
  const helper = join(homedir(), '.local', 'bin', 'dsh-web-url')
  if (!existsSync(helper)) {
    throw new Error(
      '找不到 ' + helper + '，也没有给 --url / --url-file。' +
        ' Linux: 用 ~/.local/bin/dsh-web-url 取带 token 的 URL；' +
        'Windows: 用 --url 传入受保护渠道的带 token URL（manager.log 自 0.30.3 起只有 ?<redacted>，不能再用）。',
    )
  }
  return execFileSync(helper, { encoding: 'utf8', timeout: 15000 }).trim()
}

const resolveTarget = (opts) => {
  let raw
  if (opts.url) raw = opts.url.trim()
  else if (opts.urlFile) raw = readUrlFromFile(opts.urlFile)
  else raw = readUrlFromHelper()
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('URL 无法解析（值已打码：' + maskSecrets(raw) + '）')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('URL 必须是 http(s)')
  return { url: parsed.toString(), origin: parsed.origin, hasToken: parsed.searchParams.has('token') }
}

// ── Playwright / 浏览器解析（仓库不新增 npm 依赖）───────────────────────────
const loadPlaywright = () => {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    'playwright',
    '/home/<user>/node_modules/playwright',
    process.env.APPDATA ? join(process.env.APPDATA, 'npm', 'node_modules', 'playwright') : null,
  ].filter(Boolean)
  const tried = []
  for (const c of candidates) {
    try {
      return require(c)
    } catch (e) {
      tried.push(c + ': ' + (e.code || e.message))
    }
  }
  try {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    const root = execFileSync(npm, ['root', '-g'], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return require(join(root, 'playwright'))
  } catch (e) {
    tried.push('npm root -g: ' + e.message)
  }
  throw new Error('找不到 playwright 模块。已尝试：\n  ' + tried.join('\n  ') + '\n可设 PLAYWRIGHT_MODULE=<路径> 或 npm i -g playwright。')
}

const browserCandidates = () => {
  if (osPlatform() === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files'
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const local = process.env.LOCALAPPDATA || ''
    return [
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ]
  }
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium']
}

const launchBrowser = async (pw, opts) => {
  const attempts = []
  if (opts.browser) attempts.push({ label: '--browser ' + opts.browser, options: { executablePath: opts.browser } })
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE) {
    attempts.push({ label: 'PLAYWRIGHT_CHROMIUM_EXECUTABLE', options: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } })
  }
  if (!opts.browser) attempts.push({ label: 'playwright 自带 chromium', options: {} })
  if (!opts.browser) {
    for (const exe of browserCandidates()) if (existsSync(exe)) attempts.push({ label: exe, options: { executablePath: exe } })
  }
  const failures = []
  for (const attempt of attempts) {
    try {
      const browser = await pw.chromium.launch({ ...attempt.options, headless: !opts.headed })
      return { browser, label: attempt.label }
    } catch (e) {
      failures.push(attempt.label + ': ' + maskSecrets(e.message).split('\n')[0])
    }
  }
  throw new Error('没有可用的 Chromium/Chrome。已尝试：\n  ' + failures.join('\n  '))
}

// ── 统计 ───────────────────────────────────────────────────────────────────
const pct = (sorted, p) => {
  if (sorted.length === 0) return null
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

const round1 = (n) => (typeof n !== 'number' || Number.isNaN(n) ? null : Math.round(n * 10) / 10)

// ── 选择器 ─────────────────────────────────────────────────────────────────
const PLUGINS_BUTTON_SELECTORS = [
  'button[aria-label=\"Plugins\"]',
  'button[aria-label*=\"插件\"]',
  'button:has-text(\"Plugins\")',
  'button:has-text(\"插件\")',
]

const waitForPluginsButton = async (page, timeoutMs) => {
  const deadline = Date.now() + timeoutMs
  for (const sel of PLUGINS_BUTTON_SELECTORS) {
    const left = Math.max(0, deadline - Date.now())
    if (left === 0) break
    try {
      await page.locator(sel).first().waitFor({ state: 'visible', timeout: left })
      return sel
    } catch {
      // 试下一个选择器
    }
  }
  return null
}

// 实测（dsh 0.2.3-alpha.3，2026-12-02）：点 Plugins 后页面先只画 header（body 文本约 70 字符），
// 三个插件管理 RPC 全部返回后才渲染 Built-in settings / Installed plugins（body 约 3.2k 字符）。
// 因此 ready = 三个 RPC 全部有响应 + 两帧 rAF（确认已绘制）+ body 文本确实增长。三者缺一记失败。
const RPC_SPECS = [
  { key: 'inventory', marker: '/api/pluginInventory/list' },
  { key: 'listBundles', marker: '/api/pluginManager/listBundles' },
  { key: 'listPlugins', marker: '/api/pluginManager/listPlugins' },
]

// ── 单次测量 ───────────────────────────────────────────────────────────────
const measureOnce = async (browser, target, opts, index) => {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  let blockedCreates = 0
  if (!opts.allowSessionCreate) {
    // 冷 context 打开 GUI 时宿主会 POST /api/session/create 新建一个空会话；
    // 测量只关心插件页，拦掉它就不会污染用户的会话列表（实测拦掉后插件页照常渲染）。
    await ctx.route('**/api/session/create', (route) => {
      blockedCreates += 1
      return route.abort()
    })
  }
  const page = await ctx.newPage()
  /** @type {Record<string, {start: number|null, end: number|null, status: number|null}>} */
  const rpc = {}
  for (const spec of RPC_SPECS) rpc[spec.key] = { start: null, end: null, status: null }
  const pending = new Set(RPC_SPECS.map((s) => s.key))
  let resolveAllRpcs = () => {}
  const rpcsDone = new Promise((res) => { resolveAllRpcs = res })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(maskSecrets(String(e.message || e)).slice(0, 240)))

  const t0 = performance.now()
  const rel = () => performance.now() - t0

  const onRequest = (req) => {
    const url = req.url()
    for (const spec of RPC_SPECS) if (url.includes(spec.marker) && rpc[spec.key].start === null) rpc[spec.key].start = rel()
  }
  const onResponse = (resp) => {
    const url = resp.url()
    for (const spec of RPC_SPECS) {
      if (!url.includes(spec.marker) || rpc[spec.key].end !== null) continue
      rpc[spec.key].end = rel()
      rpc[spec.key].status = resp.status()
      pending.delete(spec.key)
      if (pending.size === 0) resolveAllRpcs()
    }
  }
  page.on('request', onRequest)
  page.on('response', onResponse)

  const result = {
    index,
    startedAt: new Date().toISOString(),
    ok: false,
    reason: null,
    buttonSelector: null,
    clickToReadyMs: null,
    navToSidebarMs: null,
    clickLatencyMs: null,
    rpcMs: null,
    paintToReadyMs: null,
    rpcWallMs: null,
    rpcs: null,
    bodyTextLenAtClick: null,
    bodyTextLenAtReady: null,
    bodyTextGrowth: null,
    pageStall: null,
    serverProbe: null,
    blockedSessionCreates: 0,
    pageErrors,
  }
  let probe = null
  let probeDone = null

  const stopProbe = async () => {
    if (!probe || !probe.running) return
    probe.running = false
    if (probeDone) await probeDone.catch(() => {})
    const okSamples = probe.samples.filter((s) => typeof s.ms === 'number' && !s.error)
    const sorted = okSamples.map((s) => s.ms).sort((a, b) => a - b)
    result.serverProbe = {
      samples: probe.samples.length,
      windowMs: round1((probe.samples.at(-1)?.atMs ?? 0) - (probe.samples[0]?.atMs ?? 0)),
      maxMs: okSamples.length ? round1(Math.max(...okSamples.map((s) => s.ms))) : null,
      p95Ms: round1(pct(sorted, 95)),
      errors: probe.samples.filter((s) => s.error).length,
      firstStatus: probe.samples[0]?.status ?? null,
      trace: probe.samples.map((s) => ({ atMs: s.atMs, ms: s.ms, status: s.status, error: s.error })),
    }
  }

  try {
    const resp = await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: opts.timeoutMs })
    if (resp && resp.status() === 401) {
      throw new Error('GET / 返回 401：URL 里没有可用 token（或 token 已随 dsh web 重启失效）。需要带 ?token= 的完整 URL。')
    }
    const selector = await waitForPluginsButton(page, opts.timeoutMs)
    if (!selector) {
      const snippet = maskSecrets(await page.evaluate(() => document.body.innerText.slice(0, 300).replace(/\s+/g, ' ')).catch(() => ''))
      throw new Error('找不到 Plugins 按钮（已试：' + PLUGINS_BUTTON_SELECTORS.join(' | ') + '）；页面文本：' + snippet)
    }
    result.buttonSelector = selector
    result.navToSidebarMs = round1(rel())
    if (!opts.dshVersion) {
      const text = await page.evaluate(() => document.body.innerText)
      const m = text.match(/\d+\.\d+\.\d+(?:-[\w.]+)*/)
      if (m) target.pageVersion = m[0]
    }
    // 等应用自身的启动流量（会话列表、设置描述等）落定再点，避免和首开抢主线程。
    await page.waitForTimeout(opts.preClickMs)

    // 页面主线程卡顿探针：统计点击前到 ready 之间的最大 rAF 间隔。
    await page.evaluate(() => {
      const st = { gaps: [], last: performance.now(), running: true }
      window.__dshPerfProbe = st
      const tick = () => {
        if (!st.running) return
        const now = performance.now()
        st.gaps.push(now - st.last)
        st.last = now
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })
    result.bodyTextLenAtClick = await page.evaluate(() => document.body.innerText.length)

    // 服务端探针：每 100ms GET /（带 context 的鉴权 cookie），取最大延迟。
    const cookies = await ctx.cookies()
    const cookieHeader = cookies.map((c) => c.name + '=' + c.value).join('; ')
    // 预热 keep-alive 连接：第一个请求含 TCP 建连，不预热会把建连耗时误记成服务端卡顿。
    await fetch(target.origin + '/', {
      headers: cookieHeader ? { cookie: cookieHeader } : {},
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    }).then((r) => r.arrayBuffer()).catch(() => {})
    probe = { samples: [], running: true }
    const localProbe = probe
    probeDone = (async () => {
      while (localProbe.running) {
        const t = performance.now()
        const at = rel()
        try {
          const r = await fetch(target.origin + '/', {
            headers: cookieHeader ? { cookie: cookieHeader } : {},
            redirect: 'manual',
            signal: AbortSignal.timeout(5000),
          })
          await r.arrayBuffer()
          localProbe.samples.push({ atMs: round1(at), ms: round1(performance.now() - t), status: r.status })
        } catch (e) {
          localProbe.samples.push({ atMs: round1(at), ms: round1(performance.now() - t), error: e.name })
        }
        const spent = performance.now() - t
        if (spent < 100) await new Promise((res) => setTimeout(res, 100 - spent))
      }
    })()

    // 自检用：故意延迟插件管理 RPC，harness 必须如实测出变慢（负向对照）。
    if (opts.injectDelayMs > 0) {
      await ctx.route('**/api/pluginManager/**', async (route) => {
        await new Promise((res) => setTimeout(res, opts.injectDelayMs))
        await route.continue()
      })
    }

    const tClick = rel()
    await page.locator(selector).first().click({ timeout: 10000 })
    result.clickLatencyMs = round1(rel() - tClick)

    const timeout = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('插件管理 RPC 在 ' + opts.timeoutMs + 'ms 内没有全部返回')), opts.timeoutMs)
    })
    await Promise.race([rpcsDone, timeout])
    result.rpcMs = round1(rel() - tClick)

    // 两帧 rAF：确认数据已经画到屏幕上，而不是只在内存里。
    await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res))))
    result.clickToReadyMs = round1(rel() - tClick)
    result.paintToReadyMs = round1(result.clickToReadyMs - result.rpcMs)
    // 与用户感知对齐：扣掉 Playwright 派发点击的内部等待（可操作性/稳定性检查）。
    result.clickToReadyNetMs = round1(result.clickToReadyMs - (result.clickLatencyMs || 0))
    result.bodyTextLenAtReady = await page.evaluate(() => document.body.innerText.length)

    const gaps = (await page.evaluate(() => {
      const st = window.__dshPerfProbe
      if (!st) return null
      st.running = false
      return st.gaps.slice(1)
    }).catch(() => null)) || []
    result.pageStall = {
      frames: gaps.length,
      maxFrameGapMs: gaps.length ? round1(Math.max(...gaps)) : null,
      over100msFrames: gaps.filter((g) => g > 100).length,
    }

    const statusBad = RPC_SPECS.filter((s) => rpc[s.key].status !== 200).map((s) => s.key + '=' + rpc[s.key].status)
    const startFirst = Math.min(...RPC_SPECS.map((s) => rpc[s.key].start ?? Infinity))
    const endLast = Math.max(...RPC_SPECS.map((s) => rpc[s.key].end ?? 0))
    result.rpcWallMs = round1(endLast - startFirst)
    const grew = (result.bodyTextLenAtReady ?? 0) - (result.bodyTextLenAtClick ?? 0)
    result.bodyTextGrowth = grew
    if (statusBad.length > 0) {
      result.reason = '插件管理 RPC 状态异常：' + statusBad.join(', ')
    } else if (grew < 200) {
      result.reason = '点击后 body 文本只增长 ' + grew + ' 字符（<200）—— 面板没画出内容，按失败计'
    } else {
      result.ok = true
    }
  } catch (e) {
    result.reason = maskSecrets(e.message || String(e)).split('\n').slice(0, 3).join(' ')
  } finally {
    await stopProbe()
    result.rpcs = Object.fromEntries(
      RPC_SPECS.map((s) => [
        s.key,
        {
          startMs: round1(rpc[s.key].start),
          endMs: round1(rpc[s.key].end),
          durationMs: rpc[s.key].start === null || rpc[s.key].end === null ? null : round1(rpc[s.key].end - rpc[s.key].start),
          status: rpc[s.key].status,
        },
      ]),
    )
    result.blockedSessionCreates = blockedCreates
    page.off('request', onRequest)
    page.off('response', onResponse)
    await ctx.close().catch(() => {})
  }
  return result
}

// ── 主流程 ─────────────────────────────────────────────────────────────────
const main = async () => {
  const opts = parseArgs(process.argv.slice(2))
  const target = resolveTarget(opts)
  if (!target.hasToken) {
    console.error('警告：URL 里没有 token，若 dsh web 有鉴权会返回 401。请传带 ?token= 的完整 URL。')
  }

  const pw = loadPlaywright()
  const { browser, label } = await launchBrowser(pw, opts)
  const browserVersion = browser.version()
  console.error('harness: 浏览器 ' + label + '（' + browserVersion + '）· ' + opts.runs + ' 次 · ' + (opts.headed ? '有头' : '无头') + ' · 目标 ' + target.origin)

  const report = {
    tool: TOOL,
    reportVersion: 1,
    timestamp: new Date().toISOString(),
    platform: {
      os: osPlatform(),
      release: release(),
      arch: arch(),
      node: process.version,
      cpu: (cpus()[0]?.model || 'unknown').trim(),
      memGiB: round1(totalmem() / 1024 ** 3),
      loadavg: osPlatform() === 'win32' ? null : loadavg().map(round1),
    },
    dshVersion: opts.dshVersion,
    dshVersionSource: opts.dshVersion ? '--dsh-version' : 'page',
    url: { origin: target.origin, hasToken: target.hasToken },
    browser: { label, version: browserVersion, headless: !opts.headed },
    mode: {
      runs: opts.runs,
      settleMs: opts.settleMs,
      preClickMs: opts.preClickMs,
      readyTimeoutMs: opts.timeoutMs,
      injectDelayMs: opts.injectDelayMs,
      blockedSessionCreate: !opts.allowSessionCreate,
      ready: 'click Plugins -> 三个插件管理 RPC 全部响应 -> 2x rAF -> body 文本增长 >=200 字符',
      note: 'run 1 = harness 启动后的首次打开；冷启动真值需 dsh web 进程刚启动时立刻跑本脚本',
    },
    results: [],
  }

  try {
    for (let i = 1; i <= opts.runs; i++) {
      const r = await measureOnce(browser, target, opts, i)
      if (!report.dshVersion && target.pageVersion) report.dshVersion = target.pageVersion
      report.results.push(r)
      const head = 'run ' + i + '/' + opts.runs + ': ' + (r.clickToReadyMs === null ? '—' : r.clickToReadyMs + 'ms') + ' ' + (r.ok ? 'ok' : 'FAIL')
      const detail = '（RPC ' + (r.rpcMs ?? '—') + 'ms / 绘制 ' + (r.paintToReadyMs ?? '—') + 'ms）' + (r.serverProbe ? ' 服务端峰值 ' + (r.serverProbe.maxMs ?? '—') + 'ms' : '')
      console.error(head + detail + (r.ok ? '' : ' — ' + r.reason))
      if (i < opts.runs) await new Promise((res) => setTimeout(res, opts.settleMs))
    }
  } finally {
    await browser.close().catch(() => {})
  }

  const ok = report.results.filter((r) => r.ok)
  const values = ok.map((r) => r.clickToReadyMs).sort((a, b) => a - b)
  const serverMax = ok.map((r) => r.serverProbe?.maxMs).filter((n) => typeof n === 'number')
  const pageStallMax = ok.map((r) => r.pageStall?.maxFrameGapMs).filter((n) => typeof n === 'number')
  const netValues = ok.map((r) => r.clickToReadyNetMs).filter((n) => typeof n === 'number').sort((a, b) => a - b)
  report.summary = {
    runs: report.results.length,
    succeeded: ok.length,
    failed: report.results.length - ok.length,
    p50Ms: round1(pct(values, 50)),
    bestMs: values.length ? values[0] : null,
    worstMs: values.length ? values[values.length - 1] : null,
    meanMs: values.length ? round1(values.reduce((a, b) => a + b, 0) / values.length) : null,
    firstRunMs: report.results[0]?.ok ? report.results[0].clickToReadyMs : null,
    p50NetMs: round1(pct(netValues, 50)),
    bestNetMs: netValues.length ? netValues[0] : null,
    serverStallMaxMs: serverMax.length ? round1(Math.max(...serverMax)) : null,
    pageStallMaxMs: pageStallMax.length ? round1(Math.max(...pageStallMax)) : null,
    sessionsBlocked: report.results.reduce((n, r) => n + (r.blockedSessionCreates || 0), 0),
  }
  // 闸门（看板卡口径）：热态 p50 < 1.5s 且最佳 < 2s 才值得做 OS 缓存预暖。
  report.gate = {
    warmP50Under1500: report.summary.p50Ms !== null && report.summary.p50Ms < 1500,
    bestUnder2000: report.summary.bestMs !== null && report.summary.bestMs < 2000,
    passed: report.summary.failed === 0 && report.summary.p50Ms !== null && report.summary.p50Ms < 1500 && report.summary.bestMs < 2000,
  }

  writeFileSync(opts.out, JSON.stringify(report, null, 2) + '\n')
  console.error(
    'summary: p50=' + (report.summary.p50Ms ?? '—') + 'ms best=' + (report.summary.bestMs ?? '—') + 'ms worst=' + (report.summary.worstMs ?? '—') + 'ms' +
      ' · 失败 ' + report.summary.failed + '/' + report.summary.runs + ' · 服务端峰值 ' + (report.summary.serverStallMaxMs ?? '—') + 'ms',
  )
  console.error('报告：' + opts.out)
  process.exit(report.summary.failed === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('measure-plugin-first-open: ' + maskSecrets(e.message || String(e)))
  process.exit(2)
})
