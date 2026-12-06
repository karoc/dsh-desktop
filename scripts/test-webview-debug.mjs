#!/usr/bin/env node
// Static/unit gate for the dev-only WebView2 CDP port (0.29.4 W3).
//
// What it pins (every assertion is happy-path + a real negative control below):
//   A. Cargo.toml: `webview-debug` exists, is NOT a default feature.
//   B. package.json: `npm run bundle` (release) never passes the feature; the
//      opt-in dev script does; playwright-core is declared.
//   C. lib.rs: the activation path is wrapped in
//      #[cfg(all(windows, feature = "webview-debug"))], does not consult
//      runtime devMode, pins the fixed port, preserves GPU policy, and refuses
//      the production identifier.
//   D. connect-dev-webview2.mjs: accepts a real WebView2 payload and rejects
//      Chrome / external Edge / missing shell marker (negative controls).
//   E. verify-webview-release.mjs self-test: an actually open CDP endpoint is
//      detected as a violation, and a crash cannot masquerade as a pass.
//
// The mutation controls at the bottom deliberately break the sources in memory
// and require this same audit to turn red -- a gate that cannot fail is worse
// than no gate.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEBUG_MARKER, DEBUG_PORT, evaluateShellIdentity } from './connect-dev-webview2.mjs'
import { DEBUG_PORT as VERIFY_DEBUG_PORT } from './verify-webview-release.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (relative) => readFileSync(join(ROOT, relative), 'utf8')

export function auditWebviewDebugSources({ cargoToml, packageJson, libRs, connectJs, verifyJs }) {
  const failures = []
  const require = (condition, message) => { if (!condition) failures.push(message) }

  // A. Cargo feature is opt-in only.
  const features = cargoToml.match(/\[features\]([\s\S]*?)(?:\n\[|$)/)?.[1] ?? ''
  require(/^webview-debug\s*=\s*\[\s*\]\s*$/m.test(features), 'Cargo.toml [features] must define webview-debug = []')
  const defaultLine = features.match(/^default\s*=\s*\[([^\]]*)\]/m)?.[1] ?? ''
  require(!defaultLine.includes('webview-debug'), 'webview-debug must not be a default feature')

  // B. Release script must not enable the feature; the opt-in dev script must.
  let pkg = null
  try { pkg = JSON.parse(packageJson) } catch (err) { failures.push(`package.json does not parse: ${err.message}`) }
  const scripts = pkg?.scripts ?? {}
  require(!String(scripts.bundle ?? '').includes('webview-debug'), 'npm run bundle (release) must not pass --features webview-debug')
  require(!String(scripts['bundle:dev'] ?? '').includes('webview-debug'), 'npm run bundle:dev must stay feature-neutral (opt-in script only)')
  require(/--features\s+webview-debug/.test(String(scripts['bundle:dev:webview-debug'] ?? '')), 'bundle:dev:webview-debug must pass --features webview-debug (dev build only)')
  require(String(scripts['verify:webview-release'] ?? '').includes('verify-webview-release.mjs'), 'npm run verify:webview-release must call scripts/verify-webview-release.mjs')
  require(String(scripts['verify:webview-debug'] ?? '').includes('connect-dev-webview2.mjs'), 'npm run verify:webview-debug must call scripts/connect-dev-webview2.mjs')
  require(Boolean(pkg?.devDependencies?.['playwright-core']), 'playwright-core must be declared in devDependencies')

  // C. Compile-time isolation in lib.rs.
  const applyCall = libRs.indexOf('apply_webview_debug_config(&mut context')
  require(applyCall !== -1, 'lib.rs must call apply_webview_debug_config before the Builder runs')
  const callWindow = applyCall === -1 ? '' : libRs.slice(Math.max(0, applyCall - 1400), applyCall)
  require(/#\[cfg\(all\(windows, feature = "webview-debug"\)\)\]/.test(callWindow), 'the CDP activation block must be behind #[cfg(all(windows, feature = "webview-debug"))]')
  require(!/dev_mode\s*\(/.test(callWindow), 'the CDP activation must not consult runtime devMode')
  require(/fn apply_webview_debug_config\(/.test(libRs), 'apply_webview_debug_config must exist')
  require(/WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS/.test(libRs), 'lib.rs must set WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS')
  require(/window\.additional_browser_args\s*=\s*Some\(/.test(libRs), 'lib.rs must also set per-window additional_browser_args (wry always supplies its own)')
  const secondaryWindows = ['fn open_settings_window(', 'fn open_support_window(']
  for (const needle of secondaryWindows) {
    const at = libRs.indexOf(needle)
    const chunk = at === -1 ? '' : libRs.slice(at, at + 1800)
    require(at !== -1, 'missing secondary-window builder ' + needle)
    require(/#\[cfg\(all\(windows, feature = "webview-debug"\)\)\]/.test(chunk), needle + ' must gate its CDP args by compile-time feature')
    require(/additional_browser_args\(&webview_debug_browser_args\(/.test(chunk), needle + ' must pass the same WebView2 args as the main window (secondary windows otherwise fail 0x8007139F)')
  }
  require(/identifier != WEBVIEW_DEBUG_PROD_IDENTIFIER/.test(libRs), 'production identifier guard missing (misconfigured feature build must not open the port)')
  require(/--remote-debugging-port=\{WEBVIEW_DEBUG_PORT\}/.test(libRs), 'browser args must use the fixed WEBVIEW_DEBUG_PORT')
  require(/if\s*!\s*gpu\s*\{[\s\S]{0,200}?--disable-gpu/.test(libRs), 'GPU-off must append --disable-gpu (GPU policy preserved)')
  const rustPort = Number(libRs.match(/const WEBVIEW_DEBUG_PORT: u16 = (\d+);/)?.[1])
  require(rustPort === DEBUG_PORT, `fixed port drift: lib.rs=${rustPort}, connect script=${DEBUG_PORT}`)
  require(VERIFY_DEBUG_PORT === DEBUG_PORT, `fixed port drift: verify script=${VERIFY_DEBUG_PORT}, connect script=${DEBUG_PORT}`)
  const markerIndex = libRs.indexOf('__DSH_WEBVIEW_DEBUG_MARKER__')
  require(markerIndex !== -1, 'shell debug marker injection missing')
  const markerWindow = markerIndex === -1 ? '' : libRs.slice(Math.max(0, markerIndex - 500), markerIndex)
  require(/#\[cfg\(all\(windows, feature = "webview-debug"\)\)\]/.test(markerWindow), 'shell debug marker injection must be compile-time gated')
  require(!/dev_mode\s*\(/.test(markerWindow), 'shell debug marker must not be gated on runtime devMode')

  // D. The connection script must assert shell identity, not just Edg/.
  require(/Browser\.getVersion/.test(connectJs), 'connect script must call Browser.getVersion')
  require(/connectOverCDP/.test(connectJs), 'connect script must use playwright connectOverCDP')
  require(/Edg\\\//.test(connectJs), 'connect script must assert Edg/')
  require(/__DSH_WEBVIEW_DEBUG_MARKER__/.test(connectJs), 'connect script must assert the shell debug marker')
  require(/expectReject/.test(connectJs), 'connect script must support the external-browser negative control')

  // E. Release verifier must launch with devMode=true and a debug-port env var,
  // and must require real startup evidence before believing "port closed".
  require(/devMode:\s*true/.test(verifyJs), 'verify-webview-release must launch with devMode=true')
  require(/WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS/.test(verifyJs), 'verify-webview-release must inject the debug-port env var')
  require(/'main page load:'/.test(verifyJs), 'verify-webview-release must require WebView2 page-load evidence')
  require(/startupEvidence/.test(verifyJs), 'verify-webview-release must gate the verdict on startup evidence')

  return { ok: failures.length === 0, failures }
}

const sources = {
  cargoToml: read('src-tauri/Cargo.toml'),
  packageJson: read('package.json'),
  libRs: read('src-tauri/src/lib.rs'),
  connectJs: read('scripts/connect-dev-webview2.mjs'),
  verifyJs: read('scripts/verify-webview-release.mjs'),
}

let failed = 0
const check = (name, fn) => {
  try {
    fn()
    console.log(`ok   ${name}`)
  } catch (err) {
    failed += 1
    console.error(`FAIL ${name}\n     ${err.message}`)
  }
}

check('baseline sources satisfy every WebView2 debug invariant', () => {
  const result = auditWebviewDebugSources(sources)
  assert.equal(result.ok, true, result.failures.join('; '))
})

check('negative control: removing the compile-time cfg gate is caught', () => {
  const mutated = sources.libRs.replace(
    '    #[cfg(all(windows, feature = "webview-debug"))]\n    {\n        let ident = context.config().identifier.clone();',
    '    {\n        let ident = context.config().identifier.clone();',
  )
  assert.notEqual(mutated, sources.libRs, 'mutation fixture must actually change lib.rs')
  const result = auditWebviewDebugSources({ ...sources, libRs: mutated })
  assert.equal(result.ok, false, 'audit must reject an ungated CDP activation')
  assert.ok(result.failures.some((failure) => failure.includes('cfg(all(windows, feature')), 'failure must name the missing cfg gate')
})

check('negative control: making the port depend on runtime devMode is caught', () => {
  const mutated = sources.libRs.replace(
    '            let gpu = gpu_accel(&runtime);\n            if apply_webview_debug_config(&mut context, &ident, gpu) {',
    '            let gpu = gpu_accel(&runtime) || dev_mode(&runtime);\n            if apply_webview_debug_config(&mut context, &ident, gpu) {',
  )
  assert.notEqual(mutated, sources.libRs, 'mutation fixture must actually change lib.rs')
  const result = auditWebviewDebugSources({ ...sources, libRs: mutated })
  assert.equal(result.ok, false, 'audit must reject a devMode-gated port')
})

check('negative control: enabling the feature for release bundle is caught', () => {
  const pkg = JSON.parse(sources.packageJson)
  pkg.scripts.bundle = `${pkg.scripts.bundle} --features webview-debug`
  const result = auditWebviewDebugSources({ ...sources, packageJson: JSON.stringify(pkg) })
  assert.equal(result.ok, false, 'audit must reject a release bundle that enables webview-debug')
})

check('negative control: dropping secondary-window CDP args is caught', () => {
  const mutated = sources.libRs.replace(
    'let builder = builder.additional_browser_args(&webview_debug_browser_args(gpu_accel(&runtime_dir(app))));\n    let _ = builder.build();',
    'let _ = builder.build();',
  )
  assert.notEqual(mutated, sources.libRs, 'mutation fixture must actually change lib.rs')
  const result = auditWebviewDebugSources({ ...sources, libRs: mutated })
  assert.equal(result.ok, false, 'audit must detect secondary-window args regression')
  assert.ok(result.failures.some((f) => f.includes('secondary') || f.includes('0x8007139F')), result.failures.join('; '))
})

check('negative control: making webview-debug a default feature is caught', () => {
  const mutated = sources.cargoToml.replace('default = []', 'default = ["webview-debug"]')
  assert.notEqual(mutated, sources.cargoToml)
  const result = auditWebviewDebugSources({ ...sources, cargoToml: mutated })
  assert.equal(result.ok, false, 'audit must reject a default-enabled debug feature')
})

check('WebView2 payload (Edg/ + shell markers) passes identity', () => {
  const result = evaluateShellIdentity({
    browserVersion: { product: 'Edg/131.0.2903.86', userAgent: 'Mozilla/5.0 Chrome/131.0 Safari/537.36 Edg/131.0' },
    markers: { shellVersion: '0.29.3', debugMarker: DEBUG_MARKER },
  })
  assert.equal(result.ok, true, result.failures.join('; '))
})

check('negative control: external Chrome is rejected (Browser.getVersion has no Edg/)', () => {
  const result = evaluateShellIdentity({
    browserVersion: { product: 'Chrome/131.0.6778.85', userAgent: 'Mozilla/5.0 Chrome/131.0 Safari/537.36' },
    markers: { shellVersion: '0.29.3', debugMarker: DEBUG_MARKER },
  })
  assert.equal(result.ok, false, 'Chrome must never pass the WebView2 identity gate')
  assert.ok(result.failures.some((failure) => failure.includes('Edg/')), 'failure must explain the missing Edg/')
})

check('negative control: external Edge (Edg/ but no shell marker) is rejected', () => {
  const result = evaluateShellIdentity({
    browserVersion: { product: 'Edg/131.0.2903.86', userAgent: 'Mozilla/5.0 Chrome/131.0 Safari/537.36 Edg/131.0' },
    markers: { shellVersion: null, debugMarker: null },
  })
  assert.equal(result.ok, false, 'Edg/ alone must not pass: only the shell marker proves the shell')
})

check('negative control: wrong/missing debug marker is rejected', () => {
  const result = evaluateShellIdentity({
    browserVersion: { product: 'Edg/131.0.2903.86', userAgent: 'Edg/131.0' },
    markers: { shellVersion: '0.29.3', debugMarker: 'not-the-shell' },
  })
  assert.equal(result.ok, false)
  assert.ok(result.failures.some((failure) => failure.includes('marker mismatch')))
})

check('verify-webview-release.mjs --self-test passes (open-port detection + crash controls)', () => {
  const child = spawnSync(process.execPath, [join(ROOT, 'scripts', 'verify-webview-release.mjs'), '--self-test'], { encoding: 'utf8' })
  assert.equal(child.status, 0, `self-test exited ${child.status}: ${(child.stderr || child.stdout || '').slice(-1200)}`)
})

if (failed > 0) {
  console.error(`\nFAILED: ${failed} 项`)
  process.exit(1)
}
console.log('\nPASS: WebView2 debug gate (compile-time feature + identity + release rejection controls)')
