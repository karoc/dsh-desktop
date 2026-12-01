/**
 * git fetch 等「传输类失败」的有界重试 + 计数分类（2026-12-02）。
 *
 * 背景（实测）：autopilot 2026-12-02 00:33 / 00:43 两轮都停在 ② 的 `git fetch autopilot main`，
 * exit=128、`Connection closed by UNKNOWN port 65535`；`~/.dsh/git.detail.log` 显示 11-26 两次、
 * 今天两次同形态。旧实现把这种**网络抖动**当成「目标适配失败」计入目标版本失败计数 ——
 * 3 次抖动就把一个可适配的版本永久隔离（正是 alpha.3 被卡 70+ 小时的同类形态）。
 *
 * 现在的约定：
 *   ① 传输类失败有界重试：3 次、2/5/10s 退避、单次 timeout 120s（FETCH_RETRY）；
 *   ② 重试仍失败的传输错误带 transport=true；autopilot 主 catch 据此**不增加目标版本失败计数**，
 *      只让现有的退避状态机（A6）记录环境失败 —— 环境抖动不能永久隔离版本；
 *   ③ 非传输失败（门禁红、探针 RED、真实不可适配）照旧计数。
 *
 * 纯函数：不读写文件、不调 gh。重试的等待/尝试次数都可注入（测试用）。
 */

/** 传输类失败的重试参数（Lead 2026-12-02 指定：3 次、2/5/10s 退避、单次 120s）。 */
export const FETCH_RETRY = { attempts: 3, backoffsMs: [2000, 5000, 10000], timeoutMs: 120 * 1000 }

const TRANSPORT_PATTERNS = [
  /connection (?:closed|reset|refused|timed out)/i,
  /ssh: connect to host/i,
  /could not resolve host/i,
  /the remote end hung up unexpectedly/i,
  /unable to access/i,
  /network is unreachable/i,
  /early eof/i,
  /(?:operation|connection|read|write|socket) timed out/i,
  /timeout of [0-9]+ ?ms exceeded/i,
  /temporary failure in name resolution/i,
]

/**
 * 这是不是「环境/传输」类失败（网络、SSH、超时）？
 * 显式标记（err.transport === true，由 fetchWithRetry 在重试耗尽时打）优先；
 * 否则按 git/SSH/网络错误的输出特征判定；raw 子进程结果 status=128（git 致命错误）也算，
 * 高层错误只有 exitCode=128 且文本含 git/ssh/fetch/remote 时才按传输类处理。
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isTransportFailure(err) {
  if (!err || typeof err !== 'object') return false
  if (err.transport === true) return true
  const text = [err.message, err.stderr, err.stdout, err.cause?.message]
    .filter(Boolean).map(String).join(' ')
  if (TRANSPORT_PATTERNS.some((re) => re.test(text))) return true
  if (Number(err.status) === 128) return true
  return Number(err.exitCode) === 128 && /git|ssh|fetch|remote/i.test(text)
}

/**
 * 这条失败该不该计入目标版本的失败计数？传输类不计（只走退避），其余照旧计。
 * 单独成函数是为了让「不计入」这条判据可以被单测直接钉住（而不是散在 catch 里靠读代码）。
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function countsAsTargetFailure(err) {
  return !isTransportFailure(err)
}

/**
 * 有界重试（同步；调用方注入 sleep 以便测试不真的等待）。
 * attempt(n) 返回 {ok:boolean, result?:any, transport?:boolean}；只有 transport=true 的失败才重试。
 *
 * @param {(attempt:number)=>{ok:boolean, result?:any, transport?:boolean}} attempt
 * @param {object} [p]
 * @param {number} [p.attempts] 总尝试次数（默认 FETCH_RETRY.attempts）
 * @param {number[]} [p.backoffsMs] 每次重试前的等待（默认 2/5/10s；不足时取最后一个）
 * @param {(ms:number)=>void} [p.sleep]
 * @param {(info:{attempt:number, attempts:number, delayMs:number, result:any})=>void} [p.onRetry]
 * @returns {{ok:boolean, result:any, attemptsUsed:number}}
 */
export function retryTransport(attempt, {
  attempts = FETCH_RETRY.attempts,
  backoffsMs = FETCH_RETRY.backoffsMs,
  sleep = () => {},
  onRetry = () => {},
} = {}) {
  const total = Math.max(1, Math.floor(Number(attempts) || 1))
  let last = null
  for (let i = 0; i < total; i += 1) {
    const result = attempt(i + 1)
    if (result && result.ok) return { ok: true, result, attemptsUsed: i + 1 }
    last = result ?? null
    if (!result || result.transport !== true) return { ok: false, result: last, attemptsUsed: i + 1 }
    if (i === total - 1) break
    const delayMs = backoffsMs[Math.min(i, backoffsMs.length - 1)] ?? 0
    onRetry({ attempt: i + 1, attempts: total, delayMs, result })
    sleep(delayMs)
  }
  return { ok: false, result: last, attemptsUsed: total }
}
