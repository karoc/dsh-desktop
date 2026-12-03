#!/usr/bin/env node
/**
 * T6a / W5 a11y acceptance in the REAL WebView2 shell (0.29.5 long-term stability).
 *
 * Contract:
 *   1. Connect over CDP to the dev shell's compile-time `webview-debug` port
 *      (default 127.0.0.1:9333; T3's feature). Browser.getVersion must report
 *      Edg/ AND the shell markers must be present — an external Chrome is a
 *      hard FAIL, never a pass.
 *   2. Exercise the kanban board in a THROWAWAY workspace created through the
 *      public workspace/create Remote API:
 *        - keyboard: Tab reaches the card, Enter opens the detail, focus moves
 *          into the dialog and stays trapped, Escape closes it and returns
 *          focus to the card;
 *        - AX: the card actions expose unique names containing the card title,
 *          the filter pills expose pressed true/false, dialogs are named;
 *        - empty archive: exactly ONE live region announces "no archived
 *          cards"; the visible hint is not itself live. A runtime negative
 *          control injects a second live region, proves the check turns red,
 *          removes it, and proves the real tree passes again.
 *   3. If the WebView2 CDP endpoint, the dev shell markers, or the kanban
 *      0.2.17 page-owned-detail/unique-announcement feature are unavailable,
 *      print an explicit COVERAGE GAP and exit 2. Never fake a pass.
 *
 * The shell page is the user's running dev app: this script does NOT close or
 * restart it, and it restores the workspace that was selected before the run.
 * The fixture is unregistered/deleted in finally. No product source is touched.
 *
 * Known coverage gap: CDP Accessibility is NOT a screen reader. The plan's
 * Narrator smoke and a real screen-reader pass stay manual; this script records
 * that fact in the report instead of implying the AX tree replaces them.
 *
 * Usage:
 *   node scripts/verify-a11y-webview2.mjs                  # real WebView2 on :9333
 *   node scripts/verify-a11y-webview2.mjs --url http://127.0.0.1:9333 --report /tmp/a11y.json
 *   node scripts/verify-a11y-webview2.mjs --self-test      # pure evaluator + negative controls
 *   node scripts/verify-a11y-webview2.mjs --self-test-gui  # Chrome harness only (NOT WebView2 evidence)
 *
 * Exit codes: 0 pass, 1 failure, 2 explicit coverage gap.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  assertFixtureBoard,
  boardMatchesFixture,
  boardPathOf,
  createWorkspace,
  cwdOf,
  deleteWorkspace,
  gotoApp,
  hostPathFor,
  openBoard,
  pickWorkspace,
  redactUrl,
  resolveGuiBase,
} from './verify-stress.mjs'

export const A11Y_FIXTURE_MARKER = '.kanban-a11y-fixture'
export const DEBUG_PORT = 9333
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/** Redact the launch token from a GUI URL before logging it. */
function safeUrl(value) {
  try { return redactUrl(value) } catch { return '<invalid url>' }
}

// ---------------------------------------------------------------------------
// Pure evaluators (self-tested with positive AND negative controls).
// ---------------------------------------------------------------------------

/**
 * The empty-archive announcement contract: exactly one live region carries the
 * empty-archive text, and the visible hint is not itself a live region. Two
 * live regions are the 0.2.16 double-announcement defect (they carried
 * different copy, so "same text twice" is not the defect).
 * @param {{liveRegions?: Array<{text?: string, className?: string, role?: string|null, live?: string|null}>, emptyHint?: {text?: string, live?: boolean, className?: string}|null}} snapshot
 */
export function evaluateArchiveAnnouncements(snapshot = {}) {
  const failures = []
  const regions = Array.isArray(snapshot.liveRegions) ? snapshot.liveRegions : []
  const announced = regions.filter((region) => String(region.text ?? '').trim() !== '')
  if (announced.length === 0) {
    failures.push('no live region announces the empty archive')
  } else if (announced.length > 1) {
    failures.push(announced.length + ' live regions announce the same empty-archive moment: ' + announced.map((region) => String(region.className ?? '?')).join(', '))
  }
  const hint = snapshot.emptyHint
  if (hint === null || hint === undefined) {
    failures.push('the visible empty-archive hint was not found')
  } else {
    if (hint.live === true) failures.push('the visible empty-archive hint is itself a live region (double announcement)')
    if (announced.length === 1 && String(hint.text ?? '').trim() !== String(announced[0].text ?? '').trim()) {
      failures.push('the single live announcement does not match the visible empty hint')
    }
  }
  return {
    ok: failures.length === 0,
    failures,
    liveWithText: announced,
    announcementText: announced.length === 1 ? String(announced[0].text ?? '').trim() : null,
  }
}

/** Read one AX property value from a CDP Accessibility node. */
function axProperty(node, name) {
  return (node.properties ?? []).find((property) => property.name === name)?.value?.value
}

/**
 * The board AX contract: at least two actions whose accessible name contains
 * the card title, all such names unique, and filter buttons exposing pressed
 * true AND false. Runs on CDP Accessibility.getFullAXTree nodes.
 * @param {{nodes?: any[], cardTitle: string}} input
 */
export function evaluateAxBoard({ nodes = [], cardTitle } = {}) {
  const failures = []
  const buttons = nodes.filter((node) => node.ignored !== true && node.role?.value === 'button')
  const named = buttons.filter((node) => String(node.name?.value ?? '').includes(String(cardTitle)))
  if (named.length < 2) failures.push('fewer than two actions carry the card title in their accessible name (found ' + named.length + ')')
  const names = named.map((node) => String(node.name?.value ?? ''))
  if (new Set(names).size !== names.length) failures.push('two card actions share the same accessible name')
  const pressed = buttons
    .filter((node) => (node.properties ?? []).some((property) => property.name === 'pressed'))
    .map((node) => String(axProperty(node, 'pressed')))
  if (!pressed.includes('true')) failures.push('no filter button exposes pressed=true in the AX tree')
  if (!pressed.includes('false')) failures.push('no filter button exposes pressed=false in the AX tree')
  return { ok: failures.length === 0, failures, namedCount: named.length, names, pressedStates: pressed }
}

// ---------------------------------------------------------------------------
// Browser-side probes.
// ---------------------------------------------------------------------------

/** The empty-archive snapshot (live regions + visible hint) inside a dialog. */
function snapshotEmptyArchive(dialog) {
  return dialog.evaluate((element) => {
    const nodes = [...element.querySelectorAll('[aria-live], [role="status"], [role="alert"]')]
    const hint = element.querySelector('.kb-archive-empty') ?? element.querySelector('.kb-empty')
    return {
      liveRegions: nodes.map((node) => ({
        className: String(node.className ?? ''),
        text: (node.textContent ?? '').trim(),
        role: node.getAttribute('role'),
        live: node.getAttribute('aria-live'),
      })),
      emptyHint: hint === null ? null : {
        className: String(hint.className ?? ''),
        text: (hint.textContent ?? '').trim(),
        live: hint.getAttribute('aria-live') !== null || hint.getAttribute('role') === 'status' || hint.getAttribute('role') === 'alert',
      },
    }
  })
}

/** Full CDP AX tree for the page. */
async function axTree(page) {
  const session = await page.context().newCDPSession(page)
  try {
    const { nodes } = await session.send('Accessibility.getFullAXTree')
    return nodes ?? []
  } finally {
    await session.detach().catch(() => {})
  }
}

/** Press Tab until the predicate matches (bounded); returns the tab count or -1. */
async function tabUntil(page, predicate, arg, maxTabs) {
  for (let tab = 1; tab <= maxTabs; tab += 1) {
    await page.keyboard.press('Tab')
    if (await page.evaluate(predicate, arg)) return tab
  }
  return -1
}

/** A short, non-sensitive description of the focused element for evidence. */
function activeElementDescription(page) {
  return page.evaluate(() => {
    const element = document.activeElement
    if (element === null) return '<none>'
    return element.tagName + '.' + String(element.className ?? '').slice(0, 80)
  })
}

/** Throwaway fixture: local dir + the host path the GUI can see. */
function makeA11yFixture(opts) {
  const localOverride = opts.fixtureCwd ?? process.env.DSH_A11Y_TEST_CWD
  const hostOverride = opts.fixtureHostCwd ?? process.env.DSH_A11Y_TEST_HOST_CWD
  const owned = localOverride === undefined
  const dir = owned ? mkdtempSync(join(tmpdir(), 'kanban-a11y-')) : resolve(localOverride)
  if (owned) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, A11Y_FIXTURE_MARKER), 'kanban a11y fixture' + String.fromCharCode(10))
  } else if (!existsSync(join(dir, A11Y_FIXTURE_MARKER))) {
    throw new Error('refusing to run: the fixture directory must contain ' + A11Y_FIXTURE_MARKER + ' — ' + dir)
  }
  return { dir, hostDir: hostOverride ?? hostPathFor(dir), owned: owned && hostOverride === undefined }
}

/** POST one mutation to the kanban route from the authenticated page. */
function postKanban(page, cwd, body) {
  return page.evaluate(async ({ cwd, body }) => {
    const response = await fetch('/kanban/api', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd, ...body }),
    })
    const text = await response.text()
    let json
    try { json = JSON.parse(text) } catch { json = { ok: false, error: text.slice(0, 200) } }
    return { status: response.status, json }
  }, { cwd, body })
}

/** GET the archive view from the page. */
function getArchive(page, cwd) {
  return page.evaluate(async (cwd) => {
    const response = await fetch('/kanban/archive?cwd=' + encodeURIComponent(cwd), { credentials: 'same-origin' })
    const text = await response.text()
    let json
    try { json = JSON.parse(text) } catch { json = { ok: false, error: text.slice(0, 200) } }
    return { status: response.status, json }
  }, cwd)
}

/**
 * Restore the workspace that was selected before the fixture run (WebView2 mode
 * keeps the user's app open; leaving it on a deleted fixture would be rude).
 * @returns {Promise<boolean>}
 */
async function restoreWorkspace(page, originalBoardFile) {
  if (originalBoardFile === undefined) return false
  const picker = page.locator('.kb-workspace-picker').first()
  if (!(await picker.isVisible().catch(() => false))) return false
  const labels = new Set()
  try {
    await picker.click()
    const items = page.locator('[role="menuitem"]')
    await items.first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
    const count = await items.count()
    for (let index = 0; index < count; index += 1) {
      const label = (await items.nth(index).innerText().catch(() => '')).trim()
      if (label !== '') labels.add(label)
    }
  } catch {
    // Fall through to the per-label attempts below.
  }
  await page.keyboard.press('Escape').catch(() => {})
  for (const label of labels) {
    try {
      await picker.click()
      const item = page.locator('[role="menuitem"]').filter({ hasText: label }).first()
      if (!(await item.isVisible().catch(() => false))) {
        await page.keyboard.press('Escape')
        continue
      }
      await item.click()
      await page.waitForTimeout(900)
      const header = await page.locator('.kb-header-sub').first().innerText().catch(() => '')
      if (boardMatchesFixture(boardPathOf(header) ?? '', cwdOf(originalBoardFile))) return true
    } catch {
      // Try the next label.
    }
  }
  return false
}

/**
 * The shared board checks (WebView2 and the Chrome harness both use this).
 * @param {import('playwright-core').Page} page
 * @param {{mode: 'webview2'|'harness', opts: any}} context
 */
async function runBoardChecks(page, { mode, opts }) {
  const checks = []
  const coverageGaps = []
  const record = (name, ok, detail = '') => {
    const entry = { name, ok: Boolean(ok), detail: String(detail).slice(0, 500) }
    checks.push(entry)
    console.log((entry.ok ? '✔' : '✘') + ' ' + name + (entry.detail === '' ? '' : ' — ' + entry.detail))
    return entry
  }
  let fixture
  let workspace
  let cwd
  let cardId
  let originalBoardFile
  let featureAvailable = false
  let archiveSnapshot = null
  try {
    await openBoard(page)
    const originalHeader = await page.locator('.kb-header-sub').first().innerText()
    originalBoardFile = boardPathOf(originalHeader)
    record('pre-existing board workspace identified', originalBoardFile !== undefined, originalBoardFile ?? 'no board path in the header')

    fixture = makeA11yFixture(opts)
    workspace = await createWorkspace(page, fixture.hostDir)
    record('fixture workspace registered through public workspace/create', true, workspace.workspaceId)
    await page.waitForTimeout(1200)
    try {
      await pickWorkspace(page, basename(fixture.dir))
    } catch (error) {
      coverageGaps.push('the fixture workspace could not be selected in this GUI (' + error.message + '). On a Windows-hosted shell the WSL temp path is invisible: pre-create a host-visible empty directory, put ' + A11Y_FIXTURE_MARKER + ' in it, and pass DSH_A11Y_TEST_CWD + DSH_A11Y_TEST_HOST_CWD.')
      return { checks, coverageGaps, featureAvailable }
    }
    const header = await page.locator('.kb-header-sub').first().innerText()
    const boardFile = boardPathOf(header)
    assertFixtureBoard(boardFile, fixture.hostDir)
    cwd = cwdOf(boardFile)
    record('host board file is exactly the fixture KANBAN.json (real board untouched)', true, boardFile)

    const title = 'a11y-' + Date.now() + '-' + String(process.pid)
    const added = await postKanban(page, cwd, { op: 'add', title, description: 'throwaway a11y probe card', summary: 'probe', rationale: 'probe', rejected: 'n/a', tags: ['a11y-test', 'temp'] })
    const card = Array.isArray(added.json?.cards) ? added.json.cards.find((candidate) => candidate.title === title) : undefined
    if (card === undefined) throw new Error('the seeded a11y card is missing from the add response: ' + JSON.stringify(added).slice(0, 300))
    cardId = card.id
    const refresh = page.locator('.kb-header button').filter({ hasText: /Refresh|刷新/ }).first()
    await refresh.waitFor({ state: 'visible', timeout: 10000 })
    await refresh.click()
    await page.waitForTimeout(1000)
    const cardLocator = page.locator('.kb-card[data-card-id="' + cardId + '"]')
    await cardLocator.waitFor({ state: 'visible', timeout: 10000 })
    record('fixture card rendered after refresh', true, cardId)

    const archive0 = await getArchive(page, cwd)
    record('fixture archive is empty (unique-announcement precondition)', archive0.json?.count === 0, String(archive0.json?.count))

    // Feature availability: 0.2.17 moved the detail dialog out of each Card
    // and merged the empty-archive announcement into one live region. The
    // page-owned dialog is a stable marker for that release, independent of
    // the announcement behavior under test.
    await cardLocator.locator('.kb-card-hit').click()
    const detail = page.locator('[role="dialog"].kb-detail-modal').first()
    await detail.waitFor({ state: 'visible', timeout: 5000 })
    const feature = await detail.evaluate((element) => ({
      insideCard: element.closest('.kb-card') !== null,
      dialogs: document.querySelectorAll('[role="dialog"].kb-detail-modal').length,
    }))
    featureAvailable = feature.insideCard === false && feature.dialogs === 1
    record('kanban 0.2.17 feature probe: page-owned detail dialog', featureAvailable, JSON.stringify(feature))
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
    if (!featureAvailable) {
      coverageGaps.push('the kanban 0.2.17 page-owned detail / single empty-archive announcement is NOT deployed in this shell (dialog inside .kb-card=' + String(feature.insideCard) + '). The empty-archive unique-announcement assertion is therefore SKIPPED, not passed. Sync/publish dsh-kanban 0.2.17 and rebuild the dev app.')
    }

    // --- Keyboard path. ---
    await refresh.focus()
    const tabsToCard = await tabUntil(page, () => document.activeElement?.classList.contains('kb-card-hit') === true, undefined, 40)
    record('keyboard: Tab reaches the card action from the board refresh control', tabsToCard > 0, 'tabs=' + tabsToCard)
    if (tabsToCard > 0) {
      await page.keyboard.press('Enter')
      await page.waitForTimeout(600)
      record('keyboard: Enter opens the card detail dialog', await detail.isVisible().catch(() => false))
      const focusIn = await page.evaluate(() => document.activeElement?.closest('.kb-detail-modal') !== null)
      record('keyboard: focus moves into the opened dialog', focusIn, await activeElementDescription(page))
      let trapped = true
      for (let index = 0; index < 8; index += 1) {
        await page.keyboard.press('Tab')
        trapped = trapped && await page.evaluate(() => document.activeElement?.closest('.kb-detail-modal') !== null)
      }
      record('keyboard: Tab stays inside the dialog (focus trap)', trapped, await activeElementDescription(page))
      await page.keyboard.press('Escape')
      await page.waitForTimeout(400)
      record('keyboard: Escape closes the detail dialog', !(await detail.isVisible().catch(() => false)))
      const focusBack = await page.evaluate(() => document.activeElement?.classList.contains('kb-card-hit') === true)
      record('keyboard: focus returns to the card after Escape', focusBack, await activeElementDescription(page))
    }

    // --- AX contract on the live board. ---
    const boardAx = evaluateAxBoard({ nodes: await axTree(page), cardTitle: title })
    record('AX: card actions have unique names containing the title; filter pills expose pressed', boardAx.ok, boardAx.ok ? ('named=' + boardAx.namedCount + ' pressed=' + boardAx.pressedStates.join('/')) : boardAx.failures.join('; '))

    // --- Archive dialog through the keyboard. ---
    await refresh.focus()
    const tabsToArchive = await tabUntil(page, () => document.activeElement?.classList.contains('kb-toolbar-archive') === true, undefined, 40)
    record('keyboard: Tab reaches the archive entry', tabsToArchive > 0, 'tabs=' + tabsToArchive)
    if (tabsToArchive > 0) {
      await page.keyboard.press('Enter')
      await page.waitForTimeout(800)
      const archiveDialog = page.locator('[role="dialog"]').last()
      record('keyboard: Enter opens the archive dialog', await archiveDialog.isVisible().catch(() => false))
      const archiveAx = (await axTree(page)).filter((node) => node.ignored !== true && node.role?.value === 'dialog' && String(node.name?.value ?? '').trim() !== '')
      record('AX: the archive dialog is a named dialog', archiveAx.length >= 1, JSON.stringify(archiveAx.map((node) => String(node.name?.value ?? '').slice(0, 80))))
      archiveSnapshot = await snapshotEmptyArchive(archiveDialog)
      if (featureAvailable) {
        const verdict = evaluateArchiveAnnouncements(archiveSnapshot)
        record('empty archive: exactly one live announcement matches the visible hint', verdict.ok, verdict.failures.join('; ') || JSON.stringify(archiveSnapshot.liveRegions.map((region) => region.className)))
        await archiveDialog.evaluate((element) => {
          const injected = document.createElement('p')
          injected.id = '__a11y_negative_control__'
          injected.setAttribute('role', 'status')
          injected.setAttribute('aria-live', 'polite')
          injected.setAttribute('aria-atomic', 'true')
          injected.textContent = 'NEGATIVE CONTROL duplicate announcement'
          element.appendChild(injected)
          return true
        })
        const bad = evaluateArchiveAnnouncements(await snapshotEmptyArchive(archiveDialog))
        record('NEGATIVE CONTROL: an injected duplicate live region turns the check red', bad.ok === false && bad.failures.some((failure) => failure.includes('live regions')), bad.failures.join('; '))
        const removed = await archiveDialog.evaluate((element) => {
          const injected = element.querySelector('#__a11y_negative_control__')
          if (injected !== null) injected.remove()
          return element.querySelector('#__a11y_negative_control__') === null
        })
        const good = evaluateArchiveAnnouncements(await snapshotEmptyArchive(archiveDialog))
        record('negative control removed; the real empty archive passes again', removed && good.ok, good.failures.join('; '))
      }
      await page.keyboard.press('Escape')
      await page.waitForTimeout(300)
      record('keyboard: Escape closes the archive dialog', !(await archiveDialog.isVisible().catch(() => false)))
    }
  } catch (error) {
    record('run completed without an uncaught error', false, (error && (error.stack || error.message)) || String(error))
  } finally {
    // Cleanup: remove only this run's card, restore the user's workspace when
    // the shell stays open, unregister the fixture workspace, remove the dir.
    // Best effort: never leave a modal or the injected negative-control node
    // behind if an assertion threw between injection and removal.
    try { await page.evaluate(() => document.querySelector('#__a11y_negative_control__')?.remove()) } catch { /* page may be gone */ }
    try { await page.keyboard.press('Escape') } catch { /* page may be gone */ }
    if (cwd !== undefined && cardId !== undefined) {
      try {
        await postKanban(page, cwd, { op: 'remove', id: cardId })
        record('fixture card removed', true, cardId)
      } catch (error) {
        record('fixture card removed', false, error.message)
      }
    }
    if (mode === 'webview2' && originalBoardFile !== undefined) {
      try {
        const restored = await restoreWorkspace(page, originalBoardFile)
        record('pre-existing workspace restored in the shell', restored, originalBoardFile)
      } catch (error) {
        record('pre-existing workspace restored in the shell', false, error.message)
      }
    }
    if (workspace !== undefined) {
      try {
        await deleteWorkspace(page, workspace.workspaceId)
        record('fixture workspace unregistered through public workspace/delete', true, workspace.workspaceId)
      } catch (error) {
        record('fixture workspace unregistered through public workspace/delete', false, error.message)
      }
    }
    if (fixture !== undefined && fixture.owned) {
      try {
        rmSync(fixture.dir, { recursive: true, force: true })
        record('fixture directory removed', !existsSync(fixture.dir), fixture.dir)
      } catch (error) {
        record('fixture directory removed', false, error.message)
      }
    }
  }
  return { checks, coverageGaps, featureAvailable, archiveSnapshot }
}

/** Print the outcome, optionally write the report, and return the exit code. */
function finish({ mode, checks, coverageGaps, evidence, reportPath, opts }) {
  const failures = checks.filter((entry) => !entry.ok)
  const result = failures.length > 0 ? 'FAIL' : (coverageGaps.length > 0 ? 'COVERAGE GAP' : 'PASS')
  const report = {
    tool: 'verify-a11y-webview2',
    mode,
    result,
    generatedAt: new Date().toISOString(),
    target: opts.url === null ? null : safeUrl(opts.url),
    checks,
    coverageGaps,
    limitations: [
      'CDP Accessibility.getFullAXTree is not a screen reader; the Narrator smoke and a real SR pass remain a manual coverage gap (plan W5.2)',
    ],
    failures,
    evidence,
  }
  if (reportPath !== null) {
    writeFileSync(reportPath, JSON.stringify(report, null, 2) + String.fromCharCode(10))
    console.log('report: ' + reportPath)
  }
  console.log(String.fromCharCode(10) + result + ': ' + (checks.length - failures.length) + '/' + checks.length + ' checks passed' + (coverageGaps.length > 0 ? '; ' + coverageGaps.length + ' coverage gap(s)' : ''))
  for (const gap of coverageGaps) console.log('COVERAGE GAP: ' + gap)
  if (mode === 'harness') console.log('HARNESS NOTE: these checks ran in Google Chrome against the local GUI — they validate the harness, NOT WebView2 acceptance.')
  if (result === 'PASS') return 0
  return failures.length > 0 ? 1 : 2
}

// ---------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------

/** Parse the CLI; throws on an unknown or invalid argument. */
export function parseArgs(argv) {
  const opts = {
    selfTest: false,
    selfTestGui: false,
    help: false,
    headed: false,
    url: null,
    port: DEBUG_PORT,
    report: null,
    fixtureCwd: undefined,
    fixtureHostCwd: undefined,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--self-test') opts.selfTest = true
    else if (arg === '--self-test-gui') opts.selfTestGui = true
    else if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--headed') opts.headed = true
    else if (arg === '--url') opts.url = argv[++index] ?? ''
    else if (arg === '--port') opts.port = Number.parseInt(argv[++index] ?? '', 10)
    else if (arg === '--report') opts.report = argv[++index] ?? ''
    else if (arg === '--fixture-cwd') opts.fixtureCwd = argv[++index] ?? ''
    else if (arg === '--fixture-host-cwd') opts.fixtureHostCwd = argv[++index] ?? ''
    else throw new Error('unknown argument: ' + arg)
  }
  if (!Number.isInteger(opts.port) || opts.port <= 0) throw new Error('--port must be a positive integer')
  if (opts.url === '') throw new Error('--url must not be empty')
  if (opts.report === '') throw new Error('--report must not be empty')
  if (opts.fixtureCwd === '') throw new Error('--fixture-cwd must not be empty')
  if (opts.fixtureHostCwd === '') throw new Error('--fixture-host-cwd must not be empty')
  return opts
}

/** Pure evaluator checks with positive and negative controls. */
export async function selfTest() {
  const results = []
  const check = (name, fn) => {
    try {
      fn()
      results.push({ name, ok: true })
      console.log('ok   ' + name)
    } catch (error) {
      results.push({ name, ok: false, error: error.message })
      console.error('FAIL ' + name + ' — ' + error.message)
    }
  }
  const assert = (condition, message) => { if (!condition) throw new Error(message) }

  const fixed = evaluateArchiveAnnouncements({
    liveRegions: [{ className: 'kb-archive-status', text: 'No archived cards.', role: 'status', live: 'polite' }],
    emptyHint: { className: 'kb-empty kb-archive-empty', text: 'No archived cards.', live: false },
  })
  check('announcement: one live region + inert hint passes (0.2.17 shape)', () => assert(fixed.ok, fixed.failures.join('; ')))

  const oldShape = evaluateArchiveAnnouncements({
    liveRegions: [
      { className: 'kb-archive-status', text: 'Showing page 1 of 1 (0 cards).', role: 'status', live: 'polite' },
      { className: 'kb-empty', text: 'No archived cards.', role: 'status', live: 'polite' },
    ],
    emptyHint: { className: 'kb-empty', text: 'No archived cards.', live: true },
  })
  check('NEGATIVE CONTROL announcement: the 0.2.16 two-live-region shape fails', () => assert(!oldShape.ok && oldShape.failures.some((failure) => failure.includes('live regions')), 'the double announcement was not detected'))

  const none = evaluateArchiveAnnouncements({ liveRegions: [], emptyHint: { text: 'No archived cards.', live: false } })
  check('NEGATIVE CONTROL announcement: no live region fails', () => assert(!none.ok, 'a silent empty archive passed'))

  const hintLive = evaluateArchiveAnnouncements({
    liveRegions: [{ className: 'kb-empty', text: 'No archived cards.', role: 'status', live: 'polite' }],
    emptyHint: { className: 'kb-empty', text: 'No archived cards.', live: true },
  })
  check('NEGATIVE CONTROL announcement: a live hint fails', () => assert(!hintLive.ok, 'a live visible hint passed'))

  const mismatch = evaluateArchiveAnnouncements({
    liveRegions: [{ className: 'kb-archive-status', text: 'Showing page 1 of 1.', role: 'status', live: 'polite' }],
    emptyHint: { className: 'kb-empty', text: 'No archived cards.', live: false },
  })
  check('NEGATIVE CONTROL announcement: mismatched hint text fails', () => assert(!mismatch.ok, 'a mismatched announcement passed'))

  const duplicateText = evaluateArchiveAnnouncements({
    liveRegions: [
      { className: 'a', text: 'No archived cards.', role: 'status', live: 'polite' },
      { className: 'b', text: 'No archived cards.', role: 'status', live: 'polite' },
    ],
    emptyHint: { className: 'c', text: 'No archived cards.', live: false },
  })
  check('NEGATIVE CONTROL announcement: two identical live regions fail', () => assert(!duplicateText.ok, 'duplicate identical announcements passed'))

  const ax = (name, role, properties = []) => ({ ignored: false, role: { value: role }, name: { value: name }, properties })
  const boardGood = evaluateAxBoard({
    nodes: [
      ax('card-1 — View details', 'button', [{ name: 'hasPopup', value: { value: 'dialog' } }]),
      ax('Status for "card-1" (currently To do)', 'button'),
      ax('Remove card "card-1"', 'button'),
      ax('All', 'button', [{ name: 'pressed', value: { value: 'true' } }]),
      ax('To do', 'button', [{ name: 'pressed', value: { value: 'false' } }]),
    ],
    cardTitle: 'card-1',
  })
  check('AX: unique title-named actions + pressed states pass', () => assert(boardGood.ok, boardGood.failures.join('; ')))

  const boardDuplicate = evaluateAxBoard({
    nodes: [
      ax('card-1 action', 'button'),
      ax('card-1 action', 'button', [{ name: 'pressed', value: { value: 'true' } }]),
      ax('To do', 'button', [{ name: 'pressed', value: { value: 'false' } }]),
    ],
    cardTitle: 'card-1',
  })
  check('NEGATIVE CONTROL AX: duplicate accessible names fail', () => assert(!boardDuplicate.ok, 'duplicate accessible names passed'))

  const boardNoPressed = evaluateAxBoard({
    nodes: [ax('card-1 one', 'button'), ax('card-1 two', 'button')],
    cardTitle: 'card-1',
  })
  check('NEGATIVE CONTROL AX: missing pressed states fail', () => assert(!boardNoPressed.ok && boardNoPressed.failures.some((failure) => failure.includes('pressed')), 'missing pressed states passed'))

  const failed = results.filter((entry) => !entry.ok)
  console.log(String.fromCharCode(10) + (failed.length === 0 ? 'PASS' : 'FAILED') + ': verify-a11y-webview2 self-test (' + (results.length - failed.length) + '/' + results.length + ')')
  return failed.length === 0 ? 0 : 1
}

/** Chrome harness: exercises the exact board checks against the local GUI. */
export async function runGuiHarness(opts) {
  const base = opts.url ?? resolveGuiBase()
  if (base === null) {
    console.error('FAIL: no GUI URL for the harness (set DSH_GUI_URL or start dsh web).')
    return 1
  }
  let chromium
  try {
    ({ chromium } = await import('playwright-core'))
  } catch (error) {
    console.error('FAIL: playwright-core is not installed (' + error.message + '); run npm ci first.')
    return 1
  }
  const chrome = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ?? (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined)
  let browser
  let page
  try {
    browser = await chromium.launch(chrome === undefined ? { headless: !opts.headed } : { executablePath: chrome, headless: !opts.headed })
    page = await browser.newPage()
    page.setDefaultTimeout(20000)
    page.on('pageerror', (error) => console.log('[harness] pageerror: ' + error.message))
    await gotoApp(page, base)
    await page.waitForTimeout(4000)
    const outcome = await runBoardChecks(page, { mode: 'harness', opts })
    return finish({ mode: 'harness', checks: outcome.checks, coverageGaps: outcome.coverageGaps, evidence: { featureAvailable: outcome.featureAvailable, archiveSnapshot: outcome.archiveSnapshot }, reportPath: opts.report, opts: { ...opts, url: base } })
  } catch (error) {
    console.error('FAIL: harness error: ' + (error.stack || error.message))
    return 1
  } finally {
    if (browser !== undefined) await browser.close().catch(() => {})
  }
}

/** Real WebView2 acceptance over CDP. Never closes the user's shell. */
export async function runWebView2(opts) {
  const url = opts.url ?? ('http://127.0.0.1:' + String(opts.port))
  const coverageGap = (message) => {
    console.log('COVERAGE GAP: ' + message)
    console.log('COVERAGE GAP: no WebView2 a11y evidence was produced; exit 2 is not a pass.')
    return 2
  }
  let identityTools
  try {
    identityTools = await import('./connect-dev-webview2.mjs')
  } catch (error) {
    return coverageGap('scripts/connect-dev-webview2.mjs is unavailable in this tree (' + error.message + '); the webview-debug feature is not part of this build')
  }
  let playwright
  try {
    playwright = await import('playwright-core')
  } catch (error) {
    console.error('FAIL: playwright-core is not installed (' + error.message + '); run npm ci first.')
    return 1
  }
  let browser
  try {
    browser = await playwright.chromium.connectOverCDP(url, { timeout: 15000 })
  } catch (error) {
    return coverageGap('cannot connect to the WebView2 CDP endpoint ' + url + ' (' + error.message + '). Requires a dev build with the compile-time webview-debug feature running with the CDP port open.')
  }
  try {
    const version = await (async () => {
      const session = await browser.newBrowserCDPSession()
      try { return await session.send('Browser.getVersion') } finally { await session.detach().catch(() => {}) }
    })()
    const page = identityTools.pickMainPage(browser)
    if (page === null) return coverageGap('the CDP endpoint exposes no page target')
    const markers = await identityTools.readShellMarkers(page)
    const product = String(version?.product ?? '')
    const userAgent = String(version?.userAgent ?? '')
    const isEdge = product.includes('Edg/') || userAgent.includes('Edg/')
    if (!isEdge) {
      console.error('FAIL: this CDP endpoint is not WebView2/Edge (Browser.getVersion has no Edg/): product=' + JSON.stringify(product) + ' userAgent=' + JSON.stringify(userAgent))
      console.error('FAIL: an external Chrome must never pass the WebView2 identity gate (negative control).')
      return 1
    }
    const identity = identityTools.evaluateShellIdentity({ browserVersion: version, markers })
    if (!identity.ok) {
      return coverageGap('the connected Edge/WebView2 is not the webview-debug dev shell: ' + identity.failures.join('; ') + '. Build with --features webview-debug and launch that dev build.')
    }
    console.log('WebView2 identity: product=' + JSON.stringify(product))
    console.log('WebView2 shell markers: ' + JSON.stringify(markers))
    const outcome = await runBoardChecks(page, { mode: 'webview2', opts })
    return finish({
      mode: 'webview2',
      checks: outcome.checks,
      coverageGaps: outcome.coverageGaps,
      evidence: {
        browser: { product, userAgent },
        markers,
        endpoint: url,
        featureAvailable: outcome.featureAvailable,
        archiveSnapshot: outcome.archiveSnapshot,
      },
      reportPath: opts.report,
      opts: { ...opts, url },
    })
  } catch (error) {
    console.error('FAIL: WebView2 a11y probe error: ' + (error.stack || error.message))
    return 1
  }
  // Deliberately no browser.close(): dropping the Node socket leaves the dev app untouched.
}

const USAGE = [
  'Usage: node scripts/verify-a11y-webview2.mjs [options]',
  '',
  '  --self-test          pure evaluator + negative-control unit checks (no browser)',
  '  --self-test-gui      run the board checks in Chrome (harness validation, NOT WebView2 evidence;',
  '                       in this mode --url is the GUI URL, not the CDP endpoint)',
  '  --url <cdp-url>      WebView2 CDP endpoint (default http://127.0.0.1:9333)',
  '  --port <n>           CDP port shortcut (default 9333)',
  '  --report <path>      write the JSON evidence report',
  '  --headed             show the harness Chrome window',
  '  --fixture-cwd <dir>  local throwaway fixture containing ' + A11Y_FIXTURE_MARKER,
  '  --fixture-host-cwd <path>  the same fixture as the GUI host sees it (Windows shell)',
].join(String.fromCharCode(10))

async function main(argv) {
  const opts = parseArgs(argv)
  if (opts.help) {
    console.log(USAGE)
    return 0
  }
  if (opts.selfTest) return selfTest()
  if (opts.selfTestGui) return runGuiHarness(opts)
  return runWebView2(opts)
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const code = await main(process.argv.slice(2))
  process.exit(code)
}
