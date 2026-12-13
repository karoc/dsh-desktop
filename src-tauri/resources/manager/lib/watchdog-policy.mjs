/**
 * dsh web liveness-restart policy — the manager watchdog's *decision* arithmetic,
 * kept pure so it can be unit-tested and so no threshold is hard-coded in the
 * supervisor loop.
 * @module watchdog-policy
 */

/**
 * Why this module exists
 * ---------------------
 * The supervisor probes the reported dsh web URL every WATCHDOG_TICK_MS with a
 * short (~1.5s) timeout. dsh web can stall its event loop synchronously for
 * seconds without dying: a first Plugins-page open in dsh 0.2.2 runs three Remote
 * sweeps (pluginManager/listBundles, pluginManager/listPlugins,
 * pluginInventory/list), and each sweep re-reads every Loader entry's locale
 * dictionaries with synchronous readdirSync + ESM resolveSync + readFileSync
 * (@deepseek-ai/dsh-app-boot metaOf/readPluginMeta/dictionariesOf, no cache;
 * upstream 0.2.2-rc.1 -> rc.3 verified unchanged). Measured on Windows: 2.9-12s
 * busy, so the old "3 x 1.5s miss => dump + restart" rule turned a self-healing
 * stall into a restart that dropped the user's session.
 *
 * Two dials, one place:
 *   1. a longer miss count / no-response window right after startup (plugin
 *      loading, index building — the 2026-09-05 restart-storm shape);
 *   2. a steady-state threshold that stays where it was, plus the *patient
 *      re-probe* window (PRE_DUMP_PATIENCE_MS) the manager applies before the
 *      destructive dump+restart path so a bounded stall can be told apart from a
 *      dead process.
 */

/** Cadence of the manager's liveness probe. */
export const WATCHDOG_TICK_MS = 3000

/**
 * After the URL is armed the supervisor keeps its silent warm-up: misses are not
 * counted at all for this long (plugin bootstrap / first page build), matching the
 * pre-existing 2026-09-05 restart-storm fix.
 */
export const STARTUP_MUTE_MS = 30_000

/**
 * Startup window after the dsh web URL is armed, during which a slow child is
 * expected: plugins load, indexes build, first-session state is built.
 */
export const STARTUP_GRACE_MS = 120_000

/** Within the startup window: this many consecutive misses ... */
export const STARTUP_MISS_LIMIT = 5
/** ... AND at least this long without a single answered probe are required. */
export const STARTUP_MIN_WINDOW_MS = 15_000

/** Outside the startup window the historical threshold is kept: 3 misses ... */
export const STEADY_MISS_LIMIT = 3
/** ... covering at least this long (3 ticks x WATCHDOG_TICK_MS). */
export const STEADY_MIN_WINDOW_MS = 9_000

/**
 * Before the destructive path (shell dump + kill + restart), the manager re-probes
 * with this *patient* timeout: a service that answers again — however slowly — is
 * declared stalled, not dead. A genuinely dead child just pays this extra window;
 * the restart safety boundary is unchanged.
 */
export const PRE_DUMP_PATIENCE_MS = 15_000

/**
 * Thresholds that apply for a given time since the dsh web URL was armed.
 * @param {number} elapsedSinceStartMs - milliseconds since the reported URL was armed.
 * @returns {{ phase: 'startup' | 'steady', missLimit: number, minWindowMs: number }}
 */
export function watchdogThresholds(elapsedSinceStartMs) {
  const startup = Number.isFinite(elapsedSinceStartMs) && elapsedSinceStartMs >= 0 && elapsedSinceStartMs < STARTUP_GRACE_MS
  return startup
    ? { phase: 'startup', missLimit: STARTUP_MISS_LIMIT, minWindowMs: STARTUP_MIN_WINDOW_MS }
    : { phase: 'steady', missLimit: STEADY_MISS_LIMIT, minWindowMs: STEADY_MIN_WINDOW_MS }
}

/**
 * Decide whether the miss streak justifies the recovery path.
 * Both conditions must hold: enough consecutive misses AND a long enough
 * no-response window (a burst of fast transport errors is not a hang).
 * @param {object} facts
 * @param {number} facts.elapsedSinceStartMs - milliseconds since the URL was armed.
 * @param {number} facts.consecutiveMisses - unanswered probes in the current streak.
 * @param {number} [facts.missIntervalMs] - probe cadence, used to derive the window.
 * @param {number} [facts.missWindowMs] - explicit window when the caller measured it.
 * @returns {{ restart: boolean, phase: 'startup' | 'steady', missLimit: number, minWindowMs: number, windowMs: number, reason: string }}
 */
export function decideWatchdogRestart({ elapsedSinceStartMs, consecutiveMisses, missIntervalMs = WATCHDOG_TICK_MS, missWindowMs }) {
  const misses = Number.isFinite(consecutiveMisses) && consecutiveMisses > 0 ? Math.floor(consecutiveMisses) : 0
  const { phase, missLimit, minWindowMs } = watchdogThresholds(elapsedSinceStartMs)
  const windowMs = Number.isFinite(missWindowMs)
    ? Math.max(0, missWindowMs)
    : misses * (Number.isFinite(missIntervalMs) ? Math.max(0, missIntervalMs) : WATCHDOG_TICK_MS)
  const missesReached = misses >= missLimit
  const windowReached = windowMs >= minWindowMs
  const restart = missesReached && windowReached
  let reason
  if (!missesReached) reason = phase + ': ' + misses + '/' + missLimit + ' miss(es), window ' + windowMs + 'ms'
  else if (!windowReached) reason = phase + ': window ' + windowMs + 'ms < ' + minWindowMs + 'ms despite ' + misses + ' miss(es)'
  else reason = phase + ': ' + misses + ' miss(es) over ' + windowMs + 'ms (threshold ' + missLimit + '/' + minWindowMs + 'ms)'
  return { restart, phase, missLimit, minWindowMs, windowMs, reason }
}

/**
 * Ceiling for the CPU-aware extension, measured from the FIRST miss: a child that
 * keeps burning CPU past this is not worth waiting for (60s of frozen UI is worse
 * than a restart).
 */
export const STALL_BUSY_CEILING_MS = 60_000

/** Wall window used to measure the child's CPU inside the extension loop. */
export const STALL_SAMPLE_MS = 5_000

/** Probe timeout used inside the extension loop (one probe per window). */
export const STALL_PROBE_TIMEOUT_MS = 5_000

/**
 * A stall counts as CPU-busy when the child consumed at least this share of one
 * core over the sample window. A deadlocked / suspended process sits near 0%;
 * the upstream Plugins-page sweep measured ~60% on Windows.
 */
export const STALL_MIN_BUSY_RATIO = 0.1

/**
 * Decide what the extended (CPU-aware) patience loop does after one more probe
 * window: keep waiting (busy child), stop and treat as dead (idle child), stop
 * because the ceiling was reached, or stop because CPU cannot be sampled here.
 *
 * Only the policy decides; the supervisor samples and obeys.
 * @param {object} facts
 * @param {number} facts.waitedMs - milliseconds since the first miss, measured AFTER the window.
 * @param {number|null|undefined} facts.cpuDeltaMs - child CPU consumed during the window, or null/unknown.
 * @param {number} [facts.sampleWindowMs] - wall duration the CPU delta covers.
 * @param {number} [facts.ceilingMs] - ceiling since the first miss.
 * @param {number} [facts.minBusyRatio] - busy threshold (share of one core).
 * @returns {{ action: 'extend' | 'idle' | 'ceiling' | 'unknown', cpuRatio: number|null, waitedMs: number, reason: string }}
 */
export function decidePatienceExtension({
  waitedMs,
  cpuDeltaMs,
  sampleWindowMs = STALL_SAMPLE_MS,
  ceilingMs = STALL_BUSY_CEILING_MS,
  minBusyRatio = STALL_MIN_BUSY_RATIO,
}) {
  const waited = Number.isFinite(waitedMs) && waitedMs > 0 ? waitedMs : 0
  const ratio = Number.isFinite(cpuDeltaMs) && Number.isFinite(sampleWindowMs) && sampleWindowMs > 0
    ? Math.max(0, cpuDeltaMs) / sampleWindowMs
    : null
  if (waited >= ceilingMs) {
    return { action: 'ceiling', cpuRatio: ratio, waitedMs: waited, reason: 'ceiling reached after ' + waited + 'ms' }
  }
  if (ratio === null) {
    return { action: 'unknown', cpuRatio: null, waitedMs: waited, reason: 'child CPU unavailable on this platform' }
  }
  if (ratio < minBusyRatio) {
    return { action: 'idle', cpuRatio: ratio, waitedMs: waited, reason: 'child idle (' + Math.round(ratio * 100) + '% of one core)' }
  }
  return { action: 'extend', cpuRatio: ratio, waitedMs: waited, reason: 'child busy (' + Math.round(ratio * 100) + '% of one core)' }
}


/**
 * How many CONSECUTIVE watchdog-triggered dsh restarts the supervisor tolerates
 * before it stops respawning. The shell already bounds manager exits (one auto
 * restart, then stop); without this bound the manager would re-spawn a child that
 * deterministically re-hangs on the same state every ~105s, forever (and request
 * a fresh ~876MB dump each time). After this many restarts the manager exits so
 * the launcher/error banner can offer a manual retry instead of an invisible loop.
 */
export const MAX_WATCHDOG_RESTARTS = 2

/**
 * True when the consecutive-restart budget is exhausted.
 * @param {number} restarts - completed watchdog-triggered restarts in this manager process.
 * @returns {boolean}
 */
export function watchdogGivesUp(restarts) {
  return Number.isFinite(restarts) && restarts >= MAX_WATCHDOG_RESTARTS
}
