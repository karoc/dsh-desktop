#!/usr/bin/env node
// Dev-only WebView2 CDP acceptance (0.29.4 W3).
//
// Why: the shell's real WebView2 must be distinguishable from an external
// Edge/Chrome. Browser.getVersion alone is not enough -- Edge and WebView2 both
// report "Edg/". The shell therefore injects window.__DSH_WEBVIEW_DEBUG_MARKER__
// only when built with the compile-time `webview-debug` feature, and this
// script asserts BOTH:
//   1. Browser.getVersion product/userAgent contains Edg/ (WebView2, not Chrome);
//   2. the page carries the shell markers injected by the shell preamble.
// Negative control: --expect-reject against an external Chrome CDP endpoint
// must FAIL the same assertions; the script exits 0 only when it does.
//
// Usage:
//   node scripts/connect-dev-webview2.mjs                 # dev build on :9333
//   node scripts/connect-dev-webview2.mjs --port 9333 --json
//   node scripts/connect-dev-webview2.mjs --url http://127.0.0.1:9334 --expect-reject
//
// Never call browser.close()/browser.disconnect(): this is a connection to a
// RUNNING shell. Quitting the Node process drops the socket and leaves the app
// untouched (closing would risk tearing down the user's dev window).
import { pathToFileURL } from 'node:url'

export const DEBUG_PORT = 9333
export const DEBUG_MARKER = 'dsh-desktop-webview-debug'
export const SHELL_VERSION_GLOBAL = '__DSH_SHELL_VERSION__'
export const DEBUG_MARKER_GLOBAL = '__DSH_WEBVIEW_DEBUG_MARKER__'

// Pure assertion shared by the CLI and scripts/test-webview-debug.mjs.
export function evaluateShellIdentity({ browserVersion, markers } = {}) {
  const product = String(browserVersion?.product ?? '')
  const userAgent = String(browserVersion?.userAgent ?? '')
  const failures = []
  if (!/Edg\//i.test(product) && !/Edg\//i.test(userAgent)) {
    failures.push(`Browser.getVersion is not WebView2/Edge (no "Edg/"): product=${JSON.stringify(product)}`)
  }
  const shellVersion = markers?.shellVersion
  if (typeof shellVersion !== 'string' || shellVersion.trim() === '') {
    failures.push(`shell marker ${SHELL_VERSION_GLOBAL} missing -- only the DSH shell injects it`)
  }
  if (markers?.debugMarker !== DEBUG_MARKER) {
    failures.push(`webview-debug marker mismatch: expected ${JSON.stringify(DEBUG_MARKER)}, got ${JSON.stringify(markers?.debugMarker ?? null)}`)
  }
  return { ok: failures.length === 0, failures, product, userAgent }
}

// The shell injects into the main page only; ignore devtools:// targets.
export function pickMainPage(browser) {
  const pages = browser.contexts().flatMap((context) => context.pages())
  return pages.find((page) => !page.url().startsWith('devtools://')) ?? pages[0] ?? null
}

export async function readShellMarkers(page, { timeoutMs = 5000 } = {}) {
  try {
    // Injection waits for DOMContentLoaded; poll for a bounded window instead
    // of assuming the preamble already ran when the page target appears.
    await page.waitForFunction(
      (names) => names.every((name) => typeof window[name] === 'string' && window[name].length > 0),
      [SHELL_VERSION_GLOBAL, DEBUG_MARKER_GLOBAL],
      { timeout: timeoutMs },
    )
  } catch {
    // Fall through: report what the page actually has so the failure is readable.
  }
  return page.evaluate(
    (names) => ({
      shellVersion: typeof window[names[0]] === 'string' ? window[names[0]] : null,
      debugMarker: typeof window[names[1]] === 'string' ? window[names[1]] : null,
    }),
    [SHELL_VERSION_GLOBAL, DEBUG_MARKER_GLOBAL],
  )
}

export function parseArgs(argv) {
  const opts = {
    port: DEBUG_PORT,
    url: null,
    expectReject: false,
    json: false,
    markerTimeoutMs: 5000,
    connectTimeoutMs: 15000,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--port') opts.port = Number.parseInt(argv[++i], 10)
    else if (arg === '--url') opts.url = argv[++i]
    else if (arg === '--expect-reject') opts.expectReject = true
    else if (arg === '--json') opts.json = true
    else if (arg === '--marker-timeout-ms') opts.markerTimeoutMs = Number.parseInt(argv[++i], 10)
    else if (arg === '--connect-timeout-ms') opts.connectTimeoutMs = Number.parseInt(argv[++i], 10)
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (!Number.isInteger(opts.port) || opts.port <= 0) throw new Error('--port must be a positive integer')
  if (!Number.isInteger(opts.markerTimeoutMs) || opts.markerTimeoutMs < 0) throw new Error('--marker-timeout-ms must be >= 0')
  if (!Number.isInteger(opts.connectTimeoutMs) || opts.connectTimeoutMs <= 0) throw new Error('--connect-timeout-ms must be > 0')
  if (!opts.url) opts.url = `http://127.0.0.1:${opts.port}`
  return opts
}

export async function runCli(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv)
  const { chromium } = await import('playwright-core')
  let browser
  try {
    browser = await chromium.connectOverCDP(opts.url, { timeout: opts.connectTimeoutMs })
  } catch (err) {
    console.error(`FAIL: cannot connect over CDP to ${opts.url}: ${err.message}`)
    return 1
  }
  try {
    const session = await browser.newBrowserCDPSession()
    const browserVersion = await session.send('Browser.getVersion')
    await session.detach().catch(() => {})
    const page = pickMainPage(browser)
    const markers = page
      ? await readShellMarkers(page, { timeoutMs: opts.markerTimeoutMs })
      : { shellVersion: null, debugMarker: null }
    const identity = evaluateShellIdentity({ browserVersion, markers })
    if (opts.expectReject) {
      if (identity.ok) {
        console.error('FAIL negative control: external browser PASSED the WebView2 identity assertions; the Edg/marker gate is vacuous')
        return 1
      }
      console.log(`PASS negative control (external browser rejected): ${identity.failures.join('; ')}`)
      return 0
    }
    if (!identity.ok) {
      console.error(`FAIL WebView2 identity: ${identity.failures.join('; ')}`)
      return 1
    }
    const evidence = {
      ok: true,
      endpoint: opts.url,
      browser: { product: identity.product, userAgent: identity.userAgent },
      pageUrl: page ? page.url() : null,
      markers,
    }
    console.log(opts.json ? JSON.stringify(evidence, null, 2) : `PASS: real WebView2 identity via CDP\n${JSON.stringify(evidence, null, 2)}`)
    return 0
  } catch (err) {
    console.error(`FAIL: CDP probe error: ${err.stack || err.message}`)
    return 1
  }
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const code = await runCli()
  // Deliberately process.exit (not browser.close): see header comment.
  process.exit(code)
}
