/**
 * dsh-desktop 72h Windows soak probe — pure analysis layer.
 *
 * Why this module exists (0.29.4 W4)
 * ---------------------------------
 * The soak probe runs every 5 minutes from Windows Task Scheduler and must answer one
 * question without guessing: did the *dev* shell run for a valid 72h with zero
 * unexpected exits/errors, bounded memory, and real (non-agent) usage? The parts that
 * can silently become a lie are the predicates — error-token classification, log
 * offsets, restart whitelisting, boot/window invalidation, memory thresholds, usage
 * scope and report shapes. They live here as pure functions with no fs/network
 * imports and are exercised on Linux by scripts/test-soak-probe.mjs.
 *
 * Privacy contract (plan W4.6): the probe may only emit derived counts/status codes.
 * Raw log lines, log fragments, workspace paths and tokens must never reach JSONL or
 * the summary. The probe re-runs redactSecrets() over every serialized record, so an
 * accidental free-text field still cannot carry a token.
 *
 * @module soak-parse
 */

/** Probe cadence (Windows Task Scheduler repetition). */
export const RUN_INTERVAL_MS = 5 * 60_000
/** Hard probe lifetime from the first run (plan W4.1); a valid-window reset extends it. */
export const LIFETIME_MS = 120 * 3_600_000
/** The soak only counts after this much *valid* window (plan W4.1). */
export const VALID_WINDOW_MS = 72 * 3_600_000
/** Slack added when a reset reopens the window, so the completing run still lands. */
export const LIFETIME_EXTENSION_MS = 3_600_000
/** Memory baseline at T+1h, after startup/WV2 warm-up (plan W4.3). */
export const BASELINE_OFFSET_MS = 3_600_000
/** Slope is a trailing 24h least-squares fit. */
export const SLOPE_WINDOW_MS = 24 * 3_600_000
/** A daily slope is only claimed with this much span ... */
export const SLOPE_MIN_SPAN_MS = 20 * 3_600_000
/** ... and at least this many samples. */
export const SLOPE_MIN_SAMPLES = 4
/** Fail when the trailing-24h slope exceeds this (plan W4.3). */
export const MEMORY_SLOPE_MAX_MIB_PER_DAY = 25
/** Fail when max total RSS exceeds baseline by this (plan W4.3). */
export const MEMORY_MAX_OVER_BASELINE_MIB = 200
/** Usage threshold: cards updated during the soak (plan W4.4). */
export const USAGE_MIN_CARDS = 10
/** Usage threshold: distinct non-agent/Lead/test sourceSessionId values (plan W4.4). */
export const USAGE_MIN_SESSIONS = 3
/** A manager exit preceded by a restart/quit request this close is whitelisted. */
export const RESTART_MATCH_MS = 5 * 60_000
/** Default whitelist window when soak-restarts.json only names a start. */
export const RESTART_DEFAULT_WINDOW_MS = 2 * 3_600_000
/** GET /shell/status timeout; a timeout is a failure, never a pass. */
export const STATUS_TIMEOUT_MS = 5_000
/** One log read is bounded; leftovers are picked up by the next run. */
export const MAX_LOG_CHUNK_BYTES = 8 * 1024 * 1024
/** Per-run scan budget; hitting it is recorded, never silently dropped. */
export const MAX_LOG_BYTES_PER_RUN = 64 * 1024 * 1024
/** Bound state size for a 72h run (864 samples). */
export const MAX_MEMORY_SAMPLES = 2_000
/** Bytes per MiB, spelled out so no reader guesses 1024 vs 1000. */
export const MIB = 1_048_576
/** Scope/state schema versions; a mismatch fails closed. */
export const SCOPE_VERSION = 1
export const STATE_VERSION = 1

/** Error predicates, in priority order. One line yields at most one alert token. */
export const ERROR_TOKEN_RULES = Object.freeze([
  { token: 'manager-exit', re: /\bmanager exit:/ },
  { token: 'watchdog-unresponsive', re: /watchdog:.*UNRESPONSIVE/ },
  { token: 'pageerror', re: /\bpageerror\b/i },
  { token: 'status-error', re: /\bstatus-error\b/ },
  { token: 'panic', re: /\bpanic(?:ked)?\b/i },
  { token: 'fatal', re: /\bfatal\b/i },
  { token: 'uncaught', re: /\buncaught(?:Exception|ExceptionInPromise|Rejection)?\b/i },
])

/** Token names in priority order (report schemas/tests). */
export const ERROR_TOKENS = Object.freeze(ERROR_TOKEN_RULES.map((rule) => rule.token))

/**
 * Redact credential-shaped text. Every record the probe writes passes through this.
 * @param {unknown} input - arbitrary text (non-strings are stringified).
 * @returns {string} text with credentials replaced by stable markers.
 */
export function redactSecrets(input) {
  let text = typeof input === 'string' ? input : String(input ?? '')
  text = text.replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, '[redacted-pem]')
  text = text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
  text = text.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/-]{8,}=*/gi, '$1 [redacted]')
  text = text.replace(
    /(\b(?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|secret|password|passwd|authorization|token)\b\s*[=:]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;&]+)/gi,
    '$1[redacted]',
  )
  text = text.replace(/([?&](?:token|access_token|refresh_token|api_key|apikey|key|sig|signature|code|auth)=)[^&\s#]+/gi, '$1[redacted]')
  text = text.replace(
    /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{8,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16})\b/g,
    '[redacted-key]',
  )
  text = text.replace(/\b[A-Fa-f0-9]{40,}\b/g, '[redacted-hex]')
  text = text.replace(/\b[A-Za-z0-9+/_-]{48,}={0,2}\b/g, '[redacted-blob]')
  return text
}

/**
 * Whether a value would change under redaction.
 * @param {unknown} input - value to inspect.
 * @returns {boolean} true when credential material is present.
 */
export function containsSecret(input) {
  const text = typeof input === 'string' ? input : JSON.stringify(input)
  return redactSecrets(text) !== text
}

/**
 * Classify one log line. The NODE_OPTIONS preamble contains
 * --report-on-fatalerror and --report-uncaught-exception; matching those would make
 * every run look fatal (the dev log really carries 122 such lines), so the whole
 * line is excluded rather than just the words.
 * @param {string} line - one complete log line.
 * @returns {{alert: boolean, token: string|null, tokens: string[], excluded: boolean, reason: string|null}}
 */
export function classifyErrorLine(line) {
  const text = String(line ?? '')
  const empty = { alert: false, token: null, tokens: [], excluded: false, reason: null }
  if (text.trim() === '') return empty
  if (/NODE_OPTIONS/.test(text) && /--report-on-fatalerror/.test(text)) {
    return { alert: false, token: null, tokens: [], excluded: true, reason: 'node-options-report-flag' }
  }
  const tokens = []
  for (const rule of ERROR_TOKEN_RULES) if (rule.re.test(text)) tokens.push(rule.token)
  if (tokens.length === 0) return empty
  return { alert: true, token: tokens[0], tokens, excluded: false, reason: null }
}

/**
 * Parse the timestamp a log line starts with. manager.log uses ISO-8601Z;
 * dsh-desktop-session.log uses `[epoch]`.
 * @param {string} line - one log line.
 * @returns {number|null} epoch milliseconds or null.
 */
export function parseTimestampMs(line) {
  const text = String(line ?? '')
  const epoch = /^\[(\d{10,13})\]/.exec(text)
  if (epoch) {
    const value = Number(epoch[1])
    if (!Number.isFinite(value)) return null
    return epoch[1].length >= 13 ? value : value * 1000
  }
  const iso = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z)\s/.exec(text)
  if (iso) {
    const value = Date.parse(iso[1])
    return Number.isFinite(value) ? value : null
  }
  return null
}

/**
 * Split text into complete lines plus a trailing partial line. The probe never stores
 * the partial line (it could contain a token); it stores the offset up to the last
 * complete newline and re-reads the partial line next run.
 * @param {string} text - decoded chunk.
 * @param {string} [carry] - partial line from the previous chunk.
 * @returns {{lines: string[], carry: string}}
 */
export function splitLinesWithCarry(text, carry = '') {
  const joined = String(carry ?? '') + String(text ?? '')
  const parts = joined.split(/\r?\n/)
  const rest = parts.pop() ?? ''
  return { lines: parts, carry: rest }
}

/**
 * Parse a lifecycle line written by the shell (tray/bridge restart or quit).
 * @param {string} line - one log line.
 * @returns {{at: number|null, action: string, source: string}|null}
 */
export function parseLifecycleLine(line) {
  const m = /\b(restart|quit) requested by ([A-Za-z0-9_-]+) path=/.exec(String(line ?? ''))
  if (!m) return null
  return { at: parseTimestampMs(line), action: m[1], source: m[2] }
}

/**
 * Parse a manager-exit line (session log), returning derived fields only.
 * @param {string} line - one log line.
 * @returns {{at: number|null, generation: number|null, pid: number|null, code: number|null, detectedBy: string|null}|null}
 */
export function parseManagerExit(line) {
  const m = /manager exit: gen=(\d+) pid=(\d+) code=(None|Some\((-?\d+)\)) detectedBy=([A-Za-z0-9_-]+)/.exec(String(line ?? ''))
  if (!m) return null
  return {
    at: parseTimestampMs(line),
    generation: Number(m[1]),
    pid: Number(m[2]),
    code: m[3] === 'None' ? null : Number(m[4]),
    detectedBy: m[5],
  }
}

/**
 * Scan a decoded log chunk. Never returns raw line text.
 * @param {string} text - decoded chunk.
 * @param {{carry?: string}} [options] - partial line from the previous chunk.
 * @returns {{lines: number, alerts: {token: string, at: number|null}[], byToken: Record<string, number>, excluded: number, lifecycle: {at: number|null, action: string, source: string}[], carry: string}}
 */
export function scanLogText(text, options = {}) {
  const { lines, carry } = splitLinesWithCarry(text, options.carry ?? '')
  const alerts = []
  const byToken = {}
  const lifecycle = []
  let excluded = 0
  for (const line of lines) {
    const cls = classifyErrorLine(line)
    if (cls.excluded) {
      excluded += 1
      continue
    }
    if (cls.alert) {
      const at = parseTimestampMs(line)
      alerts.push({ token: cls.token, at })
      byToken[cls.token] = (byToken[cls.token] ?? 0) + 1
    }
    const life = parseLifecycleLine(line)
    if (life) lifecycle.push(life)
  }
  return { lines: lines.length, alerts, byToken, excluded, lifecycle, carry }
}

/**
 * Parse an ISO/epoch timestamp from a whitelist entry.
 * @param {unknown} value - ISO string or epoch seconds/milliseconds.
 * @returns {number|null} epoch milliseconds.
 */
export function parseWhen(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value
  if (typeof value !== 'string' || value.trim() === '') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Validate soak-restarts.json. A malformed file fails closed because a crash could
 * otherwise be talked away.
 * @param {unknown} raw - parsed JSON.
 * @returns {{ok: boolean, errors: string[], entries: {fromMs: number, toMs: number}[]}}
 */
export function parseRestartFile(raw) {
  const errors = []
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['not-an-object'], entries: [] }
  }
  if (raw.version !== 1) return { ok: false, errors: ['version-mismatch'], entries: [] }
  const list = Array.isArray(raw.restarts) ? raw.restarts : null
  if (!list) return { ok: false, errors: ['restarts-not-an-array'], entries: [] }
  const entries = []
  if (list.length > 200) errors.push('too-many-entries')
  list.slice(0, 200).forEach((entry, index) => {
    const label = `entry-${index}`
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`${label}:not-an-object`)
      return
    }
    const fromMs = parseWhen(entry.from)
    if (fromMs === null) {
      errors.push(`${label}:from-invalid`)
      return
    }
    const toMs = entry.to === undefined ? fromMs + RESTART_DEFAULT_WINDOW_MS : parseWhen(entry.to)
    if (toMs === null) {
      errors.push(`${label}:to-invalid`)
      return
    }
    if (toMs <= fromMs) {
      errors.push(`${label}:to-not-after-from`)
      return
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '') {
      errors.push(`${label}:reason-required`)
      return
    }
    entries.push({ fromMs, toMs })
  })
  return { ok: errors.length === 0, errors, entries }
}

/**
 * Whether an instant falls inside any user-declared restart window.
 * @param {number|null} atMs - instant.
 * @param {{fromMs: number, toMs: number}[]} entries - parsed whitelist.
 * @returns {boolean}
 */
export function isWithinRestartWindow(atMs, entries) {
  if (!Number.isFinite(atMs) || !Array.isArray(entries)) return false
  return entries.some((entry) => atMs >= entry.fromMs && atMs <= entry.toMs)
}

/**
 * Decide whether a manager exit is expected (tray restart, user quit, or a declared
 * restart window). An exit without evidence stays an alert.
 * @param {{exitAt: number|null, lifecycle: {at: number|null, action: string, source: string}[], entries: {fromMs: number, toMs: number}[], nowMs: number}} input - evidence.
 * @returns {{whitelisted: boolean, via: 'lifecycle'|'restart-file'|null}}
 */
export function isWhitelistedManagerExit({ exitAt, lifecycle, entries, nowMs }) {
  if (Number.isFinite(exitAt)) {
    for (const life of lifecycle ?? []) {
      if (!Number.isFinite(life.at)) continue
      const delta = exitAt - life.at
      if (delta >= -5_000 && delta <= RESTART_MATCH_MS) return { whitelisted: true, via: 'lifecycle' }
    }
    if (isWithinRestartWindow(exitAt, entries ?? [])) return { whitelisted: true, via: 'restart-file' }
  }
  if (isWithinRestartWindow(nowMs, entries ?? [])) return { whitelisted: true, via: 'restart-file' }
  return { whitelisted: false, via: null }
}

/**
 * Normalize a path for comparison. Windows soak paths are case-insensitive and may mix
 * separators; everything is compared after separator folding and lower-casing.
 * @param {string} value - path.
 * @returns {string} comparable key ('' for invalid input).
 */
export function pathKey(value) {
  if (typeof value !== 'string' || value.trim() === '') return ''
  return value.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * Whether a path is absolute (POSIX, Windows drive or UNC).
 * @param {string} value - path.
 * @returns {boolean}
 */
export function isAbsolutePath(value) {
  if (typeof value !== 'string' || value.trim() === '') return false
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value)
}

/**
 * Whether a comparable path key is the parent itself or inside it (segment boundary).
 * @param {string} childKey - normalized child path.
 * @param {string} parentKey - normalized parent path.
 * @returns {boolean}
 */
export function isPathKeyUnder(childKey, parentKey) {
  if (!childKey || !parentKey) return false
  return childKey === parentKey || childKey.startsWith(`${parentKey}/`)
}

/**
 * DSH's session project directory key (mirrors @deepseek-ai/dsh-session-persistence-sqlite
 * paths.ts projectKey) so the soak can map session directories to workspaces.
 * @param {string} cwd - absolute workspace path.
 * @returns {string} `--<readable>--` directory name.
 */
export function projectKey(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

/**
 * Validate soak-scope.json (W4.4). Unknown keys are ignored; invalid shape fails closed.
 * @param {unknown} raw - parsed JSON.
 * @returns {{ok: boolean, errors: string[], scope: {workspaces: {path: string, key: string}[], fixtureRoots: {path: string, key: string}[], excludeSessionIds: string[], excludeSessionPrefixes: string[], excludeTitlePrefixes: string[], userConfirmed: boolean}}}
 */
export function validateScope(raw) {
  const errors = []
  const scope = {
    workspaces: [],
    fixtureRoots: [],
    excludeSessionIds: [],
    excludeSessionPrefixes: [],
    excludeTitlePrefixes: [],
    userConfirmed: false,
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['not-an-object'], scope }
  }
  if (raw.version !== SCOPE_VERSION) errors.push('version-mismatch')
  const readPaths = (value, label) => {
    if (value === undefined) return []
    if (!Array.isArray(value)) {
      errors.push(`${label}-not-an-array`)
      return []
    }
    const out = []
    const seen = new Set()
    for (const entry of value) {
      if (typeof entry !== 'string' || entry.trim() === '') {
        errors.push(`${label}-entry-invalid`)
        continue
      }
      if (!isAbsolutePath(entry)) {
        errors.push(`${label}-entry-not-absolute`)
        continue
      }
      const key = pathKey(entry)
      if (seen.has(key)) {
        errors.push(`${label}-entry-duplicate`)
        continue
      }
      seen.add(key)
      out.push({ path: entry.trim(), key })
    }
    return out
  }
  const readStrings = (value, label) => {
    if (value === undefined) return []
    if (!Array.isArray(value)) {
      errors.push(`${label}-not-an-array`)
      return []
    }
    const out = []
    for (const entry of value) {
      if (typeof entry !== 'string' || entry.trim() === '') {
        errors.push(`${label}-entry-invalid`)
        continue
      }
      out.push(entry.trim())
    }
    return out
  }
  scope.workspaces = readPaths(raw.workspaces, 'workspaces')
  scope.fixtureRoots = readPaths(raw.fixtureRoots, 'fixtureRoots')
  if (raw.workspaces === undefined) errors.push('workspaces-required')
  else if (scope.workspaces.length === 0 && !errors.includes('workspaces-not-an-array')) errors.push('workspaces-empty')
  scope.excludeSessionIds = readStrings(raw.excludeSessionIds, 'excludeSessionIds')
  scope.excludeSessionPrefixes = readStrings(raw.excludeSessionPrefixes, 'excludeSessionPrefixes')
  scope.excludeTitlePrefixes = readStrings(raw.excludeTitlePrefixes, 'excludeTitlePrefixes')
  if (typeof raw.userConfirmed !== 'boolean') errors.push('userConfirmed-required-boolean')
  scope.userConfirmed = raw.userConfirmed === true
  for (const workspace of scope.workspaces) {
    for (const root of scope.fixtureRoots) {
      if (isPathKeyUnder(workspace.key, root.key)) errors.push('workspace-also-fixture')
    }
  }
  return { ok: errors.length === 0, errors, scope }
}

/**
 * Classify a workspace against the scope: user-allowlisted, fixture (ignored but
 * legitimate), or unknown (fail-closed).
 * @param {string} workspace - absolute workspace path.
 * @param {{workspaces: {path: string, key: string}[], fixtureRoots: {path: string, key: string}[]}} scope - validated scope.
 * @returns {'allow'|'fixture'|'unknown'}
 */
export function classifyWorkspacePath(workspace, scope) {
  const key = pathKey(workspace)
  if (!key) return 'unknown'
  for (const root of scope?.fixtureRoots ?? []) if (isPathKeyUnder(key, root.key)) return 'fixture'
  for (const entry of scope?.workspaces ?? []) if (entry.key === key) return 'allow'
  return 'unknown'
}

/**
 * Classify a DSH session project directory key against the scope.
 * @param {string} key - `--...--` project directory name.
 * @param {{workspaces: {path: string, key: string}[], fixtureRoots: {path: string, key: string}[]}} scope - validated scope.
 * @returns {'allow'|'fixture'|'unknown'}
 */
export function classifySessionProjectKey(key, scope) {
  if (typeof key !== 'string' || key === '') return 'unknown'
  for (const workspace of scope?.workspaces ?? []) if (projectKey(workspace.path) === key) return 'allow'
  for (const root of scope?.fixtureRoots ?? []) {
    const rootKey = projectKey(root.path)
    const base = rootKey.endsWith('--') ? rootKey.slice(0, -2) : rootKey
    if (key === rootKey) return 'fixture'
    if (key.startsWith(base) && key[base.length] === '-') return 'fixture'
  }
  return 'unknown'
}

/**
 * Whether a session id is excluded from usage evidence.
 * @param {string} id - card.sourceSessionId.
 * @param {{excludeSessionIds: string[], excludeSessionPrefixes: string[]}} scope - validated scope.
 * @returns {boolean}
 */
export function isExcludedSessionId(id, scope) {
  if (typeof id !== 'string' || id === '') return false
  if ((scope?.excludeSessionIds ?? []).includes(id)) return true
  return (scope?.excludeSessionPrefixes ?? []).some((prefix) => id.startsWith(prefix))
}

/**
 * Whether a card title was written by a test fixture (excluded from usage).
 * @param {string} title - card title.
 * @param {{excludeTitlePrefixes: string[]}} scope - validated scope.
 * @returns {boolean}
 */
export function isExcludedTitle(title, scope) {
  if (typeof title !== 'string' || title === '') return false
  return (scope?.excludeTitlePrefixes ?? []).some((prefix) => title.startsWith(prefix))
}

/**
 * Count in-window card activity for one board. Titles/descriptions are never returned —
 * only counts and the distinct session ids needed for the union.
 * @param {unknown} raw - parsed KANBAN.json.
 * @param {{workspaceClass: 'allow'|'fixture', scope: object, windowStartMs: number, nowMs: number}} options - context.
 * @returns {{ok: boolean, error: string|null, cards: number, sessionIds: string[], excludedCards: number, unattributedCards: number, skipped: boolean}}
 */
export function countUsageFromBoard(raw, { workspaceClass, scope, windowStartMs, nowMs }) {
  const empty = { ok: false, error: null, cards: 0, sessionIds: [], excludedCards: 0, unattributedCards: 0, skipped: false }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.cards)) {
    return { ...empty, error: 'board-shape' }
  }
  if (workspaceClass === 'fixture') return { ...empty, ok: true, skipped: true }
  if (workspaceClass !== 'allow') return { ...empty, error: 'workspace-class' }
  const sessionIds = new Set()
  let cards = 0
  let excludedCards = 0
  let unattributedCards = 0
  const futureLimit = nowMs + 5 * 60_000
  for (const card of raw.cards) {
    if (card === null || typeof card !== 'object' || typeof card.updatedAt !== 'number' || !Number.isFinite(card.updatedAt)) {
      return { ...empty, error: 'card-shape' }
    }
    if (card.updatedAt < windowStartMs || card.updatedAt > futureLimit) continue
    if (isExcludedTitle(card.title, scope)) {
      excludedCards += 1
      continue
    }
    if (isExcludedSessionId(card.sourceSessionId, scope)) {
      excludedCards += 1
      continue
    }
    cards += 1
    if (typeof card.sourceSessionId === 'string' && card.sourceSessionId !== '') sessionIds.add(card.sourceSessionId)
    else unattributedCards += 1
  }
  return { ok: true, error: null, cards, sessionIds: [...sessionIds].sort(), excludedCards, unattributedCards, skipped: false }
}

/**
 * Evaluate observed session project directories. An unknown directory with activity
 * inside the window means the scope is incomplete, so usage is invalid (fail-closed).
 * @param {{scope: object, sessionProjects: {key: string, latestActivityAt: number|null}[], windowStartMs: number}} input - observed projects.
 * @returns {{allowProjects: number, fixtureProjects: number, unknownActive: number, unknownUnverifiable: number, unresolvedProjects: number}}
 */
export function classifyObservedWorkspaces({ scope, sessionProjects, windowStartMs }) {
  let allowProjects = 0
  let fixtureProjects = 0
  let unknownActive = 0
  let unknownUnverifiable = 0
  let unresolvedProjects = 0
  for (const project of sessionProjects ?? []) {
    const cls = classifySessionProjectKey(project?.key, scope)
    if (cls === 'allow') { allowProjects += 1; continue }
    if (cls === 'fixture') { fixtureProjects += 1; continue }
    unresolvedProjects += 1
    if (!Number.isFinite(project?.latestActivityAt)) unknownUnverifiable += 1
    else if (project.latestActivityAt >= windowStartMs) unknownActive += 1
  }
  return { allowProjects, fixtureProjects, unknownActive, unknownUnverifiable, unresolvedProjects }
}

/**
 * Combine per-board counts and observed project classes into the usage result.
 * @param {{boards: {workspaceClass: 'allow'|'fixture', result: object}[], scope: object, observed: object, enabled: boolean}} input - evidence.
 * @returns {{valid: boolean, pass: boolean, cards: number, distinctSessions: number, excludedCards: number, unattributedCards: number, boards: number, unknownActive: number, unknownUnverifiable: number, scopeConfirmed: boolean, errors: string[]}}
 */
export function evaluateUsage({ boards, scope, observed, enabled }) {
  const errors = []
  let cards = 0
  let excludedCards = 0
  let unattributedCards = 0
  const sessions = new Set()
  let countedBoards = 0
  for (const entry of boards ?? []) {
    if (!entry?.result?.ok) {
      errors.push(`board:${entry?.result?.error ?? 'unreadable'}`)
      continue
    }
    if (entry.result.skipped) continue
    countedBoards += 1
    cards += entry.result.cards
    excludedCards += entry.result.excludedCards
    unattributedCards += entry.result.unattributedCards
    for (const id of entry.result.sessionIds) sessions.add(id)
  }
  if (observed?.unknownActive > 0) errors.push('unknown-workspace-active')
  if (observed?.unknownUnverifiable > 0) errors.push('unknown-workspace-unverifiable')
  const scopeConfirmed = scope?.userConfirmed === true
  const valid = errors.length === 0
  const pass = enabled && valid && scopeConfirmed
    && cards >= USAGE_MIN_CARDS && sessions.size >= USAGE_MIN_SESSIONS
  return {
    valid,
    pass,
    cards,
    distinctSessions: sessions.size,
    excludedCards,
    unattributedCards,
    boards: countedBoards,
    unknownActive: observed?.unknownActive ?? 0,
    unknownUnverifiable: observed?.unknownUnverifiable ?? 0,
    scopeConfirmed,
    errors,
  }
}

/**
 * Least-squares slope in MiB/day over the trailing 24h, or null when the evidence is
 * too thin to claim a daily rate.
 * @param {{at: number, totalMiB: number}[]} samples - memory samples.
 * @param {number} nowMs - evaluation instant.
 * @returns {number|null}
 */
export function trailingDailySlopeMiB(samples, nowMs) {
  const points = (samples ?? [])
    .filter((s) => Number.isFinite(s?.at) && Number.isFinite(s?.totalMiB) && s.at >= nowMs - SLOPE_WINDOW_MS && s.at <= nowMs)
    .sort((a, b) => a.at - b.at)
  if (points.length < SLOPE_MIN_SAMPLES) return null
  const spanMs = points[points.length - 1].at - points[0].at
  if (!(spanMs >= SLOPE_MIN_SPAN_MS)) return null
  const meanX = points.reduce((sum, p) => sum + (p.at - points[0].at), 0) / points.length
  const meanY = points.reduce((sum, p) => sum + p.totalMiB, 0) / points.length
  let num = 0
  let den = 0
  for (const point of points) {
    const dx = (point.at - points[0].at) - meanX
    num += dx * (point.totalMiB - meanY)
    den += dx * dx
  }
  if (!(den > 0)) return null
  return (num / den) * 86_400_000
}

/**
 * Memory evaluation: baseline at T+1h, max over the window, trailing-24h slope.
 * Status `pending-*` is normal early; a completed soak must be `ok`.
 * @param {{samples: {at: number, totalMiB: number}[], windowStartMs: number, nowMs: number}} input - samples and clock.
 * @returns {{status: 'pending-baseline'|'pending-slope'|'insufficient'|'ok'|'exceeded', baselineMiB: number|null, maxMiB: number|null, slopeMiBPerDay: number|null, overBaselineMiB: number|null, samples: number, reasons: string[]}}
 */
export function evaluateMemory({ samples, windowStartMs, nowMs }) {
  const clean = (samples ?? [])
    .filter((s) => Number.isFinite(s?.at) && Number.isFinite(s?.totalMiB))
    .sort((a, b) => a.at - b.at)
  const reasons = []
  if (clean.length === 0) {
    return { status: 'insufficient', baselineMiB: null, maxMiB: null, slopeMiBPerDay: null, overBaselineMiB: null, samples: 0, reasons: ['no-samples'] }
  }
  const baselineSample = clean.find((s) => s.at >= windowStartMs + BASELINE_OFFSET_MS)
  const baselineMiB = baselineSample ? baselineSample.totalMiB : null
  const maxMiB = Math.max(...clean.map((s) => s.totalMiB))
  const slopeMiBPerDay = trailingDailySlopeMiB(clean, nowMs)
  const overBaselineMiB = baselineMiB === null ? null : maxMiB - baselineMiB
  const elapsedMs = nowMs - windowStartMs
  if (baselineMiB === null) {
    const status = elapsedMs < BASELINE_OFFSET_MS ? 'pending-baseline' : 'insufficient'
    if (status === 'insufficient') reasons.push('baseline-missing')
    return { status, baselineMiB, maxMiB, slopeMiBPerDay, overBaselineMiB, samples: clean.length, reasons }
  }
  if (slopeMiBPerDay === null) {
    const status = elapsedMs < SLOPE_WINDOW_MS ? 'pending-slope' : 'insufficient'
    if (status === 'insufficient') reasons.push('slope-missing')
    return { status, baselineMiB, maxMiB, slopeMiBPerDay, overBaselineMiB, samples: clean.length, reasons }
  }
  if (slopeMiBPerDay > MEMORY_SLOPE_MAX_MIB_PER_DAY) reasons.push('slope-over-threshold')
  if (overBaselineMiB > MEMORY_MAX_OVER_BASELINE_MIB) reasons.push('max-over-baseline')
  return {
    status: reasons.length > 0 ? 'exceeded' : 'ok',
    baselineMiB,
    maxMiB,
    slopeMiBPerDay,
    overBaselineMiB,
    samples: clean.length,
    reasons,
  }
}

/**
 * Sum working sets for a process snapshot. Child processes may legitimately exit
 * between listing and sampling; their missing working sets are counted, not guessed.
 * @param {{pid: number, name: string, ws: number|undefined}[]} processes - selected processes.
 * @returns {{totalBytes: number, byPid: Record<number, number>, missing: number}}
 */
export function sumWorkingSets(processes) {
  const byPid = {}
  let totalBytes = 0
  let missing = 0
  for (const proc of processes ?? []) {
    if (typeof proc?.ws === 'number' && Number.isFinite(proc.ws) && proc.ws > 0) {
      byPid[proc.pid] = proc.ws
      totalBytes += proc.ws
    } else {
      missing += 1
    }
  }
  return { totalBytes, byPid, missing }
}

/**
 * Extract `--runtime-dir`/`--bridge-port` from a manager command line.
 * @param {string} commandLine - Windows process command line.
 * @returns {{runtimeDir: string|null, bridgePort: number|null}}
 */
export function parseManagerCommandLine(commandLine) {
  const text = String(commandLine ?? '')
  const runtime = /--runtime-dir\s+(?:"([^"]+)"|(\S+))/i.exec(text)
  const port = /--bridge-port\s+(\d+)/i.exec(text)
  const runtimeDir = runtime ? (runtime[1] ?? runtime[2] ?? null) : null
  const bridgePort = port ? Number(port[1]) : null
  return {
    runtimeDir: runtimeDir && runtimeDir.trim() !== '' ? runtimeDir : null,
    bridgePort: Number.isInteger(bridgePort) && bridgePort > 0 ? bridgePort : null,
  }
}

/**
 * Select the dev run's process set: manager matched by `--runtime-dir`, its parent
 * shell, node descendants of the manager, and msedgewebview2 descendants of the shell
 * (WebView2 renderers are NOT node children — see the plan's assumption ledger).
 * @param {{processes: {pid: number, ppid: number, name: string, cmd?: string, ws?: number}[]}} snapshot - process snapshot.
 * @param {{runtimeDir: string, shellExe?: string}} options - target dev run.
 * @returns {{ok: boolean, errors: string[], warnings: string[], shell: object|null, manager: object|null, nodeProcesses: object[], webviewProcesses: object[], rendererCount: number, gpuCount: number, bridgePort: number|null, selected: object[]}}
 */
export function selectSoakProcesses(snapshot, { runtimeDir, shellExe = 'dsh-desktop-dev.exe' }) {
  const errors = []
  const warnings = []
  const empty = { ok: false, errors, warnings, shell: null, manager: null, nodeProcesses: [], webviewProcesses: [], rendererCount: 0, gpuCount: 0, bridgePort: null, selected: [] }
  const processes = Array.isArray(snapshot?.processes) ? snapshot.processes : []
  if (processes.length === 0) return { ...empty, errors: ['process-list-empty'] }
  const byPid = new Map()
  for (const proc of processes) {
    if (!Number.isInteger(proc?.pid) || proc.pid <= 0) continue
    byPid.set(proc.pid, proc)
  }
  const runtimeKey = pathKey(runtimeDir)
  if (!runtimeKey) errors.push('runtime-dir-invalid')
  const managers = processes.filter((proc) => {
    const name = String(proc?.name ?? '').toLowerCase()
    const cmd = String(proc?.cmd ?? '')
    if (!/^node(\.exe)?$/.test(name)) return false
    if (!/(^|[\s"'\\/])server-manager\.mjs\b/.test(cmd)) return false
    const parsed = parseManagerCommandLine(cmd)
    return parsed.runtimeDir !== null && pathKey(parsed.runtimeDir) === runtimeKey
  })
  let manager = null
  if (managers.length === 1) manager = managers[0]
  else if (managers.length === 0) errors.push('manager-not-found')
  else errors.push('manager-ambiguous')
  let shell = null
  if (manager) {
    shell = byPid.get(manager.ppid) ?? null
    if (!shell) errors.push('shell-not-found')
  } else {
    const candidates = processes.filter((proc) => String(proc?.name ?? '').toLowerCase() === shellExe.toLowerCase())
    if (candidates.length === 1) shell = candidates[0]
    else if (candidates.length === 0) errors.push('shell-not-found')
    else errors.push('shell-ambiguous')
  }
  const descendantsOf = (rootPid) => {
    const children = new Map()
    for (const proc of processes) {
      if (!children.has(proc.ppid)) children.set(proc.ppid, [])
      children.get(proc.ppid).push(proc)
    }
    const out = []
    const seen = new Set([rootPid])
    const queue = [rootPid]
    while (queue.length > 0 && out.length < 5_000) {
      const pid = queue.shift()
      for (const child of children.get(pid) ?? []) {
        if (seen.has(child.pid)) continue
        seen.add(child.pid)
        out.push(child)
        queue.push(child.pid)
      }
    }
    return out
  }
  const nodeProcesses = manager
    ? descendantsOf(manager.pid).filter((proc) => /^node\.exe$/i.test(String(proc.name ?? '')))
    : []
  const webviewProcesses = shell
    ? descendantsOf(shell.pid).filter((proc) => String(proc.name ?? '').toLowerCase() === 'msedgewebview2.exe')
    : []
  const rendererCount = webviewProcesses.filter((proc) => /--type=renderer\b/.test(String(proc.cmd ?? ''))).length
  const gpuCount = webviewProcesses.filter((proc) => /--type=gpu-process\b/.test(String(proc.cmd ?? ''))).length
  if (shell && webviewProcesses.length === 0) warnings.push('webview-not-found')
  if (shell && rendererCount === 0) warnings.push('webview-renderer-not-found')
  const bridgePort = manager ? parseManagerCommandLine(manager.cmd).bridgePort : null
  if (manager && bridgePort === null) errors.push('bridge-port-missing')
  const selected = [shell, manager, ...nodeProcesses, ...webviewProcesses].filter(Boolean)
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    shell,
    manager,
    nodeProcesses,
    webviewProcesses,
    rendererCount,
    gpuCount,
    bridgePort,
    selected,
  }
}

/**
 * Derive liveness facts from a /shell/status response. Only derived values leave this
 * function: lastError content and evidence paths are intentionally dropped.
 * @param {{httpStatus: number|null, payload: unknown, error: string|null}} response - HTTP or fixture result.
 * @returns {{reachable: boolean, httpStatus: number|null, error: string|null, managerAlive: boolean|null, managerPid: number|null, phase: string|null, lastErrorPresent: boolean, lastErrorBytes: number, lastManagerExit: {at: number, code: number|null, detectedBy: string|null}|null, alerts: string[]}}
 */
export function summarizeShellStatus({ httpStatus, payload, error }) {
  const alerts = []
  const base = {
    reachable: false,
    httpStatus: Number.isInteger(httpStatus) ? httpStatus : null,
    error: error ?? null,
    managerAlive: null,
    managerPid: null,
    phase: null,
    lastErrorPresent: false,
    lastErrorBytes: 0,
    lastManagerExit: null,
    alerts,
  }
  if (error) {
    alerts.push(error === 'timeout' ? 'liveness-timeout' : 'liveness-unreachable')
    return base
  }
  if (httpStatus !== 200) {
    alerts.push('liveness-http-status')
    return { ...base, reachable: true }
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    alerts.push('liveness-payload-invalid')
    return { ...base, reachable: true }
  }
  const managerAlive = payload.managerAlive === true
  const managerPid = Number.isInteger(payload.managerPid) ? payload.managerPid : null
  if (!managerAlive) alerts.push('manager-not-alive')
  if (managerPid === null) alerts.push('manager-pid-missing')
  const lastError = payload.lastError
  const lastErrorPresent = lastError !== null && lastError !== undefined
  let lastErrorBytes = 0
  if (lastErrorPresent) {
    alerts.push('last-error-present')
    const text = typeof lastError === 'string' ? lastError : JSON.stringify(lastError)
    lastErrorBytes = new TextEncoder().encode(String(text ?? '')).length
  }
  let lastManagerExit = null
  const exit = payload.lastManagerExit
  if (exit !== null && typeof exit === 'object' && Number.isFinite(exit.at)) {
    lastManagerExit = {
      at: exit.at < 1e12 ? exit.at * 1000 : exit.at,
      code: Number.isInteger(exit.code) ? exit.code : null,
      detectedBy: typeof exit.detectedBy === 'string' ? exit.detectedBy : null,
    }
  }
  return {
    ...base,
    reachable: true,
    managerAlive,
    managerPid,
    phase: typeof payload.managerPhase === 'string' ? payload.managerPhase : null,
    lastErrorPresent,
    lastErrorBytes,
    lastManagerExit,
    alerts,
  }
}

/**
 * Decide the validity window across runs. A boot id or login-session change reopens
 * the 72h window; it is whitelisted only when the user declared the restart (or a
 * lifecycle restart covers the gap) — otherwise it is an unexpected reset.
 * @param {{previous: {windowStartMs: number, bootRef: string, loginSession: string|number|null, lastRunMs: number}|null, current: {nowMs: number, bootRef: string, loginSession: string|number|null, entries: {fromMs: number, toMs: number}[]}}} input - clock/boot evidence.
 * @returns {{reset: boolean, windowStartMs: number, reasons: string[], unexpected: boolean, whitelisted: boolean}}
 */
export function decideWindow({ previous, current }) {
  if (!previous) {
    return { reset: true, windowStartMs: current.nowMs, reasons: ['initialize'], unexpected: false, whitelisted: true }
  }
  const reasons = []
  if (String(previous.bootRef ?? '') !== String(current.bootRef ?? '')) reasons.push('boot-changed')
  if (String(previous.loginSession ?? '') !== String(current.loginSession ?? '')) reasons.push('login-session-changed')
  if (String(previous.bootRef ?? '') === '' || String(current.bootRef ?? '') === '') reasons.push('boot-ref-missing')
  if (reasons.length === 0) {
    return { reset: false, windowStartMs: previous.windowStartMs, reasons: [], unexpected: false, whitelisted: false }
  }
  const whitelisted = isWithinRestartWindow(previous.lastRunMs, current.entries ?? [])
    || isWithinRestartWindow(current.nowMs, current.entries ?? [])
  return {
    reset: true,
    windowStartMs: current.nowMs,
    reasons,
    unexpected: !whitelisted,
    whitelisted,
  }
}

/**
 * Probe lifetime: 120h from the first run, automatically extended when a reset
 * reopens the window so the completing run is not cut off.
 * @param {{firstRunMs: number, windowStartMs: number, nowMs: number}} input - clocks.
 * @returns {{lifetimeEndMs: number, baseEndMs: number, extended: boolean, expired: boolean, remainingMs: number}}
 */
export function decideLifetime({ firstRunMs, windowStartMs, nowMs }) {
  const baseEndMs = firstRunMs + LIFETIME_MS
  const requiredEndMs = windowStartMs + VALID_WINDOW_MS + LIFETIME_EXTENSION_MS
  const lifetimeEndMs = Math.max(baseEndMs, requiredEndMs)
  return {
    lifetimeEndMs,
    baseEndMs,
    extended: lifetimeEndMs > baseEndMs,
    expired: nowMs >= lifetimeEndMs,
    remainingMs: lifetimeEndMs - nowMs,
  }
}

/**
 * Whether the valid 72h window has completed.
 * @param {{windowStartMs: number, nowMs: number}} input - clocks.
 * @returns {{complete: boolean, elapsedMs: number, remainingMs: number}}
 */
export function decideWindowCompletion({ windowStartMs, nowMs }) {
  const elapsedMs = nowMs - windowStartMs
  return { complete: elapsedMs >= VALID_WINDOW_MS, elapsedMs, remainingMs: Math.max(0, VALID_WINDOW_MS - elapsedMs) }
}

/**
 * Build the final verdict. PASS requires a completed window, zero unwhitelisted
 * alerts, zero probe errors, `ok` memory, confirmed scope with usage thresholds met,
 * a valid restart file and a WebView2 renderer observed. Anything unmeasurable is a
 * failure: null/empty/insufficient data cannot yield PASS. IDLE is the honest result
 * when only usage is missing; SIMULATED can never be PASS.
 * @param {{simulated: boolean, probeErrors: number, alertsTotal: number, windowComplete: boolean, lifetimeExpired: boolean, memoryStatus: string, usage: object, usageEnabled: boolean, rendererSeen: boolean, restartsInvalid: boolean}} input - evidence.
 * @returns {{verdict: 'PASS'|'IDLE'|'FAIL'|'INCOMPLETE'|'SIMULATED', passed: boolean, reasons: string[]}}
 */
export function evaluateVerdict(input) {
  if (input.simulated) return { verdict: 'SIMULATED', passed: false, reasons: ['simulated-input'] }
  const reasons = []
  if (input.probeErrors > 0) reasons.push('probe-errors')
  if (input.alertsTotal > 0) reasons.push('alerts-detected')
  if (!input.windowComplete) reasons.push(input.lifetimeExpired ? 'lifetime-expired' : 'window-incomplete')
  if (input.windowComplete && input.memoryStatus !== 'ok') {
    reasons.push(input.memoryStatus === 'exceeded' ? 'memory-threshold' : 'memory-insufficient')
  }
  if (!input.usageEnabled) reasons.push('usage-disabled')
  else if (!input.usage) reasons.push('usage-invalid')
  else {
    if (!input.usage.valid) reasons.push('usage-invalid')
    if (!input.usage.scopeConfirmed) reasons.push('scope-unconfirmed')
    if (input.usage.cards < USAGE_MIN_CARDS || input.usage.distinctSessions < USAGE_MIN_SESSIONS) reasons.push('usage-below-threshold')
  }
  if (!input.rendererSeen) reasons.push('renderer-never-seen')
  if (input.restartsInvalid) reasons.push('restarts-invalid')
  if (reasons.length === 0) return { verdict: 'PASS', passed: true, reasons: [] }
  if (!input.windowComplete && !input.lifetimeExpired
    && reasons.every((reason) => reason === 'window-incomplete' || reason === 'usage-disabled')) {
    return { verdict: 'INCOMPLETE', passed: false, reasons }
  }
  const idleReasons = reasons.every((reason) => reason === 'usage-below-threshold' || reason === 'usage-disabled')
  if (input.windowComplete && idleReasons) return { verdict: 'IDLE', passed: false, reasons }
  return { verdict: 'FAIL', passed: false, reasons }
}

/**
 * Build the summary object from state/evidence. Only derived values are copied; paths,
 * raw lines, session ids and error text do not appear.
 * @param {{nowMs: number, simulated: boolean, verdict: object, window: {startedAtMs: number, resetCount: number, bootChanges: number, validElapsedMs: number}, lifetime: {firstRunAtMs: number, endAtMs: number, extended: boolean}, alerts: {total: number, byToken: Record<string, number>, whitelisted: number}, memory: object, usage: object|null, usageEnabled: boolean, probeErrors: number, runs: number, rendererSeen: boolean, reportEntries: number, scopeCounts: {workspaces: number, fixtureRoots: number, excludeSessionIds: number, excludeSessionPrefixes: number, excludeTitlePrefixes: number}}} input - evidence.
 * @returns {object} JSON-serializable summary.
 */
export function buildSummary(input) {
  return {
    schema: 1,
    generatedAt: new Date(input.nowMs).toISOString(),
    simulated: input.simulated === true,
    verdict: input.verdict.verdict,
    passed: input.verdict.passed === true,
    reasons: [...input.verdict.reasons],
    window: {
      started: input.window.startedAtMs !== null,
      startedAt: input.window.startedAtMs === null ? null : new Date(input.window.startedAtMs).toISOString(),
      validHours: Number((input.window.validElapsedMs / 3_600_000).toFixed(2)),
      resetCount: input.window.resetCount,
      bootChanges: input.window.bootChanges,
    },
    lifetime: {
      firstRunAt: new Date(input.lifetime.firstRunAtMs).toISOString(),
      endAt: new Date(input.lifetime.endAtMs).toISOString(),
      extended: input.lifetime.extended === true,
    },
    alerts: {
      total: input.alerts.total,
      byToken: { ...input.alerts.byToken },
      whitelisted: input.alerts.whitelisted,
    },
    memory: {
      status: input.memory.status,
      baselineMiB: input.memory.baselineMiB === null ? null : Number(input.memory.baselineMiB.toFixed(1)),
      maxMiB: input.memory.maxMiB === null ? null : Number(input.memory.maxMiB.toFixed(1)),
      slopeMiBPerDay: input.memory.slopeMiBPerDay === null ? null : Number(input.memory.slopeMiBPerDay.toFixed(2)),
      overBaselineMiB: input.memory.overBaselineMiB === null ? null : Number(input.memory.overBaselineMiB.toFixed(1)),
      thresholds: { slopeMiBPerDay: MEMORY_SLOPE_MAX_MIB_PER_DAY, overBaselineMiB: MEMORY_MAX_OVER_BASELINE_MIB },
      samples: input.memory.samples,
    },
    usage: input.usageEnabled && input.usage ? {
      valid: input.usage.valid,
      cards: input.usage.cards,
      distinctSessions: input.usage.distinctSessions,
      requiredCards: USAGE_MIN_CARDS,
      requiredSessions: USAGE_MIN_SESSIONS,
      scopeConfirmed: input.usage.scopeConfirmed,
      unknownActiveWorkspaces: input.usage.unknownActive,
      unknownUnverifiableWorkspaces: input.usage.unknownUnverifiable,
      excludedCards: input.usage.excludedCards,
      unattributedCards: input.usage.unattributedCards,
      boards: input.usage.boards,
    } : null,
    probe: {
      runs: input.runs,
      errors: input.probeErrors,
      rendererSeen: input.rendererSeen === true,
      reportEntries: input.reportEntries,
      usageEnabled: input.usageEnabled === true,
      usageAvailable: input.usageEnabled === true && input.usage !== null,
    },
    scope: { ...input.scopeCounts },
    selfStop: null,
  }
}

/**
 * Render a human-readable summary. Values are numbers/enums; the caller applies
 * redactSecrets() before writing.
 * @param {object} summary - buildSummary() output.
 * @returns {string} markdown.
 */
export function renderSummaryMarkdown(summary) {
  const lines = [
    '# dsh-desktop 72h soak summary',
    '',
    `- generatedAt: ${summary.generatedAt}`,
    `- verdict: **${summary.verdict}** (passed=${summary.passed})`,
    `- reasons: ${summary.reasons.length === 0 ? '(none)' : summary.reasons.join(', ')}`,
    `- simulated: ${summary.simulated}`,
    '',
    '## Valid window',
    `- started: ${summary.window.started}${summary.window.startedAt ? ` at ${summary.window.startedAt}` : ' (awaiting the dev app)'}`,
    `- validHours: ${summary.window.validHours} / 72`,
    `- resetCount: ${summary.window.resetCount} (bootChanges=${summary.window.bootChanges})`,
    `- lifetime: firstRunAt=${summary.lifetime.firstRunAt}, endAt=${summary.lifetime.endAt}, extended=${summary.lifetime.extended}`,
    '',
    '## Alerts',
    `- total: ${summary.alerts.total}, whitelisted: ${summary.alerts.whitelisted}`,
    `- byToken: ${JSON.stringify(summary.alerts.byToken)}`,
    '',
    '## Memory',
    `- status: ${summary.memory.status}`,
    `- baselineMiB: ${summary.memory.baselineMiB}, maxMiB: ${summary.memory.maxMiB}, overBaselineMiB: ${summary.memory.overBaselineMiB}`,
    `- slopeMiBPerDay: ${summary.memory.slopeMiBPerDay} (limit ${summary.memory.thresholds.slopeMiBPerDay})`,
    `- samples: ${summary.memory.samples}`,
    '',
    '## Usage',
  ]
  if (summary.usage === null) {
    lines.push('- unavailable (window not started, or --liveness-only run)')
  } else {
    lines.push(
      `- cards: ${summary.usage.cards} (required ${summary.usage.requiredCards})`,
      `- distinctSessions: ${summary.usage.distinctSessions} (required ${summary.usage.requiredSessions})`,
      `- scopeConfirmed: ${summary.usage.scopeConfirmed}, unknownActiveWorkspaces: ${summary.usage.unknownActiveWorkspaces}, unknownUnverifiableWorkspaces: ${summary.usage.unknownUnverifiableWorkspaces}`,
      `- boards: ${summary.usage.boards}, excludedCards: ${summary.usage.excludedCards}, unattributedCards: ${summary.usage.unattributedCards}`,
    )
  }
  lines.push(
    '',
    '## Probe',
    `- runs: ${summary.probe.runs}, errors: ${summary.probe.errors}, rendererSeen: ${summary.probe.rendererSeen}, reportEntries: ${summary.probe.reportEntries}`,
    `- scope: workspaces=${summary.scope.workspaces}, fixtureRoots=${summary.scope.fixtureRoots}, excludeSessionIds=${summary.scope.excludeSessionIds}, excludeSessionPrefixes=${summary.scope.excludeSessionPrefixes}, excludeTitlePrefixes=${summary.scope.excludeTitlePrefixes}`,
    '',
  )
  return lines.join('\n')
}

/**
 * Format the self-stop command as argv (execFile, never a shell string).
 * Disabling the task is the actual stop: `schtasks /End` would kill the currently
 * executing probe (possibly before the summary is written) and the 5-minute repetition
 * would start it again anyway. The task is left registered (evidence).
 * @param {string} taskName - Windows Task Scheduler task name.
 * @returns {{disable: string[]}}
 */
export function formatSelfStopCommands(taskName) {
  if (typeof taskName !== 'string' || !/^[A-Za-z0-9 ._-]{1,120}$/.test(taskName)) {
    throw new Error('invalid task name')
  }
  return {
    disable: ['schtasks', '/Change', '/TN', taskName, '/DISABLE'],
  }
}

/**
 * POSIX mode check: owner rw, no group/other bits.
 * @param {number} mode - stat.mode.
 * @returns {boolean}
 */
export function modeIsSecure(mode) {
  return (mode & 0o077) === 0 && (mode & 0o600) === 0o600
}

/**
 * Validate a probe state document. Corruption fails closed — the probe must not
 * silently start a fresh window over an existing soak.
 * @param {unknown} raw - parsed state JSON.
 * @returns {{ok: boolean, error: string|null}}
 */
export function validateState(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'not-an-object' }
  if (raw.version !== STATE_VERSION) return { ok: false, error: 'version-mismatch' }
  if (!Number.isFinite(raw.firstRunMs)) return { ok: false, error: 'first-run-missing' }
  if (!raw.window || (raw.window.startMs !== null && !Number.isFinite(raw.window.startMs))) return { ok: false, error: 'window-missing' }
  if (typeof raw.window.bootRef !== 'string' || raw.window.bootRef === '') return { ok: false, error: 'boot-ref-missing' }
  if (!raw.process || typeof raw.process !== 'object' || Array.isArray(raw.process)) return { ok: false, error: 'process-missing' }
  if (!raw.logs || typeof raw.logs !== 'object' || Array.isArray(raw.logs)) return { ok: false, error: 'logs-missing' }
  if (!raw.memory || typeof raw.memory !== 'object' || !Array.isArray(raw.memory.samples)) return { ok: false, error: 'memory-missing' }
  if (!raw.alerts || typeof raw.alerts !== 'object' || typeof raw.alerts.byToken !== 'object' || Array.isArray(raw.alerts.byToken)) return { ok: false, error: 'alerts-missing' }
  if (!raw.reports || typeof raw.reports !== 'object' || !Array.isArray(raw.reports.baseline)) return { ok: false, error: 'reports-missing' }
  return { ok: true, error: null }
}

/**
 * Basename of a log path (reports never carry directory paths).
 * @param {string} path - log path.
 * @returns {string}
 */
export function logBasename(path) {
  const parts = String(path ?? '').split(/[\\/]/)
  return parts[parts.length - 1] || 'log'
}
