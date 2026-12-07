#!/usr/bin/env node
// Public-repository content gate.
//
// This is deliberately separate from test-no-personal-paths.mjs: that gate scans
// bundled installer resources, while this one scans everything git tracks in the
// public repository. It fails closed on internal paths and known private strings.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'

const FORBIDDEN_PATHS = [
  /(^|\/)\.agents\//,
  /(^|\/)\.dsh\//,
  /(^|\/)docs\//,
  /(^|\/)KANBAN\.json$/,
  /(^|\/)ENGINEERING-NOTES\.md$/,
]

// Construct private values at runtime so this gate does not itself publish them.
const PRIVATE_HOME = ['/home/', 'karoc'].join('')
const PRIVATE_HANDLE = ['qq', 'wto'].join('')
const PRIVATE_WORKSPACE = ['ji', 'uta'].join('')
const PRIVATE_DEV = ['D:', '\\Dev'].join('')
const PUBLIC_CONTACT_EMAIL = ['aod', 'karoc', '@gmail.com'].join('')
const EMAIL_RX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g

const PRIVATE_STRINGS = [
  { id: 'private-home', needle: PRIVATE_HOME },
  { id: 'private-handle', needle: PRIVATE_HANDLE },
  { id: 'private-workspace', needle: PRIVATE_WORKSPACE },
  { id: 'private-dev-root', needle: PRIVATE_DEV },
]

const ALLOWED_BINARY_EXT = /\.(png|jpe?g|webp|gif|ico|woff2?|ttf|otf|zip|gz|tgz|exe|dll|so|dylib|wasm|pdf)$/i

function trackedFiles(root) {
  return execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)
}

const PUBLIC_EMAIL = /(^|@)users\.noreply\.github\.com$|^noreply@github\.com$/i
const RESERVED_EMAIL = /@(?:example\.(?:com|org|net|invalid)|localhost|invalid|test|local)$/i
const IMAGE_EMAIL = /@(?:2x|3x)\.(?:png|svg|jpg|jpeg)$/i
const isPublicEmail = (email) =>
  PUBLIC_EMAIL.test(email) ||
  RESERVED_EMAIL.test(email) ||
  IMAGE_EMAIL.test(email) ||
  email === PUBLIC_CONTACT_EMAIL ||
  email === 'git@github.com'

function scanEmailText(text) {
  const failures = []
  for (const email of new Set(text.match(EMAIL_RX) || [])) {
    if (!isPublicEmail(email)) failures.push({ file: '<text>', rule: 'private-email' })
  }
  return failures
}

function scanIdentitiesFor(emails) {
  const failures = []
  for (const email of new Set(emails)) {
    if (!isPublicEmail(email)) failures.push({ file: '<git-history>', rule: 'non-public-email' })
  }
  return failures
}

export function scanIdentities(root) {
  const emails = execFileSync('git', ['-C', root, 'log', 'HEAD', '--format=%ae%n%ce'], { encoding: 'utf8' })
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
  return scanIdentitiesFor(emails)
}

export function scanRepo(root) {
  const failures = scanIdentities(root)
  const files = trackedFiles(root)
  for (const file of files) {
    if (FORBIDDEN_PATHS.some((rx) => rx.test(file))) {
      failures.push({ file, rule: 'forbidden-internal-path' })
      continue
    }
    if (ALLOWED_BINARY_EXT.test(file)) continue
    let text
    try {
      text = readFileSync(join(root, file), 'utf8')
    } catch {
      continue
    }
    if (text.includes('\0')) continue
    for (const rule of PRIVATE_STRINGS) {
      if (text.includes(rule.needle)) failures.push({ file, rule: rule.id })
    }
    for (const f of scanEmailText(text)) failures.push({ file, rule: f.rule })
  }
  return { ok: failures.length === 0, files: files.length, failures }
}

export function scanFixture(files) {
  const failures = []
  for (const [file, text] of Object.entries(files)) {
    if (FORBIDDEN_PATHS.some((rx) => rx.test(file))) {
      failures.push({ file, rule: 'forbidden-internal-path' })
      continue
    }
    for (const rule of PRIVATE_STRINGS) {
      if (text.includes(rule.needle)) failures.push({ file, rule: rule.id })
    }
    for (const f of scanEmailText(text)) failures.push({ file, rule: f.rule })
  }
  return { ok: failures.length === 0, failures }
}

function selfTest() {
  const cases = [
    ['clean file', { 'src/a.js': 'const home = "/home/user"' }, true],
    ['internal board', { 'KANBAN.json': '{}' }, false],
    ['internal notes', { '.agents/notes/x.md': 'note' }, false],
    ['internal docs', { 'docs/audit.md': 'audit' }, false],
    ['personal home', { 'README.md': 'see ' + PRIVATE_HOME + '/project' }, false],
    ['personal handle', { 'README.md': 'owner ' + PRIVATE_HANDLE }, false],
    ['internal workspace', { 'README.md': PRIVATE_WORKSPACE + '->4' }, false],
    ['private dev root', { 'README.md': 'cwd ' + PRIVATE_DEV + '\\x' }, false],
    ['public contact email', { 'README.md': PUBLIC_CONTACT_EMAIL }, true],
    ['private email', { 'README.md': 'someone' + '@private-domain.com' }, false],
    ['noreply email', { 'README.md': 'karoc@users.noreply.github.com' }, true],
  ]
  const failures = []
  for (const [name, files, expected] of cases) {
    const r = scanFixture(files)
    if (r.ok !== expected) failures.push(name + ': expected ok=' + expected + ', got ' + r.ok)
  }
  const badEmails = scanIdentitiesFor(['someone' + '@private-domain.com'])
  if (badEmails.length === 0) failures.push('git identity email: expected failure, got pass')
  const goodEmails = scanIdentitiesFor(['karoc@users.noreply.github.com'])
  if (goodEmails.length !== 0) failures.push('git noreply email: expected pass, got failure')
  const publicEmails = scanIdentitiesFor([PUBLIC_CONTACT_EMAIL])
  if (publicEmails.length !== 0) failures.push('public contact email: expected pass, got failure')
  if (failures.length) {
    console.error('SELF-TEST FAILED: ' + failures.join('; '))
    process.exit(1)
  }
  console.log('SELF-TEST OK: ' + cases.length + ' content-gate cases')
}

const root = process.cwd()
if (process.argv.includes('--self-test')) {
  selfTest()
  process.exit(0)
}

const result = scanRepo(root)
if (!result.ok) {
  console.error('FAIL: public-repository content gate')
  for (const f of result.failures) console.error('  - ' + f.file + ' [' + f.rule + ']')
  process.exit(1)
}
console.log('PASS: public-repository content gate (' + result.files + ' tracked files)')
