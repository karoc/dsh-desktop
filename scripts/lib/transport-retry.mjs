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
 *
 * ── gh（GitHub HTTPS/代理）传输重试（2026-12-02 追加）────────────────────────────
 * 同日 01:48 autopilot 的 ⑤ 合并实测 `proxyconnect tcp: dial tcp 127.0.0.1:44955: connect:
 * connection refused`：`run-with-proxy.sh` 注入的代理端口已死，而 GitHub 直连可用。gh 与 git fetch
 * 走不同通道（HTTPS+代理 vs SSH），错误文本也不同（`proxyconnect` / `i/o timeout` / `no such host`），
 * 所以单列一套判据 GH_RETRY / isGhTransportFailure / proxyEnvForAttempt / retryGh：
 *   * 读调用 3 次、2/5/10s、单次 120s；前 2 次沿用当前环境，第 3 次（最后一次）清空四个 proxy
 *     变量**直连**；写调用只有 2 次时，第 2 次就是「最后一次」⇒ 同样直连；
 *   * 401/403/404/422 是服务端明确拒绝（请求已到达），**永不重试**；
 *   * 写调用必须先由调用方给幂等 guard（已 MERGED / 已有 PR / 已有 run / 已有同 digest 评论），
 *     且最多重试 GH_RETRY.retriesForWrite 次 —— 无法确认副作用是否生效时宁可失败也不重复执行。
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

// ══ gh（GitHub API/GraphQL）传输重试（2026-12-02）══════════════════════════════
/**
 * 传输类失败的重试参数（Lead 2026-12-02 指定）：3 次、2/5/10s 退避、单次 120s。
 * 写调用另受 retriesForWrite 限制：有副作用的调用只允许重试 1 次（2 次尝试），且必须有幂等 guard。
 */
export const GH_RETRY = {
  attempts: 3,
  retriesForWrite: 1,
  backoffsMs: [2000, 5000, 10000],
  timeoutMs: 120 * 1000,
}

/**
 * 第 3 次尝试要清空的代理变量：`run-with-proxy.sh` 大小写四件套都导出；
 * Go 的 net/http（gh 的实现）只认 HTTP(S)_PROXY/NO_PROXY，所以这四个就是 gh 实际会用的代理入口。
 */
export const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']

// gh 的传输错误（Go net/http + 代理）典型形态：
//   proxyconnect tcp: dial tcp 127.0.0.1:44955: connect: connection refused
//   dial tcp 140.82.112.3:443: i/o timeout / net/http: TLS handshake timeout
//   read tcp …: connection reset by peer / unexpected EOF
//   dial tcp: lookup github.com: no such host
const GH_TRANSPORT_PATTERNS = [
  /proxyconnect/i,
  /connection (?:refused|reset|closed)/i,
  /connection timed out/i,
  /\bi\/o timeout\b/i,
  /tls handshake/i,
  /(?:unexpected )?eof\b/i,
  /no such host/i,
  /(?:could not resolve host|temporary failure in name resolution)/i,
]

// 非传输：请求确实到了 GitHub，被鉴权/权限/存在性/校验拒绝 —— 重试只会拿到同样的拒绝。
const GH_NON_TRANSPORT_HTTP = /(?:^|\W)HTTP[ :]*\(?(401|403|404|422)\b/i
const GH_NON_TRANSPORT_HTTP_11 = /HTTP\/[0-9.]+ (401|403|404|422)\b/i

/**
 * 这是不是 gh 的「环境/传输」类失败（代理、DNS、连接、TLS、超时）？
 *   * 401/403/404/422 一律 **不算**（服务端已答复；显式 transport 标记也不覆盖这条）；
 *   * 显式标记（err.transport，由 retryGh 耗尽时打）优先于文本特征；
 *   * 其余按 gh/Go 的错误输出特征判定。
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isGhTransportFailure(err) {
  if (!err || typeof err !== 'object') return false
  const text = [err.message, err.stderr, err.stdout, err.error, err.cause?.message]
    .filter(Boolean).map(String).join(' ')
  if (GH_NON_TRANSPORT_HTTP.test(text) || GH_NON_TRANSPORT_HTTP_11.test(text)) return false
  if ([401, 403, 404, 422].includes(Number(err.httpStatus))) return false
  if (err.transport) return true
  return GH_TRANSPORT_PATTERNS.some((re) => re.test(text))
}

/**
 * 第 n 次尝试用哪套环境变量：**本次调用的最后一次尝试**清空四个 proxy 变量**直连**
 * （2026-12-02 实测：本机代理 44955 偶发 refused，直连 GitHub 可用）；更早的尝试沿用当前环境
 * （企业代理/镜像仍优先）。按「本次调用的 attempts」而不是全局 GH_RETRY.attempts 判断 ——
 * 写调用只有 2 次尝试时，第 2 次（唯一的重试）也必须能直连，否则代理真死时写永远走不到直连
 * （2026-12-02 Lead 复核抓到的缺口）。
 *
 * 只尝试 1 次的调用（如 issue create）不直连：没有重试机会，强行清代理等于悄悄改掉调用方的网络策略。
 * 其余变量原样保留（GH_TOKEN / PATH 等不能丢）。返回新对象，不修改入参。
 *
 * @param {number} attempt 1-based
 * @param {Record<string,string|undefined>} [env]
 * @param {{attempts?:number}} [opts] 本次调用的总尝试次数（默认 GH_RETRY.attempts）
 * @returns {Record<string,string|undefined>}
 */
export function proxyEnvForAttempt(attempt, env = process.env, { attempts = GH_RETRY.attempts } = {}) {
  const n = Math.max(1, Math.floor(Number(attempt) || 1))
  const total = Math.max(1, Math.floor(Number(attempts) || GH_RETRY.attempts))
  if (total < 2 || n < total) return env
  const out = { ...env }
  for (const key of PROXY_ENV_KEYS) delete out[key]
  return out
}

/**
 * gh 调用的有界重试执行器（同步；autopilot 的 run() 是 spawnSync，整条 flow 不能为此变 async）。
 *
 * execute(attempt, env) 返回 {status, stdout, stderr, error?, signal?}；status===0 即成功。
 *
 * guard（可选，写调用用）：每次「传输类失败」之后调用（**含最后一次尝试之后** —— 请求可能已经生效、
 * 只是响应丢了）。返回 {done:true, value} ⇒ 立即按成功返回（result 合成为 status=0，guarded=true）；
 * 返回 {done:false} ⇒ 允许继续重试；**抛错** ⇒ 视为「无法确认副作用是否生效」⇒ 保守放弃（不重试）。
 *
 * 负向保证：非传输失败（401/403/404/422 等）**绝不**重试；guard 抛错时**绝不**重试。
 *
 * @param {(attempt:number, env:Record<string,string|undefined>)=>{status:number, stdout?:string, stderr?:string, error?:string|null, signal?:string|null}} execute
 * @param {object} [opts]
 * @param {number} [opts.attempts] 总尝试次数（默认 GH_RETRY.attempts）
 * @param {number[]} [opts.backoffsMs] 每次重试前的等待（默认 2/5/10s；不足时取最后一个）
 * @param {(ms:number)=>void} [opts.sleep]
 * @param {(info:{attempt:number, attempts:number, delayMs:number, result:any, nextDirect:boolean})=>void} [opts.onRetry]
 * @param {((info:{attempt:number, attempts:number, result:any})=>{done:boolean, value?:any})|null} [opts.guard]
 * @param {Record<string,string|undefined>} [opts.env]
 * @param {(result:any)=>boolean} [opts.isTransport]
 * @returns {{ok:boolean, transport?:boolean, result:any, attemptsUsed:number, guarded?:boolean, guardValue?:any, guardFailed?:boolean, guardError?:Error}}
 */
export function retryGh(execute, {
  attempts = GH_RETRY.attempts,
  backoffsMs = GH_RETRY.backoffsMs,
  sleep = () => {},
  onRetry = () => {},
  guard = null,
  env = process.env,
  isTransport = isGhTransportFailure,
} = {}) {
  const maxAttempts = Math.max(1, Math.floor(Number(attempts) || GH_RETRY.attempts))
  let last = null
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const attemptEnv = proxyEnvForAttempt(attempt, env, { attempts: maxAttempts })
    const result = execute(attempt, attemptEnv)
    if (result && result.status === 0) return { ok: true, result, attemptsUsed: attempt }
    last = result ?? null
    if (!result || !isTransport(result)) return { ok: false, transport: false, result: last, attemptsUsed: attempt }
    if (guard) {
      let verdict
      try {
        verdict = guard({ attempt, attempts: maxAttempts, result })
      } catch (err) {
        return { ok: false, transport: true, guardFailed: true, guardError: err, result: last, attemptsUsed: attempt }
      }
      if (verdict && verdict.done) {
        return {
          ok: true, guarded: true, guardValue: verdict.value, attemptsUsed: attempt,
          result: { ...last, status: 0, signal: null, stderr: '', error: null, transport: false },
        }
      }
    }
    if (attempt >= maxAttempts) break
    const delayMs = backoffsMs[Math.min(attempt - 1, backoffsMs.length - 1)] ?? 0
    onRetry({ attempt, attempts: maxAttempts, delayMs, result, nextDirect: maxAttempts >= 2 && attempt + 1 >= maxAttempts })
    sleep(delayMs)
  }
  return { ok: false, transport: true, result: last, attemptsUsed: maxAttempts }
}
