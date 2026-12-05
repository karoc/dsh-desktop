#!/usr/bin/env node
// Gate for the dev-only F1 bridge-unavailable test hook (R3, 0.29.9).
//
// What this pins (every behavior claim has a negative control below):
//   A. Cargo/package: webview-debug is opt-in only; npm run bundle (release)
//      never enables it; the opt-in dev script does; this gate is in npm test.
//   B. lib.rs: the DSH_SHELL_TEST_DISABLE_BRIDGE env var is read exactly once,
//      inside start_bridge, behind
//      #[cfg(all(windows, feature = "webview-debug"))], and the decision goes
//      through bridge_test_hook(&identifier, raw).
//   C. bridge_test_hook: accepts only the literal "1", reuses
//      webview_debug_allowed(identifier) (compile-time feature + non-production
//      identity), returns Disabled for dev and Refused for production. The
//      Disabled arm returns before binding (BRIDGE_PORT stays 0); the Refused
//      arm logs an explicit refusal and keeps the bridge up.
//   D. CI: the check job runs the Rust unit tests with --features webview-debug
//      (the release-negative logic test), and the windows job scans the built
//      release executable BEFORE anything ships (--require-release).
//   E. Artifact scan: target is the executable dsh-desktop.exe (never the NSIS
//      installer); a release must contain 0 marker occurrences, a dev feature
//      build is the positive control and must contain at least 1.
//
// Falsifiability: the mutation controls at the bottom deliberately break each
// claim in memory and require the same audit to turn red. A gate that cannot
// fail is worse than no gate.
//
// Usage:
//   node scripts/test-shell-bridge-testhook.mjs                    # npm test; missing artifacts SKIP
//   node scripts/test-shell-bridge-testhook.mjs --require-release  # CI windows job after bundle
//   node scripts/test-shell-bridge-testhook.mjs --require-release --require-dev
//                                                                  # after bundle:dev:webview-debug
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// Normalize CRLF: the Windows release job checks out with autocrlf, while the
// mutation fixtures match source snippets with LF newlines. Without this,
// two negative controls silently fail with "mutation fixture must change libRs".
const read = (relative) => readFileSync(join(ROOT, relative), 'utf8').replace(/\r\n/g, '\n')

export const MARKER = 'DSH_SHELL_TEST_DISABLE_BRIDGE'
export const RELEASE_EXE_BASENAME = 'dsh-desktop.exe'
export const DEV_EXE_BASENAME = 'dsh-desktop-dev.exe'
export const DEFAULT_RELEASE_EXE = join(ROOT, 'src-tauri', 'target', 'release', RELEASE_EXE_BASENAME)
export const DEFAULT_DEV_EXE = join(ROOT, 'src-tauri', 'target', 'release', DEV_EXE_BASENAME)

// The hook must sit between the start_bridge signature and the bridge worker
// thread: anything after the spawn could bind first and leave the port open.
function startBridgeHookRegion(libRs) {
  const fn = libRs.indexOf('fn start_bridge(app: AppHandle) {')
  if (fn === -1) return null
  const spawn = libRs.indexOf('std::thread::spawn(move || {', fn)
  if (spawn === -1) return null
  return libRs.slice(fn, spawn)
}

function bridgeTestHookWindow(libRs) {
  const index = libRs.indexOf('fn bridge_test_hook(')
  if (index === -1) return null
  return libRs.slice(Math.max(0, index - 500), index + 1200)
}

export function auditBridgeTestHookSources({ libRs, cargoToml, packageJson, workflowYml }) {
  const failures = []
  const require = (condition, message) => { if (!condition) failures.push(message) }

  // A. The feature is opt-in and the release script never opts in.
  const features = cargoToml.match(/\[features\]([\s\S]*?)(?:\n\[|$)/)?.[1] ?? ''
  require(/^webview-debug\s*=\s*\[\s*\]\s*$/m.test(features), 'Cargo.toml [features] must define webview-debug = []')
  const defaultLine = features.match(/^default\s*=\s*\[([^\]]*)\]/m)?.[1] ?? ''
  require(!defaultLine.includes('webview-debug'), 'webview-debug must not be a default feature')

  let pkg = null
  try { pkg = JSON.parse(packageJson) } catch (err) { failures.push('package.json does not parse: ' + err.message) }
  const scripts = pkg?.scripts ?? {}
  require(String(scripts.test ?? '').includes('test-shell-bridge-testhook.mjs'), 'npm test must run scripts/test-shell-bridge-testhook.mjs')
  require(String(scripts['test:bridge-testhook'] ?? '').includes('test-shell-bridge-testhook.mjs'), 'npm run test:bridge-testhook must point at scripts/test-shell-bridge-testhook.mjs')
  require(!String(scripts.bundle ?? '').includes('webview-debug'), 'npm run bundle (release) must not pass --features webview-debug')
  require(!String(scripts['bundle:dev'] ?? '').includes('webview-debug'), 'npm run bundle:dev must stay feature-neutral (opt-in script only)')
  require(/--features\s+webview-debug/.test(String(scripts['bundle:dev:webview-debug'] ?? '')), 'bundle:dev:webview-debug must pass --features webview-debug (dev build only)')

  // B. Literal placement: exactly one gated occurrence in start_bridge.
  // Only executable lines count: the marker is also documented in comments,
  // and a commented-out read is not a compiled leak. Whole-line comments are
  // stripped (the hook's literals are all on code lines).
  const codeOnly = (source) => source.split('\n').filter((line) => !line.trimStart().startsWith('//')).join('\n')
  const markerCount = codeOnly(libRs).split(MARKER).length - 1
  require(markerCount >= 1, 'lib.rs must mention ' + MARKER + ' inside the gated start_bridge hook')
  const region = startBridgeHookRegion(libRs)
  require(region !== null, 'lib.rs must contain fn start_bridge with its std::thread::spawn worker')
  const regionMarkerCount = region === null ? 0 : codeOnly(region).split(MARKER).length - 1
  require(markerCount === regionMarkerCount, 'every ' + MARKER + ' mention must live inside the start_bridge hook (found ' + (markerCount - regionMarkerCount) + ' outside)')
  if (region !== null) {
    const envRead = 'std::env::var("DSH_SHELL_TEST_DISABLE_BRIDGE")'
    const markerIndex = region.indexOf(envRead)
    require(markerIndex !== -1, 'start_bridge must read ' + MARKER + ' before binding the bridge')
    const cfg = '#[cfg(all(windows, feature = "webview-debug"))]'
    const cfgIndex = markerIndex === -1 ? -1 : region.lastIndexOf(cfg, markerIndex)
    require(cfgIndex !== -1, 'the bridge test hook must be behind ' + cfg)
    if (cfgIndex !== -1) {
      const between = region.slice(cfgIndex + cfg.length, markerIndex)
      require(!/#\[cfg\(/.test(between), 'no nested/additional cfg may sit between the feature gate and the env read')
    }
    require(/std::env::var\("DSH_SHELL_TEST_DISABLE_BRIDGE"\)/.test(region), 'start_bridge must read the env var literally')
    require(/match\s+bridge_test_hook\(&identifier,\s*raw\.as_deref\(\)\)/.test(region), 'start_bridge must route the decision through bridge_test_hook(&identifier, raw.as_deref())')
    const disabledArm = region.indexOf('BridgeTestHook::Disabled')
    const refusedArm = region.indexOf('BridgeTestHook::Refused')
    require(disabledArm !== -1 && refusedArm !== -1 && disabledArm < refusedArm, 'the Disabled/Refused match arms must both exist, Disabled first')
    const disabledSlice = disabledArm === -1 ? '' : region.slice(disabledArm, refusedArm === -1 ? region.length : refusedArm)
    require(/return;/.test(disabledSlice), 'the Disabled arm must return before binding (BRIDGE_PORT stays 0)')
    require(/refused: production identifier \{identifier\} \(bridge stays enabled\)/.test(region), 'the Refused arm must log an explicit production-identifier refusal (bridge stays enabled)')
  }

  // C. The pure predicate must reuse the same identity gate as the CDP port.
  const hookWindow = bridgeTestHookWindow(libRs)
  require(hookWindow !== null, 'lib.rs must define bridge_test_hook')
  if (hookWindow !== null) {
    require(/#\[cfg\(any\(test, all\(windows, feature = "webview-debug"\)\)\)\]/.test(hookWindow), 'bridge_test_hook must be compiled only for tests or the dev-only feature')
    require(/raw\s*!=\s*Some\("1"\)/.test(hookWindow), 'bridge_test_hook must accept only the literal value "1"')
    require(/webview_debug_allowed\(identifier\)/.test(hookWindow), 'bridge_test_hook must reuse webview_debug_allowed(identifier) (dev identity guard)')
    require(/BridgeTestHook::Disabled/.test(hookWindow) && /BridgeTestHook::Refused/.test(hookWindow), 'bridge_test_hook must return Disabled for dev and Refused for production')
  }
  require(/fn webview_debug_allowed\(identifier: &str\) -> bool \{\s*cfg!\(feature = "webview-debug"\) && identifier != WEBVIEW_DEBUG_PROD_IDENTIFIER\s*\}/.test(libRs), 'webview_debug_allowed must keep the compile-time feature + production-identifier guard')

  // D. CI must run both hard negatives on every change that reaches them.
  require(/cargo test --manifest-path src-tauri\/Cargo\.toml --lib --features webview-debug/.test(workflowYml), 'CI check job must run cargo test --lib --features webview-debug (release-negative logic test)')
  require(/node scripts\/test-shell-bridge-testhook\.mjs --require-release/.test(workflowYml), 'CI windows job must run the release artifact scan (--require-release)')
  const bundleIndex = workflowYml.indexOf('npm run bundle')
  const scanIndex = workflowYml.indexOf('--require-release')
  require(bundleIndex !== -1 && scanIndex !== -1 && bundleIndex < scanIndex, 'the release artifact scan must run after npm run bundle')

  return { ok: failures.length === 0, failures }
}

// E. Binary scan. Rust string literals live as UTF-8 bytes in the executable,
// so an ASCII marker scan is exact; the scan counts non-overlapping hits.
export function scanBinaryForMarker(buffer, marker = MARKER) {
  const needle = Buffer.from(marker, 'utf8')
  let count = 0
  let index = 0
  for (;;) {
    const found = buffer.indexOf(needle, index)
    if (found === -1) break
    count += 1
    index = found + needle.length
  }
  return { marker, count }
}

export function assertArtifactBasename(filePath, expected, label) {
  const actual = basename(filePath)
  if (actual !== expected) {
    throw new Error(label + ' artifact must be ' + expected + ' (got ' + actual + '); scan the executable, not the installer')
  }
}

export function evaluateArtifactScans({ release, dev, requireRelease = false, requireDev = false } = {}) {
  const failures = []
  const skipped = []
  if (release) {
    if (release.count > 0) {
      failures.push('release artifact ' + release.path + ' contains ' + release.count + ' occurrence(s) of ' + MARKER + '; the test hook leaked into a release build')
    }
  } else if (requireRelease) {
    failures.push('release artifact missing (required by --require-release)')
  } else {
    skipped.push('release artifact not built in this checkout (CI windows job builds it; npm test on Linux has no exe)')
  }
  if (dev) {
    if (dev.count === 0) {
      failures.push('dev positive control ' + dev.path + ' does not contain ' + MARKER + '; the scan or the feature build is broken')
    }
  } else if (requireDev) {
    failures.push('dev feature-build artifact missing (required by --require-dev)')
  } else {
    skipped.push('dev feature-build artifact not built in this checkout (positive control pending bundle:dev:webview-debug)')
  }
  return { ok: failures.length === 0, failures, skipped }
}

export function parseArgs(argv) {
  const opts = { requireRelease: false, requireDev: false, releaseExe: null, devExe: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--require-release') opts.requireRelease = true
    else if (arg === '--require-dev') opts.requireDev = true
    else if (arg === '--release-exe') opts.releaseExe = argv[++i]
    else if (arg === '--dev-exe') opts.devExe = argv[++i]
    else throw new Error('unknown argument: ' + arg)
  }
  return opts
}

function loadArtifact(filePath, expectedBasename, label) {
  if (!existsSync(filePath)) return null
  assertArtifactBasename(filePath, expectedBasename, label)
  const buffer = readFileSync(filePath)
  return { path: filePath, bytes: buffer.length, ...scanBinaryForMarker(buffer) }
}

function main() {
  let failed = 0
  const check = (name, fn) => {
    try {
      fn()
      console.log('ok   ' + name)
    } catch (err) {
      failed += 1
      console.error('FAIL ' + name + '\n     ' + err.message)
    }
  }

  const sources = {
    libRs: read('src-tauri/src/lib.rs'),
    cargoToml: read('src-tauri/Cargo.toml'),
    packageJson: read('package.json'),
    workflowYml: read('.github/workflows/build.yml'),
  }

  check('baseline sources satisfy every bridge-test-hook invariant', () => {
    const result = auditBridgeTestHookSources(sources)
    assert.equal(result.ok, true, result.failures.join('; '))
  })

  const controls = [
    {
      name: 'negative control: removing the feature cfg gate is caught',
      target: 'libRs',
      expected: 'must be behind #[cfg(all(windows, feature = "webview-debug"))]',
      mutate: (src) => src.replace(
        '    #[cfg(all(windows, feature = "webview-debug"))]\n    {\n        let identifier = app.config().identifier.clone();\n        let raw = std::env::var("DSH_SHELL_TEST_DISABLE_BRIDGE").ok();',
        '    {\n        let identifier = app.config().identifier.clone();\n        let raw = std::env::var("DSH_SHELL_TEST_DISABLE_BRIDGE").ok();',
      ),
    },
    {
      name: 'negative control: accepting any env value instead of literal "1" is caught',
      target: 'libRs',
      expected: 'accept only the literal value "1"',
      mutate: (src) => src.replace('if raw != Some("1") {', 'if raw == None {'),
    },
    {
      name: 'negative control: dropping webview_debug_allowed (identity guard) is caught',
      target: 'libRs',
      expected: 'must reuse webview_debug_allowed(identifier)',
      mutate: (src) => src.replace('if webview_debug_allowed(identifier) {\n        BridgeTestHook::Disabled', 'if true {\n        BridgeTestHook::Disabled'),
    },
    {
      name: 'negative control: removing the early return (bridge binds anyway) is caught',
      target: 'libRs',
      expected: 'must return before binding',
      mutate: (src) => {
        const start = src.indexOf('BridgeTestHook::Disabled => {')
        const end = src.indexOf('BridgeTestHook::Refused => {', start)
        if (start === -1 || end === -1) return src
        return src.slice(0, start) + src.slice(start, end).replace('return;', '') + src.slice(end)
      },
    },
    {
      name: 'negative control: removing the production refusal log is caught',
      target: 'libRs',
      expected: 'must log an explicit production-identifier refusal',
      mutate: (src) => src.replaceAll('refused: production identifier {identifier} (bridge stays enabled)', 'ignored'),
    },
    {
      name: 'negative control: leaking the env read outside the gated block is caught',
      target: 'libRs',
      expected: 'must live inside the start_bridge hook',
      mutate: (src) => src + '\nfn mutation_control_leak() { let _ = std::env::var("DSH_SHELL_TEST_DISABLE_BRIDGE"); }\n',
    },
    {
      name: 'negative control: enabling webview-debug for the release bundle is caught',
      target: 'packageJson',
      expected: 'npm run bundle (release) must not pass',
      mutate: (pkg) => {
        const parsed = JSON.parse(pkg)
        parsed.scripts.bundle = parsed.scripts.bundle + ' --features webview-debug'
        return JSON.stringify(parsed)
      },
    },
    {
      name: 'negative control: dropping the CI feature-enabled Rust test is caught',
      target: 'workflowYml',
      expected: 'CI check job must run',
      mutate: (src) => src.replace('cargo test --manifest-path src-tauri/Cargo.toml --lib --features webview-debug', 'cargo test --manifest-path src-tauri/Cargo.toml --lib'),
    },
    {
      name: 'negative control: dropping the CI release artifact scan is caught',
      target: 'workflowYml',
      expected: 'CI windows job must run',
      mutate: (src) => src.replace('node scripts/test-shell-bridge-testhook.mjs --require-release', 'true'),
    },
  ]

  for (const control of controls) {
    check(control.name, () => {
      const original = sources[control.target]
      const mutated = control.mutate(original)
      assert.notEqual(mutated, original, 'mutation fixture must change ' + control.target)
      const result = auditBridgeTestHookSources({ ...sources, [control.target]: mutated })
      assert.equal(result.ok, false, 'audit must reject the mutation')
      assert.ok(result.failures.some((failure) => failure.includes(control.expected)), 'failure must name "' + control.expected + '"; got: ' + result.failures.join('; '))
    })
  }

  check('binary scan finds a synthetic marker (positive control)', () => {
    const scan = scanBinaryForMarker(Buffer.from('prefix ' + MARKER + ' suffix'))
    assert.equal(scan.count, 1)
  })

  check('binary scan reports zero for a clean synthetic release', () => {
    const scan = scanBinaryForMarker(Buffer.from('no test hook here'))
    assert.equal(scan.count, 0)
  })

  check('release artifact target rejects installer names', () => {
    assert.throws(
      () => assertArtifactBasename('/tmp/dsh-desktop_0.29.9_x64-setup.exe', RELEASE_EXE_BASENAME, 'release'),
      /must be dsh-desktop\.exe/,
    )
  })

  check('artifact evaluator rejects a marker in the release binary', () => {
    const verdict = evaluateArtifactScans({
      release: { path: 'dsh-desktop.exe', count: 1 },
      dev: { path: 'dsh-desktop-dev.exe', count: 1 },
      requireRelease: true,
    })
    assert.equal(verdict.ok, false)
    assert.ok(verdict.failures.some((failure) => failure.includes('leaked into a release build')))
  })

  check('artifact evaluator rejects a dev positive control without the marker', () => {
    const verdict = evaluateArtifactScans({
      release: { path: 'dsh-desktop.exe', count: 0 },
      dev: { path: 'dsh-desktop-dev.exe', count: 0 },
      requireRelease: true,
      requireDev: true,
    })
    assert.equal(verdict.ok, false)
    assert.ok(verdict.failures.some((failure) => failure.includes('positive control')))
  })

  check('artifact evaluator passes a clean release with a marker-bearing dev build', () => {
    const verdict = evaluateArtifactScans({
      release: { path: 'dsh-desktop.exe', count: 0 },
      dev: { path: 'dsh-desktop-dev.exe', count: 2 },
      requireRelease: true,
      requireDev: true,
    })
    assert.equal(verdict.ok, true, verdict.failures.join('; '))
  })

  const opts = parseArgs(process.argv.slice(2))
  const releasePath = resolve(opts.releaseExe ?? DEFAULT_RELEASE_EXE)
  const devPath = resolve(opts.devExe ?? DEFAULT_DEV_EXE)

  let releaseScan = null
  let devScan = null
  let releaseLoadFailed = false
  let devLoadFailed = false
  try {
    releaseScan = loadArtifact(releasePath, RELEASE_EXE_BASENAME, 'release')
  } catch (err) {
    releaseLoadFailed = true
    failed += 1
    console.error('FAIL ' + err.message)
  }
  try {
    devScan = loadArtifact(devPath, DEV_EXE_BASENAME, 'dev')
  } catch (err) {
    devLoadFailed = true
    failed += 1
    console.error('FAIL ' + err.message)
  }

  if (releaseScan) console.log('info release artifact: ' + releaseScan.path + ' (' + releaseScan.bytes + ' bytes, ' + releaseScan.count + ' marker occurrence(s), expected 0)')
  if (devScan) console.log('info dev positive-control artifact: ' + devScan.path + ' (' + devScan.bytes + ' bytes, ' + devScan.count + ' marker occurrence(s), expected >=1)')

  const verdict = evaluateArtifactScans({
    release: releaseScan,
    dev: devScan,
    requireRelease: opts.requireRelease && !releaseLoadFailed,
    requireDev: opts.requireDev && !devLoadFailed,
  })
  if (verdict.ok) {
    if (releaseScan || devScan) console.log('ok   real artifact scan')
  } else {
    failed += verdict.failures.length
    for (const failure of verdict.failures) console.error('FAIL ' + failure)
  }
  for (const note of verdict.skipped) console.log('SKIP ' + note)

  if (failed > 0) {
    console.error('\nFAILED: ' + failed + ' bridge-test-hook check(s)')
    return 1
  }
  console.log('\nPASS: bridge test hook gate (feature+identity hook, source contract, release artifact scan, mutations)')
  return 0
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  process.exit(main())
}
