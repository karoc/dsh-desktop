#!/usr/bin/env node
// 自动化链路「门禁自证」套件（2026-10-19 起，`npm test` 链上的一员）。
//
// 它回答一个问题：**dsh 升级自动化链路上的那些判据，在"该失败"的时候会失败吗？**
// 恒真的门禁比没有门禁更糟（它给出虚假的安心），所以每条判据都要有一条"注入对应缺陷 ⇒ 必须变红"的证据。
//
// 覆盖六个判据 + 一条元判据（全部在临时目录里跑，仓库文件只读）：
//   1. probe   `scripts/dsh-compat-probe.mjs`：版本三方一致 / seam / peer / overlay 目标行 —— 该红时红，
//              该 FATAL（exit 2）时 FATAL；native 白名单与 CLI 开关**只算 YELLOW**（已知缺口，见下）。
//   2. sla     `scripts/dsh-sla-report.mjs --check`：最近 N 个超 6h 判红、窗口外不判红、**没有数据判红**；
//              另含目标回退/失败计数衰减的纯函数单测（2026-12-02：计数要按根因指纹 + TTL 复位）
//              （旧实现在 perVersion 缺失/为空时 0/0 ⇒ exit 0，是假绿）。2026-11-16 起另含「当前状态」
//              的地板真源：origin/main > 工作树回退（与 watch 组同一套 git 桩、同一份 lib/floor-source.mjs）。
//              2026-12-02 追加 gh（HTTPS+代理）传输重试单测：分类矩阵、最后一次尝试直连、写调用幂等守卫、
//              404 不重试（由 3 条变异钉住：去掉重试 / 把 404 当传输 / 禁止直连回退）。
//   3. watch   `scripts/dsh-watch.mjs`：违约判定在门槛前后（5.998h/6.002h）、未来时间戳、坏输入、
//              取不到 npm 发布时间戳时是否 fail-closed（旧实现三处静默判"未违约"）；
//              **2026-10-24 事故 #201–#217 的回归面**：确定性去重（不依赖 label）的幂等性、
//              冷启动、并发 flock 单写者、`~/.dsh/PAUSE` 零写、对账失败只出清单不报假成功。
//   4. adapt   `scripts/dsh-adapt.mjs`：runtime 不符 / 门禁崩 / 探针 RED / **探针没产出报告** /
//              canary 三标记 —— 任一步必须立即停（旧实现把"探针没出报告"判成 ok ⇒ 全链路假绿）。
//   5. drift   `.github/workflows/preinstalled-sync.yml` 的"检测漂移"段（**逐字抽取后在临时目录里跑**）：
//              目录缺失 / package.json 缺失 / npm 查询失败 / 返回值不是版本号 ⇒ 必须判红而不是"无漂移"；
//              本地领先 npm latest ⇒ 不得"降级同步"。
//   6. flow    `.github/workflows/tag-dispatch.yml` 的整个 `run: |` 块（**逐字抽取后在临时目录里跑**，
//              gh 桩只实现 API / `workflow run` 形状，scan/policy 全在 Node ⇒ 不需要 jq）：
//              有界扫描（per_page=100、不 paginate）、逐族资产、冷却/in-flight/success、only_tag 0 命中、
//              only_tag 非 v tag 放行（PR3 E2E）/非法 only_tag 拒绝、tag ref 缺失、单条失败隔离、dry_run 不派发
//              —— scan→policy→dispatch 全链必须按语义走；
//              run 块的三种变异（去 --repo / 去 --ref / 让 dispatch 恒失败）必须让本组变红；
//              2026-12-02 追加 `scripts/automation-runner.sh` 的 fetch 重试（假 git 三次尝试 / 只有成功
//              才写 .automation-fetch-at / 最终失败沿用旧 checkout 并照常执行目标命令）；
//              2026-12-05（R5）退避断言改为 sleep stub 记录参数（恰好 2/5s），删除 `elapsed >= 6500`
//              墙钟判据 —— WSL 的 NTP step 会把 7s 真实等待读成 5.4s（卡 a8eb1fee）。
//
// 三条纪律：
//   ① **纯 node、零外部依赖**：不依赖 jq、不依赖本机 npm CLI。npm / gh / curl 一律用**桩**（写在临时
//      目录，通过 PATH / GH_BIN / FAKE_* 环境变量注入），被测脚本与仓库文件一概不改（只读）。
//   ② **断言分级**：CORRECT（正确性判据，红即套件红）与 KNOWN_GAP（已知仍不完美，**只打印、不判红**，
//      避免用"跳过"掩盖假绿；行为一旦变化会以 `GAP?` 提醒把它升级成 CORRECT）。
//   ③ **变异自证**：17 条"在临时副本（拷工作树 + node_modules 软链）上把判据改坏 ⇒ 本套件必须
//      变红"的对照。副本里跑本套件时用 `--only <组> --fast --no-mutation`（否则会递归），
//      且**绝不触碰仓库文件**。其中 doctor 组（2026-10-24 起，采用清单 A11）把"凭据 canary 写失败
//      必须让退出码非零"钉成可失败的判据 —— 它自己从不写真实仓库（`dsh-doctor --self-test` 用内置
//      gh 桩）；坏掉这条判据会让整条自动化链路在"只能读不能写"的 PAT 上继续假装正常。
//
// 用法：
//   node scripts/test-automation-gates.mjs                 # 全量（约 2 分钟）
//   node scripts/test-automation-gates.mjs --only probe    # 只跑一组（probe|sla|watch|doctor|adapt|drift|flow|mutation）
//   node scripts/test-automation-gates.mjs --fast          # 跳过慢用例（canary 等待等），用于变异自证子跑
//   node scripts/test-automation-gates.mjs --no-mutation   # 跳过变异自证（仍打印"跳过了什么"）
//   node scripts/test-automation-gates.mjs --keep          # 保留临时目录（排障）
//
// exit：任何 CORRECT 断言失败、或变异自证未按期变红 ⇒ 1；否则 0（KNOWN_GAP 不影响退出码）。

import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
// 「待适配 vs 已被更高地板覆盖」分类（2026-10-31）：纯函数单测放在 sla 组，避免只靠报表输出目测。
import { classifyPendingVersions } from './lib/sla-pending.mjs'
// 地板真源的共享实现（2026-11-16）：sla 组要断言 fetch 是有界的（20s），且 watch/sla 用的是同一份。
import { GIT_TIMEOUT_MS } from './lib/floor-source.mjs'
// Release 正文 → 「已发布地板」判定（2026-11-18 事故：next 预发布被误当成已发布）。
import { parseReleaseFloor, releaseShippedFloor } from './lib/release-floor.mjs'
// 目标逐级回退（2026-11-28）：alpha 破坏性版本不能再把整条链堵死。
// 失败计数衰减（2026-12-02）：计数要按「根因指纹 + TTL」复位，不能永久隔离。
import {
  chooseTarget, clearAttempt, decayAttempts, pipelineFingerprint, recordAttemptFailure,
} from './lib/target-fallback.mjs'
// 传输类失败（git fetch / gh HTTPS+代理 / 网络 / SSH）有界重试 + 不计入目标失败计数（2026-12-02）。
import {
  FETCH_RETRY, GH_RETRY, PROXY_ENV_KEYS, countsAsTargetFailure, isGhTransportFailure,
  proxyEnvForAttempt, retryGh, retryTransport,
} from './lib/transport-retry.mjs'
// AI-in-the-loop 升级：诊断请求的阈值 / 冷却 / 合并语义。
import { buildEscalation, mergeEscalation, shouldEscalate } from './lib/escalation.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SELF = fileURLToPath(import.meta.url)
const FIXTURE = join(ROOT, 'scripts/fixtures/dsh-web-app-patch-ids.json')
const DRIFT_WORKFLOW = join(ROOT, '.github/workflows/preinstalled-sync.yml')
const TAG_WORKFLOW = join(ROOT, '.github/workflows/tag-dispatch.yml')

const argv = process.argv.slice(2)
const has = (f) => argv.includes(f)
const valOf = (f, d = null) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d }
const ONLY = valOf('--only')
const FAST = has('--fast')
const KEEP = has('--keep')
const NO_MUTATION = has('--no-mutation') || process.env.DSH_GATES_CHILD === '1'
const GROUPS = ['probe', 'sla', 'watch', 'doctor', 'adapt', 'drift', 'flow', 'mutation']
if (ONLY && !GROUPS.includes(ONLY)) {
  console.error(`--only 只支持：${GROUPS.join(' | ')}`)
  process.exit(2)
}
const wants = (g) => !ONLY || ONLY === g

const TMP = mkdtempSync(join(tmpdir(), 'dsh-gates-'))
const BIN = join(TMP, 'bin')
mkdirSync(BIN, { recursive: true })

// 私有 TMPDIR：`dsh-adapt` 的探针报告路径是 `join(os.tmpdir(), 'dsh-adapt-probe-<TARGET>.json')`，
// **同机并发跑两个 adapt（同一个 TARGET）会互相删/读对方正在写的报告** —— 实测 8 个并发 --dry-run 里
// 4 个报"探针没有产出报告"（方向是 fail-closed，不是假绿，但会让门禁随机变红）。
// 本套件自己按顺序跑，但仍可能与并行会话/别的 agent 撞上，所以给它一个私有 TMPDIR：
// 被测判据的语义不变，只是不受"同一台机器上还有谁在跑 adapt"影响。
const PRIVATE_TMP = join(TMP, 'os-tmp')
mkdirSync(PRIVATE_TMP, { recursive: true })
const privateTmpEnv = { TMPDIR: PRIVATE_TMP, TMP: PRIVATE_TMP, TEMP: PRIVATE_TMP }

// ── 断言记录 ────────────────────────────────────────────────────────────────
let nOk = 0
let nFail = 0
let nGap = 0
let nGapChanged = 0
let nSkipped = 0
const failures = []
const gaps = []
const skipped = []

/** 每条断言打印一行。expected/actual 一律字符串化比较，避免隐式语义。 */
function check(group, name, expected, actual, { gap = false, detail = '' } = {}) {
  const ok = String(expected) === String(actual)
  if (ok && gap) {
    nGap += 1
    gaps.push(`[${group}] ${name}`)
    console.log(`  gap  [${group}] ${name}（已知缺口，仍存在：${JSON.stringify(String(actual))}）`)
  } else if (ok) {
    nOk += 1
    console.log(`  ok   [${group}] ${name}`)
  } else if (gap) {
    nGapChanged += 1
    console.log(`  GAP? [${group}] ${name} —— 已知缺口的行为已变化（现为 ${JSON.stringify(String(actual))}）；若确已修好，请把它升级成正确性断言`)
  } else {
    nFail += 1
    failures.push(`[${group}] ${name}：期望 ${JSON.stringify(String(expected))}，实际 ${JSON.stringify(String(actual))}${detail ? `（${detail}）` : ''}`)
    console.log(`  FAIL [${group}] ${name} —— 期望 ${JSON.stringify(String(expected))}，实际 ${JSON.stringify(String(actual))}${detail ? `（${detail}）` : ''}`)
  }
  return ok
}

/** --fast / 平台不可跑时**响亮地**跳过（不是通过：它会被计入 skipped 并在汇总里逐条列出）。 */
function skip(group, name, why) {
  nSkipped += 1
  skipped.push(`[${group}] ${name}（${why}）`)
  console.log(`  SKIP [${group}] ${name} —— ${why}`)
}


// ── 单元：Release 正文里的「已发布地板」判定（2026-11-18 事故）───────────────
// autopilot 的 findPublished 曾同时匹配「发版时 npm latest = X」与「next 预发布 = Y」；新策略让
// next/alpha 也自动适配后，rc.4 刚被识别就因为正文里的 next 记录被判「已发布」⇒ 适配被跳过。
{
  const body = '发版时 npm `latest` = **0.2.2-rc.1**（`next` 预发布 = 0.2.2-rc.4）'
  check('sla', 'release 正文里的 next 预发布不算「已发布该地板」的证据', 'false',
    releaseShippedFloor(body, '0.2.2-rc.4', 3))
  check('sla', 'release 正文里的 latest 才算「已发布该地板」的证据', 'true',
    releaseShippedFloor(body, '0.2.2-rc.1', 3))
  check('sla', '资产不足 3 个时不算已发布（半成品 Release）', 'false', releaseShippedFloor(body, '0.2.2-rc.1', 2))
  check('sla', 'parseReleaseFloor 同时解析 latest 与 next（文案口径单一实现）', '0.2.2-rc.1|0.2.2-rc.4',
    `${parseReleaseFloor(body).latest}|${parseReleaseFloor(body).next}`)
  // 2026-11-18 起正文带机器标记：用户要求「每个壳版本明确适配的 dsh 版本」。
  const marked = '**随包 dsh 地板**：**0.2.2-rc.4**（适配通道 **next**）—— 运行时由 manager 安装 max(地板, npm latest)，本版本要求 dsh ≥ 0.2.2-rc.4。 <!-- dsh-floor: 0.2.2-rc.4 channel=next -->'
  const mp = parseReleaseFloor(marked)
  check('sla', '机器标记：floor/channel/source 都从 dsh-floor 注释读取', '0.2.2-rc.4|next|marker',
    `${mp.floor}|${mp.channel}|${mp.source}`)
  check('sla', '机器标记：只有 floor == target 才算「已发布该地板」', 'true', releaseShippedFloor(marked, '0.2.2-rc.4', 3))
  check('sla', '机器标记：别的版本不算（rc.1 不在本版正文里）', 'false', releaseShippedFloor(marked, '0.2.2-rc.1', 3))
  // 目标回退：最高版本（alpha）不可适配时，不能把可适配的次高版本一起堵死。
  {
    const tags = { latest: '0.2.2-rc.5', next: '0.2.2-rc.5', alpha: '0.2.3-alpha.2' }
    const pick = (attempts) => chooseTarget({ target: '0.2.3-alpha.2', channel: 'alpha', floor: '0.2.2-rc.1', tags, attempts, failoverAfter: 3 })
    check('sla', '目标回退：未达阈值 ⇒ 保持原目标', 'keep|0.2.3-alpha.2', `${pick({}).reason}|${pick({}).target}`)
    check('sla', '目标回退：alpha 连续失败 3 次 ⇒ 降到 next 的 rc.5', 'fallback|0.2.2-rc.5|next',
      `${pick({ '0.2.3-alpha.2': 3 }).reason}|${pick({ '0.2.3-alpha.2': 3 }).target}|${pick({ '0.2.3-alpha.2': 3 }).channel}`)
    check('sla', '目标回退：所有候选都达阈值 ⇒ 返回 null（按无新版处理，放行版本 PR）', 'all-exhausted|null',
      `${pick({ '0.2.3-alpha.2': 3, '0.2.2-rc.5': 3 }).reason}|${pick({ '0.2.3-alpha.2': 3, '0.2.2-rc.5': 3 }).target}`)
    check('sla', '目标回退：没有高于地板的候选 ⇒ none-above-floor', 'none-above-floor',
      chooseTarget({ target: '0.2.2-rc.5', channel: 'latest', floor: '0.2.2-rc.5', tags: { latest: '0.2.2-rc.5' } }).reason)
    // AI-in-the-loop：脚本修不了的失败要落成 agent 诊断请求，且不能每小时重复派。
    check('sla', '升级：未达阈值 ⇒ 不派', 'false', shouldEscalate({ attempts: 2, threshold: 3 }))
    check('sla', '升级：达阈值 ⇒ 派', 'true', shouldEscalate({ attempts: 3, threshold: 3 }))
    check('sla', '升级：24h 冷却期内不重复派', 'false',
      shouldEscalate({ attempts: 9, threshold: 3, lastHandledAt: new Date().toISOString() }))
    {
      const first = buildEscalation({ target: '0.2.3-alpha.2', attempts: 3, now: '2026-11-28T00:00:00Z' })
      const merged = mergeEscalation(first, buildEscalation({ target: '0.2.3-alpha.2', attempts: 5, now: '2026-11-28T01:00:00Z' }))
      check('sla', '升级：合并保留 firstSeenAt、累计 seenCount、刷新 attempts', '2026-11-28T00:00:00Z|2|5',
        `${merged.firstSeenAt}|${merged.seenCount}|${merged.attempts}`)
    }
  }
}

// ── 单元：失败计数衰减（2026-12-02 P0：alpha.3 被旧计数永久跳过）────────────────
// 旧实现是纯数字且只增不减 ⇒ 达到 failoverAfter 后**永久**跳过，修好根因也不重试
// （实测 0.2.3-alpha.3 被 {alpha.3:3} 卡 70+ 小时）。现在计数带「根因指纹 + 上次失败时间」，
// 选目标前先衰减：legacy 迁移清零、指纹变化/超过 TTL 清零、同根因保留、成功删除。
{
  const NOW = Date.parse('2026-12-02T00:00:00Z')
  const HOUR = 60 * 60 * 1000
  const FP_A = 'a'.repeat(64)
  const FP_B = 'b'.repeat(64)
  const iso = (msAgo) => new Date(NOW - msAgo).toISOString()
  const decay = (extra = {}) => decayAttempts({ fingerprint: FP_A, now: NOW, ...extra })
  const join1 = (...parts) => parts.map((p) => (p === undefined ? '-' : String(p))).join('|')

  // ① 旧格式迁移：纯数字无法证明与当前根因相同 ⇒ 视为可重置并迁移为对象。
  {
    const r = decay({ attempts: { '0.2.3-alpha.3': 3 } })
    const e = r.attempts['0.2.3-alpha.3']
    check('sla', '计数衰减：旧纯数字计数迁移为对象并清零（被永久跳过的版本重新拿到重试窗口）', '0|legacy|3|true|true',
      join1(e.count, r.reset[0]?.reason, r.reset[0]?.previousCount, e.fingerprint === FP_A, e.lastFailureAt === null))
    check('sla', '  ⇒ 低于阈值的旧数字也迁移清零（不把来历不明的计数带进新格式）', '0|true',
      (() => { const x = decay({ attempts: { v: 2 } }); return join1(x.attempts.v.count, x.attempts.v.fingerprint === FP_A) })())
  }
  // ② 同根因且未过 TTL ⇒ 保留（不可适配的版本不会每 10 分钟重试吃 SLA）。
  {
    const r = decay({ attempts: { v: { count: 3, fingerprint: FP_A, lastFailureAt: iso(2 * HOUR) } } })
    check('sla', '计数衰减：同根因且未过 TTL ⇒ 保留跳过（不反复重试）', '3|0',
      join1(r.attempts.v.count, r.reset.length))
  }
  // ③ 根因指纹变化（管线代码/夹具被改）⇒ 清零重试。
  {
    const r = decay({ attempts: { v: { count: 3, fingerprint: FP_B, lastFailureAt: iso(1 * HOUR) } } })
    check('sla', '计数衰减：根因指纹变化（修了管线代码/夹具）⇒ 清零重试', '0|fingerprint',
      join1(r.attempts.v.count, r.reset[0]?.reason))
  }
  // ④ 同根因但超过 TTL ⇒ 清零重试（兜底：即使没人改代码，也不能永久堵链）。
  {
    const r = decay({ attempts: { v: { count: 3, fingerprint: FP_A, lastFailureAt: iso(25 * HOUR) } } })
    check('sla', '计数衰减：同根因但距上次失败超过 TTL（24h）⇒ 清零重试', '0|ttl',
      join1(r.attempts.v.count, r.reset[0]?.reason))
  }
  // ⑤ 成功清零：适配成功 ⇒ 删除条目，下次同一目标获得完整重试窗口（其它版本不动）。
  {
    const r = clearAttempt({ attempts: { v: { count: 3, fingerprint: FP_A, lastFailureAt: iso(HOUR) }, other: 1 }, version: 'v' })
    check('sla', '计数清零：适配成功 ⇒ 删除该版本条目（其它版本不动）', 'false|true|1',
      join1(Object.prototype.hasOwnProperty.call(r.attempts, 'v'), r.cleared, r.attempts.other))
  }
  // ⑥ 边界：算不出指纹时不得把「未知」当「根因变了」（否则永远不跳过任何版本）。
  {
    const r = decay({ fingerprint: null, attempts: { v: { count: 3, fingerprint: FP_A, lastFailureAt: iso(HOUR) } } })
    check('sla', '计数衰减：调用方没给根因指纹 ⇒ 不用指纹重置（只留 TTL/legacy 兜底）', '3|0',
      join1(r.attempts.v.count, r.reset.length))
  }
  // ⑦ 边界：指纹变化但刚失败（< minRetryMs）⇒ 本轮保留，避免相邻运行把同一波失败反复清零。
  {
    const r = decay({ attempts: { v: { count: 3, fingerprint: FP_B, lastFailureAt: iso(60 * 1000) } } })
    check('sla', '计数衰减：指纹变化但距上次失败 < 5min ⇒ 本轮保留（最短重试间隔）', '3|0',
      join1(r.attempts.v.count, r.reset.length))
  }
  // ⑧ 失败写入：count+1、写当前指纹、写 ISO 时间；选目标必须读得懂对象格式的 count。
  {
    const r = recordAttemptFailure({
      attempts: { v: { count: 2, fingerprint: FP_A, lastFailureAt: iso(10 * HOUR) } },
      version: 'v', fingerprint: FP_B, now: NOW,
    })
    check('sla', '失败计数写入：count+1、带当前根因指纹与 ISO 失败时间', '3|true|' + new Date(NOW).toISOString(),
      join1(r.attempts.v.count, r.attempts.v.fingerprint === FP_B, r.attempts.v.lastFailureAt))
    const tags = { alpha: '0.2.3-alpha.3', latest: '0.2.2-rc.5' }
    const pick = chooseTarget({
      target: '0.2.3-alpha.3', channel: 'alpha', floor: '0.2.2-rc.1', tags,
      attempts: { '0.2.3-alpha.3': { count: 3, fingerprint: FP_A, lastFailureAt: iso(HOUR) } },
      failoverAfter: 3,
    })
    check('sla', '目标回退：对象格式计数（{count:3}）同样触发降级（旧实现读数字会恒判 0）', 'fallback|0.2.2-rc.5',
      join1(pick.reason, pick.target))
  }
  // ⑨ 根因指纹函数：同内容稳定、与遍历顺序无关、文件缺失也稳定（否则每次运行都是"新根因"）。
  {
    const dir = join(TMP, 'fingerprint-fixture')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'a.mjs'), 'const a = 1\n')
    writeFileSync(join(dir, 'b.json'), '{}\n')
    writeFileSync(join(dir, 'empty.mjs'), '')
    const files = ['a.mjs', 'b.json']
    const fp1 = pipelineFingerprint({ root: dir, files })
    const fp2 = pipelineFingerprint({ root: dir, files: ['b.json', 'a.mjs'] })
    check('sla', '根因指纹：同一内容稳定、与遍历顺序无关、64 位十六进制', 'true|true',
      join1(fp1 === fp2, /^[0-9a-f]{64}$/.test(fp1)))
    writeFileSync(join(dir, 'a.mjs'), 'const a = 2\n')
    const fp3 = pipelineFingerprint({ root: dir, files })
    check('sla', '根因指纹：管线文件内容变化 ⇒ 指纹变化（"修了根因"可被识别）', 'true', String(fp3 !== fp1))
    const missHash = pipelineFingerprint({ root: dir, files: ['missing.mjs'] })
    const emptyHash = pipelineFingerprint({ root: dir, files: ['empty.mjs'] })
    check('sla', '根因指纹：文件缺失也稳定（不会每次运行都产生假的新指纹），且区别于空文件', 'true|true',
      join1(missHash === pipelineFingerprint({ root: dir, files: ['missing.mjs'] }), missHash !== emptyHash))
  }
}

// ── 单元：传输类失败（git fetch 抖动）⇒ 有界重试且不计入目标失败计数（2026-12-02）──
// 实测：autopilot 00:33 / 00:43 两轮都停在 ② 的 `git fetch autopilot main`（exit=128、
// Connection closed by UNKNOWN port 65535）。旧实现把它算成目标适配失败 —— 3 次网络抖动就永久隔离版本。
{
  const join1 = (...parts) => parts.map((p) => (p === undefined ? '-' : String(p))).join('|')
  check('sla', '传输重试参数：3 次、2/5/10s 退避、单次 timeout 120s（Lead 2026-12-02 指定）',
    '3|2000,5000,10000|120000',
    join1(FETCH_RETRY.attempts, FETCH_RETRY.backoffsMs.join(','), FETCH_RETRY.timeoutMs))
  // 两次传输失败后成功 ⇒ 3 次尝试、2s/5s 退避。
  {
    const sleeps = []
    const flaky = retryTransport((n) => (n === 3
      ? { ok: true, result: { status: 0 } }
      : { ok: false, transport: true, result: { status: 128, stderr: 'Connection closed by UNKNOWN port 65535' } }),
    { sleep: (ms) => sleeps.push(ms) })
    check('sla', '传输重试：两次失败后成功 ⇒ 3 次尝试、2s/5s 退避（抖动恢复即继续）', 'true|3|2,5',
      join1(flaky.ok, flaky.attemptsUsed, sleeps.map((ms) => ms / 1000).join(',')))
  }
  // 一直传输失败 ⇒ 3 次后放弃（有界，不是无限重试）。
  {
    const sleeps = []
    const dead = retryTransport(() => ({ ok: false, transport: true, result: { status: 128 } }),
      { sleep: (ms) => sleeps.push(ms) })
    check('sla', '传输重试：一直失败 ⇒ 3 次后放弃（有界，不重试到天荒地老）', 'false|3|2,5',
      join1(dead.ok, dead.attemptsUsed, sleeps.map((ms) => ms / 1000).join(',')))
  }
  // 非传输失败 ⇒ 不重试（门禁红不是网络抖动，重试只会浪费 2+5s）。
  {
    const sleeps = []
    const hard = retryTransport(() => ({ ok: false, transport: false, result: { status: 1 } }),
      { sleep: (ms) => sleeps.push(ms) })
    check('sla', '传输重试：非传输失败（门禁红）⇒ 立即放弃、不浪费退避窗口', 'false|1|0',
      join1(hard.ok, hard.attemptsUsed, sleeps.length))
  }
  // 分类矩阵：网络上/SSH/exit128 ⇒ 不计目标失败；门禁红/探针 RED ⇒ 照常计。
  {
    const cases = [
      ['显式 transport 标记', { transport: true }, true],
      ['git exit=128 + Connection closed', { message: 'git fetch autopilot main 重试 3 次仍失败（exit=128）：Connection closed by UNKNOWN port 65535' }, true],
      ['SSH 连接超时', { message: 'git fetch 失败（exit=128）：ssh: connect to host github.com port 22: Connection timed out' }, true],
      ['DNS 解析失败', { message: 'fatal: unable to access ...: Could not resolve host: github.com' }, true],
      ['raw 子进程结果 status=128', { status: 128 }, true],
      ['门禁红（真正的适配失败）', { message: 'dsh-adapt 失败（exit=1）：门禁 2/42 套失败' }, false],
      ['探针 RED', { message: '探针 RED（缺 seam plugins.bundle.config）' }, false],
    ]
    check('sla', '传输分类矩阵：网络/SSH/exit128 不计目标失败；门禁红/探针 RED 照常计', 
      cases.map(([, , transport]) => String(!transport)).join('|'),
      cases.map(([, err]) => String(countsAsTargetFailure(err))).join('|'))
    check('sla', '负向对照：非传输失败必须返回「计入」（否则判据退化成永不计数）', 'true',
      String(countsAsTargetFailure(new Error('dsh-adapt 失败（exit=1）：门禁 2/42 套失败'))))
  }
}

// ── 单元：gh（GitHub HTTPS/代理）传输失败 ⇒ 有界重试 + 最后一次直连 + 写调用幂等守卫（2026-12-02）──
// 实录：autopilot 01:48 的 ⑤ 合并 `proxyconnect tcp: dial tcp 127.0.0.1:44955: connect: connection refused`
// （run-with-proxy.sh 注入的代理端口已死，GitHub 直连可用）。gh 走 HTTPS+代理，错误形态与 git（SSH）
// 不同；401/403/404/422 是服务端拒绝（请求已到达），永不重试。写调用只有幂等 guard 证明「上次没生效」才重试。
{
  const join1 = (...parts) => parts.map((p) => (p === undefined ? '-' : String(p))).join('|')
  check('sla', 'gh 重试参数：读 3 次、写只重试 1 次、2/5/10s 退避、单次 120s', '3|1|2000,5000,10000|120000',
    join1(GH_RETRY.attempts, GH_RETRY.retriesForWrite, GH_RETRY.backoffsMs.join(','), GH_RETRY.timeoutMs))
  check('sla', '代理变量清单恒为四个（大小写两套，Go 的 ProxyFromEnvironment 都认）',
    'HTTPS_PROXY,HTTP_PROXY,https_proxy,http_proxy', PROXY_ENV_KEYS.join(','))
  // 分类矩阵（gh/Go net/http 的错误文本）。
  {
    const yes = [
      ['proxyconnect', { stderr: 'proxyconnect tcp: dial tcp 127.0.0.1:44955: connect: connection refused' }],
      ['connection reset', { stderr: 'read tcp 10.0.0.2:51514->140.82.112.3:443: read: connection reset by peer' }],
      ['i/o timeout', { stderr: 'dial tcp 140.82.112.3:443: i/o timeout' }],
      ['TLS handshake timeout', { stderr: 'net/http: TLS handshake timeout' }],
      ['unexpected EOF', { stderr: 'unexpected EOF' }],
      ['no such host', { stderr: 'dial tcp: lookup github.com: no such host' }],
      ['显式 transport 标记', { transport: true }],
    ]
    check('sla', 'gh 传输分类：proxyconnect/refused/reset/i-o timeout/TLS handshake/EOF/no such host ⇒ 传输',
      yes.map(() => 'true').join('|'), yes.map(([, err]) => String(isGhTransportFailure(err))).join('|'))
    const no = [
      ['401', { stderr: 'gh: Bad credentials (HTTP 401)' }],
      ['403', { stderr: 'gh: Resource not accessible by integration (HTTP 403)' }],
      ['404', { stderr: 'gh: Not Found (HTTP 404)' }],
      ['422', { stderr: 'gh: Validation Failed (HTTP 422)' }],
      ['HTTP/1.1 404', { stderr: 'HTTP/1.1 404 Not Found' }],
      ['普通非网络失败', { stderr: 'assertion failed: expected 1, got 2' }],
      ['spawn error（GH_BIN 不存在）', { error: 'spawn gh ENOENT' }],
    ]
    check('sla', 'gh 非传输分类：401/403/404/422 是服务端拒绝（请求已到达），绝不重试',
      no.map(() => 'false').join('|'), no.map(([, err]) => String(isGhTransportFailure(err))).join('|'))
    check('sla', '负向对照：显式 transport 标记也不能把 404 翻成传输（4xx 判定优先）', 'false',
      String(isGhTransportFailure({ transport: true, stderr: 'gh: Not Found (HTTP 404)' })))
  }
  // 直连回退：读（3 次）第 3 次、写（2 次）第 2 次；只试 1 次的不动代理。
  {
    const ENV = {
      HTTPS_PROXY: 'http://127.0.0.1:44955', HTTP_PROXY: 'http://127.0.0.1:44955',
      https_proxy: 'http://127.0.0.1:44955', http_proxy: 'http://127.0.0.1:44955',
      PATH: '/bin', GH_TOKEN: 'stub-token',
    }
    const proxied = (a, n) => PROXY_ENV_KEYS.some((k) => proxyEnvForAttempt(a, ENV, { attempts: n })[k] !== undefined)
    check('sla', '代理回退：读调用前 2 次沿用当前代理、第 3 次直连（清空四个 proxy 变量）',
      'true,true,false', [1, 2, 3].map((a) => proxied(a, 3)).join(','))
    check('sla', '代理回退：写调用只有 2 次尝试时第 2 次（唯一重试）就直连 —— 代理真死时写也能恢复',
      'true,false', [1, 2].map((a) => proxied(a, 2)).join(','))
    check('sla', '代理回退：只尝试 1 次的调用不动代理（没有重试机会，不悄悄改网络策略）', 'true', String(proxied(1, 1)))
    const kept = proxyEnvForAttempt(3, ENV, { attempts: 3 })
    check('sla', '代理回退：其余环境变量原样保留（GH_TOKEN/PATH 不能丢）', '/bin|stub-token', `${kept.PATH}|${kept.GH_TOKEN}`)
    const envs = []
    retryGh((attempt, env) => { envs.push(env); return { status: 1, stderr: 'proxyconnect tcp: connect: connection refused' } }, {
      attempts: 3, sleep: () => {}, env: ENV,
    })
    check('sla', '重试执行器真的把「最后一次直连」用在子进程环境上（不是只写在文档里）',
      'true,true,false', envs.map((e) => Boolean(e.HTTPS_PROXY)).join(','))
  }
  // retryGh：抖动恢复 / 有界 / 404 不重试 / 写守卫三态 / 写重试上限。
  {
    const sleeps = []
    const envs = []
    const flaky = retryGh((attempt, env) => {
      envs.push(env)
      return attempt < 3
        ? { status: 1, stderr: 'proxyconnect tcp: dial tcp 127.0.0.1:44955: connect: connection refused' }
        : { status: 0, stdout: 'ok' }
    }, { sleep: (ms) => sleeps.push(ms), env: { HTTPS_PROXY: 'p', HTTP_PROXY: 'p', https_proxy: 'p', http_proxy: 'p' } })
    check('sla', 'gh 读重试：两次代理失败后第 3 次成功 ⇒ 3 次尝试、2s/5s 退避、第 3 次无代理',
      'true|3|2,5|false',
      join1(flaky.ok, flaky.attemptsUsed, sleeps.map((ms) => ms / 1000).join(','), Boolean(envs[2]?.HTTPS_PROXY)))
    const dead = retryGh(() => ({ status: 1, stderr: 'proxyconnect tcp: connection refused' }), { sleep: () => {} })
    check('sla', 'gh 读重试：一直传输失败 ⇒ 3 次后放弃并标记 transport', 'false|3|true',
      join1(dead.ok, dead.attemptsUsed, dead.transport))
    const sleeps404 = []
    const notFound = retryGh(() => ({ status: 1, stderr: 'gh: Not Found (HTTP 404)' }), { sleep: (ms) => sleeps404.push(ms) })
    check('sla', 'gh 非传输：404 立即放弃、零退避（绝不重试）', 'false|1|0|false',
      join1(notFound.ok, notFound.attemptsUsed, sleeps404.length, notFound.transport))
    const guarded = retryGh(() => ({ status: 1, stderr: 'proxyconnect tcp: connection refused' }), {
      sleep: () => {}, guard: ({ attempt }) => (attempt === 1 ? { done: true, value: 'already-done' } : { done: false }),
    })
    check('sla', 'gh 写守卫：guard 说「已生效」⇒ 视为成功、不重试（请求已受理但响应丢了）', 'true|1|already-done',
      join1(guarded.ok, guarded.attemptsUsed, guarded.guardValue))
    const lateGuard = retryGh(() => ({ status: 1, stderr: 'proxyconnect tcp: connection refused' }), {
      attempts: 2, sleep: () => {}, guard: ({ attempt }) => (attempt === 2 ? { done: true, value: 'late' } : { done: false }),
    })
    check('sla', 'gh 写守卫：最后一次尝试之后仍核对（响应丢了但副作用已生效）', 'true|2|late',
      join1(lateGuard.ok, lateGuard.attemptsUsed, lateGuard.guardValue))
    const blocked = retryGh(() => ({ status: 1, stderr: 'proxyconnect tcp: connection refused' }), {
      sleep: () => {}, guard: () => { throw new Error('无法确认副作用') },
    })
    check('sla', 'gh 写守卫：guard 抛错（无法确认是否生效）⇒ 保守放弃、不重试', 'false|1|true',
      join1(blocked.ok, blocked.attemptsUsed, Boolean(blocked.guardFailed)))
    const onceOnly = retryGh(() => ({ status: 1, stderr: 'proxyconnect tcp: connection refused' }), {
      attempts: 1 + GH_RETRY.retriesForWrite, sleep: () => {},
    })
    check('sla', 'gh 写重试上限：1 + retriesForWrite = 2 次尝试（写调用不无限重试）', '2', String(onceOnly.attemptsUsed))
  }
}

// ── 子进程工具 ──────────────────────────────────────────────────────────────
const PATH_WITH_STUBS = `${BIN}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`
function cmd(exe, args, opts = {}) {
  const r = spawnSync(exe, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: opts.timeout ?? 240000,
    cwd: opts.cwd ?? ROOT,
    env: { ...process.env, ...(opts.env ?? {}) },
  })
  const status = typeof r.status === 'number' ? r.status : 1
  return { status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error ?? null, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}
const nodeAt = (root, script, args = [], opts = {}) => cmd(process.execPath, [join(root, script), ...args], opts)
const redIds = (r) => [...r.out.matchAll(/\[RED\] (\S+?): /g)].map((m) => m[1])
const yellowIds = (r) => [...r.out.matchAll(/\[YELLOW\] ([a-z-]+)/g)].map((m) => m[1])
const jsonOf = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
const verdictOf = (p) => jsonOf(p)?.verdict ?? 'missing'

const floorOfManager = (root) => /MIN_DSH_VERSION\s*=\s*'([^']+)'/.exec(readFileSync(join(root, 'scripts/server-manager.mjs'), 'utf8'))?.[1] ?? '?'

// ── 桩：npm / curl / gh（全部写在临时目录，绝不依赖本机同名可执行文件）──────
function mkStub(name, text) {
  const p = join(BIN, name)
  writeFileSync(p, text)
  chmodSync(p, 0o755)
  return p
}
// 只实现漂移检测段用到的那一条：npm view <name> dist-tags.latest
// FAKE_NPM_MAP 指向一个 JSON 映射：值 = 版本号 | '@fail' | '@empty' | 任意垃圾文本
mkStub('npm', `#!/usr/bin/env node
const { readFileSync } = require('node:fs')
const map = JSON.parse(readFileSync(process.env.FAKE_NPM_MAP, 'utf8'))
const name = process.argv[3]
const v = map[name]
if (v === undefined || v === '@fail') {
  process.stderr.write('npm ERR! code E404\\nnpm ERR! 404 Not Found - GET https://registry.npmjs.org/' + name + '\\n')
  process.exit(1)
}
if (v === '@empty') process.exit(0)
process.stdout.write(v + '\\n')
`)
// 只服务 packument 拉取：FAKE_PACKUMENT 指向本地文件；FAKE_CURL_FAIL=1 时模拟网络故障
mkStub('curl', `#!/usr/bin/env node
const { readFileSync } = require('node:fs')
if (process.env.FAKE_CURL_FAIL === '1' || !process.env.FAKE_PACKUMENT) {
  process.stderr.write('curl: (7) 假 curl：按测试要求失败\\n')
  process.exit(7)
}
process.stdout.write(readFileSync(process.env.FAKE_PACKUMENT, 'utf8'))
`)
// watch / sla 的 gh 调用：记账 + 按 FAKE_GH_ISSUES 回放已有 issue 列表
const GH_STUB = mkStub('gh', `#!/usr/bin/env node
const { appendFileSync, readFileSync, existsSync } = require('node:fs')
const args = process.argv.slice(2)
if (process.env.GH_CALLS) appendFileSync(process.env.GH_CALLS, args.join(' ') + '\\n')
if (args[0] === 'label') process.exit(0)
if (args[0] === 'issue' && args[1] === 'list') {
  const p = process.env.FAKE_GH_ISSUES || ''
  process.stdout.write(existsSync(p) ? readFileSync(p, 'utf8') : '[]')
  process.exit(0)
}
if (args[0] === 'issue' && args[1] === 'create') { process.stdout.write('https://github.com/karoc/dsh-desktop/issues/999\\n'); process.exit(0) }
if (args[0] === 'issue' && args[1] === 'comment') process.exit(0)
if (args[0] === 'api') { process.stdout.write(process.env.FAKE_GH_API ?? ''); process.exit(0) }
process.exit(0)
`)

// 有状态 gh 桩：list 读状态文件、create/edit/comment/close 真改状态。
// 幂等断言（run(); run() ⇒ open 数量不增加）必须用它 —— 回放固定列表的桩永远看不到第二次运行
// 是否又 create 了一条（那样断言会恒真）。失败注入：FAKE_GH_FAIL=create,edit,comment,close；
// FAKE_GH_DROP_LABELS=1 复刻事故（label/assignee 静默丢失）；FAKE_GH_SLEEP_MS 放大并发窗口。
const GH_STATE_STUB = mkStub('gh-stateful', `#!/usr/bin/env node
const { readFileSync, writeFileSync, existsSync, appendFileSync } = require('node:fs')
const args = process.argv.slice(2)
const STATE = process.env.FAKE_GH_STATE || ''
if (process.env.GH_CALLS) appendFileSync(process.env.GH_CALLS, args.join(' ') + '\\n')
const sleepFor = Number(process.env.FAKE_GH_SLEEP_MS || 0)
if (sleepFor > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sleepFor)
const load = () => ((STATE && existsSync(STATE)) ? JSON.parse(readFileSync(STATE, 'utf8')) : [])
const save = (x) => { if (STATE) writeFileSync(STATE, JSON.stringify(x, null, 2)) }
const fail = (op) => (process.env.FAKE_GH_FAIL || '').split(',').filter(Boolean).includes(op)
const die = (op) => { process.stderr.write('GraphQL: Resource not accessible by personal access token (' + op + ')\\n'); process.exit(1) }
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null }
const opts = (name) => args.reduce((acc, a, i) => (a === name ? acc.concat(args[i + 1]) : acc), [])
if (args[0] === 'label') process.exit(0)
if (args[0] === 'issue' && args[1] === 'list') {
  const want = opt('--state') || 'open'
  process.stdout.write(JSON.stringify(load().filter((i) => want === 'all' || i.state === 'open')))
  process.exit(0)
}
if (args[0] === 'issue' && args[1] === 'view') {
  const it = load().find((i) => i.number === Number(args[2]))
  if (!it) { process.stderr.write('issue not found\\n'); process.exit(1) }
  process.stdout.write(JSON.stringify(it)); process.exit(0)
}
if (args[0] === 'issue' && args[1] === 'create') {
  if (fail('create')) die('createIssue')
  const list = load()
  const n = (list.reduce((m, i) => Math.max(m, i.number), 0) || 200) + 1
  const drop = process.env.FAKE_GH_DROP_LABELS === '1'
  list.push({ number: n, title: opt('--title'), body: readFileSync(opt('--body-file'), 'utf8'),
    labels: drop ? [] : opts('--label').map((name) => ({ name })),
    assignees: drop ? [] : opts('--assignee').map((login) => ({ login })),
    createdAt: new Date().toISOString(), state: 'open', comments: [] })
  save(list); process.stdout.write('https://github.com/karoc/dsh-desktop/issues/' + n + '\\n'); process.exit(0)
}
if (args[0] === 'issue' && args[1] === 'edit') {
  if (fail('edit')) die('updateIssue')
  const list = load(); const it = list.find((i) => i.number === Number(args[2]))
  if (!it) die('updateIssue')
  const t = opt('--title'); if (t) it.title = t
  const bf = opt('--body-file'); if (bf) it.body = readFileSync(bf, 'utf8')
  for (const l of opts('--add-label')) if (!(it.labels || []).some((x) => x.name === l)) (it.labels = it.labels || []).push({ name: l })
  for (const a of opts('--add-assignee')) if (!(it.assignees || []).some((x) => x.login === a)) (it.assignees = it.assignees || []).push({ login: a })
  save(list); process.exit(0)
}
if (args[0] === 'issue' && args[1] === 'comment') {
  if (fail('comment')) die('addComment')
  const list = load(); const it = list.find((i) => i.number === Number(args[2]))
  if (!it) die('addComment')
  it.comments = it.comments || []
  it.comments.push({ body: opt('--body') })
  save(list); process.exit(0)
}
if (args[0] === 'issue' && args[1] === 'close') {
  if (fail('close')) die('closeIssue')
  const list = load(); const it = list.find((i) => i.number === Number(args[2]))
  if (!it) die('closeIssue')
  it.state = 'closed'; save(list); process.exit(0)
}
if (args[0] === 'api') { process.stdout.write(process.env.FAKE_GH_API || ''); process.exit(0) }
process.exit(0)
`)

// ── 地板真源的 git 桩（2026-11-16）──────────────────────────────────────────
// `dsh-watch` / `dsh-sla-report` 的 git 唯一注入点都是 `GIT_BIN`（与 autopilot 同一约定）。桩只接管两件事：
//   · `fetch` ⇒ 立即返回（**测试绝不联网**；FAKE_GIT_FETCH_FAIL=1 时模拟 fetch 失败）
//   · `show origin/main:<file>` ⇒ 回 FAKE_GIT_SHOW_FILE 的内容（FAKE_GIT_SHOW_FAIL=1 时失败）
// 其余命令原样交给真 git（GIT_REAL）—— GIT_SLUG / tree-guard / tag 读取的行为不受影响，日志里可看到真实调用。
// watch 组与 sla 组共用同一个桩：这样"地板到底从哪儿读"才是可控变量 —— 桩里 show 返回的地板与工作树那份
// **故意不同**，实现若仍读工作树，两组的断言必红（负向对照不靠"再加一条恒真断言"）。
const GIT_REAL = (() => {
  const g = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' })
  const p = (g.stdout ?? '').trim()
  return p || null
})()
const GIT_STUB = mkStub('git-floor', `#!/usr/bin/env node
const { spawnSync } = require('node:child_process')
const { appendFileSync, existsSync, readFileSync } = require('node:fs')
const args = process.argv.slice(2)
if (process.env.GIT_CALLS) appendFileSync(process.env.GIT_CALLS, args.join(' ') + '\\n')
const die = (msg) => { process.stderr.write(msg + '\\n'); process.exit(128) }
if (args.includes('fetch')) {
if (process.env.FAKE_GIT_FETCH_FAIL === '1') die('fatal: unable to access origin（FAKE_GIT_FETCH_FAIL）')
process.exit(0)
}
if (args.includes('show') && args.some((a) => a.startsWith('origin/main:'))) {
if (process.env.FAKE_GIT_SHOW_FAIL === '1') die("fatal: path 'scripts/server-manager.mjs' does not exist in 'origin/main'")
const f = process.env.FAKE_GIT_SHOW_FILE
if (!f || !existsSync(f)) die('fatal: 假 git：没有可用的 FAKE_GIT_SHOW_FILE')
process.stdout.write(readFileSync(f, 'utf8')); process.exit(0)
}
const real = process.env.GIT_REAL
if (!real) process.exit(0)   // 没有真 git 时其它命令一律"空成功"（tree-guard 会自己报 unknown，不影响本组断言）
const r = spawnSync(real, args, { stdio: 'inherit' })
process.exit(typeof r.status === 'number' ? r.status : 1)
`)
const GIT_FLOOR_ENV = { GIT_BIN: GIT_STUB, GIT_REAL }

// ── 合成 runtime（探针/适配的夹具；只在临时目录里造）──────────────────────
const SEAMS = ['settings.section', 'configForms', '__ModuleLoader__', 'settings.general.item', 'plugins.bundle.config', 'conversation.chat.reasoning.body']
const CLI_FLAGS = ['--port', '--patch', '--profile', '--dump-config']
const ALL_DEPS = { '@deepseek-ai/dsh-subprocess-local': '0.2.1', koffi: '2.9.0', 'node-pty': '1.0.0', '@google/genai': '0.1.0', protobufjs: '7.0.0' }
/** 造一个最小假 runtime：版本号 / seam 清单 / CLI 开关 / 依赖清单都可注入。 */
function mkRuntime(dir, version, { seams = true, flags = true, deps = ALL_DEPS } = {}) {
  rmSync(dir, { recursive: true, force: true })
  const dshDir = join(dir, 'node_modules/@deepseek-ai/dsh')
  const webApp = join(dir, 'node_modules/@deepseek-ai/dsh-web-app')
  mkdirSync(join(dshDir, 'lib'), { recursive: true })
  mkdirSync(webApp, { recursive: true })
  writeFileSync(join(dshDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version, dependencies: deps }, null, 2))
  // 权威 dump：打印 fixture 的扁平化 id（- id: <x>）⇒ overlay 契约门禁能过
  writeFileSync(join(dshDir, 'lib/bin.js'), `const fs = require('fs')\n`
    + `const ids = JSON.parse(fs.readFileSync(${JSON.stringify(FIXTURE)}, 'utf8')).ids\n`
    + `process.stdout.write(ids.map((i) => '- id: ' + i + '\\n').join(''))\n`)
  writeFileSync(join(webApp, 'cordis.patch.yml'), '# fake upstream\n')
  const strings = [
    ...(seams ? SEAMS : SEAMS.filter((s) => s !== 'plugins.bundle.config')),
    ...(flags ? CLI_FLAGS : []),
  ]
  writeFileSync(join(webApp, 'lib.js'), `export const seams = [\n${strings.map((s) => `  '${s}',`).join('\n')}\n]\n`)
  return dir
}
const rtPath = (name) => join(TMP, 'rt', name)

/** 共享夹具：合成 runtime。probe 组与 adapt 组都要用 —— 谁先跑谁先造（幂等）。 */
let RUNTIMES = null
function ensureRuntimes() {
  if (RUNTIMES) return RUNTIMES
  const floor = floorOfManager(ROOT)
  const crash = mkRuntime(rtPath('r-crash'), floor)
  writeFileSync(join(crash, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), 'process.exit(3)\n')  // 被调门禁崩
  const peerPkg = mkRuntime(rtPath('r-peerpkg'), floor)
  const slots = join(peerPkg, 'node_modules/@deepseek-ai/dsh-client-ui-slots')
  mkdirSync(slots, { recursive: true })
  writeFileSync(join(slots, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-client-ui-slots', version: '0.0.1' }))
  RUNTIMES = {
    floor,
    good: mkRuntime(rtPath('r-good'), floor),
    ver: mkRuntime(rtPath('r-ver'), '0.1.9'),
    seam: mkRuntime(rtPath('r-seam'), floor, { seams: false }),
    peer: mkRuntime(rtPath('r-peer'), '0.1.6'),
    crash,
    nat: mkRuntime(rtPath('r-nat'), floor, { deps: Object.fromEntries(Object.entries(ALL_DEPS).filter(([k]) => k !== 'node-pty')) }),
    flag: mkRuntime(rtPath('r-flag'), floor, { flags: false }),
    peerPkg,
  }
  return RUNTIMES
}

// ══ 1. probe ═══════════════════════════════════════════════════════════════
function groupProbe() {
  console.log('\n── 1. dsh-compat-probe：判据在"该红"时会红吗 ─────────────────────')
  const R = ensureRuntimes()
  const floor = R.floor
  const fixture = jsonOf(FIXTURE)
  check('probe', '前置：壳地板 == patch 夹具采集版本（不一致则该组的"正向对照"不存在）',
    true, floor === fixture?.dshVersion, { detail: `地板=${floor} 夹具=${fixture?.dshVersion}` })

  const goodRep = join(TMP, 'rt/good.json')
  let r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', ['--runtime', R.good, '--json', goodRep])
  check('probe', '正向对照：合成 runtime（版本=地板=夹具、seam/CLI/native/peer 齐）⇒ GREEN + exit 0', '0|green', `${r.status}|${verdictOf(goodRep)}`)

  r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', ['--runtime', R.ver])
  check('probe', 'runtime 版本 ≠ 地板/夹具 ⇒ exit 1', '1', String(r.status))
  check('probe', '  且红条目同时含 version-vs-floor 与 version-vs-fixture', 'version-vs-floor,version-vs-fixture', redIds(r).join(','))

  r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', ['--runtime', R.seam])
  check('probe', 'seam `plugins.bundle.config` 消失 ⇒ exit 1', '1', String(r.status))
  check('probe', '  且红条目 id = seam:plugins.bundle.config', 'seam:plugins.bundle.config', redIds(r).join(','))

  r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', ['--runtime', R.peer])
  check('probe', 'dsh 版本低于预装 bundle 的 peer 下限 ⇒ exit 1', '1', String(r.status))
  check('probe', '  且 peer 判据逐包报红（≥3 条 peer* 红：CLI 版本信号 / 已装 peer 包）', true,
    redIds(r).filter((id) => id.startsWith('peer')).length >= 3, { detail: redIds(r).join(',') })

  // overlay 目标行契约：交给既有权威门禁（test-patch-targets --runtime）；探针必须把它包成 red 而不是自己崩
  r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', ['--runtime', R.crash])
  check('probe', '被调门禁崩（bin.js exit 3）⇒ 探针不崩、判 overlay RED + exit 1', '1|overlay-targets', `${r.status}|${redIds(r).join(',')}`)
  const rNoBin = mkRuntime(rtPath('r-nobin'), floor)
  rmSync(join(rNoBin, 'node_modules/@deepseek-ai/dsh/lib/bin.js'))
  r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', ['--runtime', rNoBin])
  check('probe', 'bin.js 缺失 ⇒ overlay RED + exit 1', '1|overlay-targets', `${r.status}|${redIds(r).join(',')}`)
  const rNoIds = mkRuntime(rtPath('r-noids'), floor)
  writeFileSync(join(rNoIds, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), 'process.exit(0)\n')
  r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', ['--runtime', rNoIds])
  check('probe', '--dump-config 吐空 ⇒ overlay RED + exit 1（不许静默绿）', '1|overlay-targets', `${r.status}|${redIds(r).join(',')}`)

  r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', ['--runtime', join(TMP, 'rt/不存在')])
  check('probe', 'runtime 目录不存在 ⇒ FATAL + exit 2（不是 exit 0/1 的模糊态）', '2|true', `${r.status}|${r.stderr.includes('FATAL')}`)
  const rNoPkg = join(TMP, 'rt/r-nopkg')
  rmSync(rNoPkg, { recursive: true, force: true })
  mkdirSync(rNoPkg, { recursive: true })
  r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', ['--runtime', rNoPkg])
  check('probe', '目录里没有 @deepseek-ai/dsh ⇒ exit 2', '2', String(r.status))
  r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', [])
  check('probe', '缺 --runtime ⇒ usage + exit 2', '2', String(r.status))

  const badJson = mkRuntime(rtPath('r-badjson'), floor)
  writeFileSync(join(badJson, 'node_modules/@deepseek-ai/dsh/package.json'), '{ "version": \n')
  r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', ['--runtime', badJson])
  check('probe', 'dsh/package.json 是坏 JSON ⇒ exit ≠ 0（fail-closed）', true, r.status !== 0)
  check('probe', '  报错是异常栈而不是判据失败（KNOWN_GAP：错误文案不合格，但方向是 fail-closed）', true,
    /SyntaxError|JSON\.parse/.test(r.out), { gap: true })

  const noDir = join(TMP, 'rt/不存在/out.json')
  r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', ['--runtime', R.seam, '--json', noDir])
  check('probe', '--json 目标目录不存在 ⇒ exit ≠ 0（fail-closed，不是假绿）', true, r.status !== 0)
  check('probe', '  但报告没写出来（KNOWN_GAP：判定已算完却崩在写文件上，调用方读不到红）', true,
    !existsSync(noDir), { gap: true })

  // 分级：这两类风险只报 YELLOW（exit 0）—— 审计定性为"中"，尚未修
  r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', ['--runtime', R.nat])
  check('probe', '缺 native 白名单包（node-pty）⇒ 只 YELLOW、exit 0（KNOWN_GAP：单跑探针时这条没门禁）', '0|native-build',
    `${r.status}|${yellowIds(r).join(',')}`, { gap: true })
  r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', ['--runtime', R.flag])
  check('probe', '四个 CLI 开关全搜不到 ⇒ 只 YELLOW、exit 0（KNOWN_GAP：文本搜索本身对动态拼装不成立）', '0|cli-flags',
    `${r.status}|${yellowIds(r).join(',')}`, { gap: true })
  // 真的装一个不满足范围的 peer 包本体：判据不读它，只看 dsh CLI 版本 ⇒ 部分升级（CLI 到位、子包滞后）漏判
  const peerPkgRep = join(TMP, 'rt/peerpkg.json')
  r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', ['--runtime', R.peerPkg, '--json', peerPkgRep])
  check('probe', '装了不满足 peer 范围的 @deepseek-ai/dsh-client-ui-slots@0.0.1 ⇒ RED + exit 1（读 peer 包本体，'
    + 'CLI 版本当代理会漏判"子包滞后"）', '1|red|peer:dsh-kanban',
  `${r.status}|${verdictOf(peerPkgRep)}|${redIds(r).join(',')}`)
  check('probe', '  缺 optional peer 包**不**制造假红（四个预装包的 peer 全是 peerDependenciesMeta.optional）', '0',
    String(jsonOf(goodRep)?.counts?.red))

  // 分级开关：默认行为不变（yellow 仍 exit 0，上面已断言），要门禁就显式 --fail-on-yellow
  r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', ['--runtime', R.nat, '--fail-on-yellow'])
  check('probe', 'native 白名单缺包 + --fail-on-yellow ⇒ exit 1（把"只 yellow"升级成门禁的显式开关）', '1', String(r.status))
  r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', ['--runtime', R.good, '--fail-on-yellow'])
  check('probe', '  正向对照：GREEN 的 runtime 加 --fail-on-yellow 仍是 exit 0（不误伤）', '0', String(r.status))

  // 演练假设开关（--assume-floor/--assume-fixture）：只服务 dsh-adapt --dry-run，必须**响亮且可证伪**
  const assumeRep = join(TMP, 'rt/assume.json')
  r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', ['--runtime', R.ver, '--assume-floor', '0.1.9', '--assume-fixture', '0.1.9', '--json', assumeRep])
  check('probe', '演练假设生效：把 floor/fixture 假设成 runtime 的版本 ⇒ 版本判据不再红 + exit 0', '0', String(r.status))
  check('probe', '  且报告里 rehearsal=true、assumed.floor/fixture 都写出来（调用方可证伪"演练成了"）', 'true|0.1.9|0.1.9',
    `${jsonOf(assumeRep)?.rehearsal}|${jsonOf(assumeRep)?.assumed?.floor}|${jsonOf(assumeRep)?.assumed?.fixture}`)
  check('probe', '  且 stdout 明说"演练模式 / 不代表真实一致"（不静默假设）', 'true|true',
    `${r.stdout.includes('演练模式')}|${r.stdout.includes('不代表')}`)
  r = nodeAt(ROOT, 'scripts/dsh-compat-probe.mjs', ['--runtime', R.good, '--assume-floor', 'garbage'])
  check('probe', '--assume-floor 是垃圾版本号 ⇒ exit 2（坏输入不静默降级成"没给"）', '2', String(r.status))
}

// ══ 2. sla-report --check ══════════════════════════════════════════════════
function groupSla() {
  console.log('\n── 2. dsh-sla-report --check：没有数据 ≠ 达标 ────────────────────')
  const SLA = join(TMP, 'sla')
  mkdirSync(SLA, { recursive: true })
  // 行形状与报表输出一致（inScope 只看 t0 是否晚于 --since 默认 2026-10-19）
  const row = (shell, hours, t0 = '2026-10-19T00:00:00Z') => ({
    shell, floor: '0.2.1-rc.2', t0,
    publishedAt: new Date(new Date(t0).getTime() + hours * 3600000).toISOString(),
    total: hours, ok: hours <= 6,
  })
  // 阈值口径必须同源：报表要带 slaHours，门禁拿它对账（2026-10-19 起；旧实现硬编码 6h 忽略报表）
  const write = (name, perVersion, extra = {}) => {
    const p = join(SLA, name)
    writeFileSync(p, JSON.stringify({ slaHours: 6, ...extra, perVersion }, null, 2))
    return p
  }
  const writeRaw = (name, payload) => { const p = join(SLA, name); writeFileSync(p, JSON.stringify(payload, null, 2)); return p }
  const old = '2026-10-01T00:00:00Z'
  const sla = (file, extra = []) => nodeAt(ROOT, 'scripts/dsh-sla-report.mjs', ['--check', file, ...extra])
  // 窗口语义：5 个版本都在 --since 口径内（t0 递增），前 2 个超标、后 3 个达标
  const winRows = () => [
    row('a', 99, '2026-10-19T01:00:00Z'), row('b', 88, '2026-10-19T02:00:00Z'),
    row('c', 1, '2026-10-19T03:00:00Z'), row('d', 2, '2026-10-19T04:00:00Z'), row('e', 3, '2026-10-19T05:00:00Z'),
  ]

  check('sla', '最近 3 个版本全达标 ⇒ exit 0', '0', String(sla(write('ok.json', [row('a', 1), row('b', 2), row('c', 3)])).status))
  const bad = write('bad.json', [row('a', 9), row('b', 8), row('c', 7)])
  let r = sla(bad)
  check('sla', '最近 3 个版本全超 6h ⇒ exit 1', '1', String(r.status))
  check('sla', '  且逐条点名超时版本（shell=时长）', true, /a=9\.00h/.test(r.out), { detail: r.out.trim().split('\n').slice(-1)[0] ?? '' })
  check('sla', '超标都在 --recent 3 窗口之外 ⇒ exit 0（窗口语义成立）', '0', String(sla(write('out.json', winRows())).status))
  check('sla', '首发早于 --since 的历史欠账只展示、不影响退出码 ⇒ exit 0', '0|true',
    (() => { const rr = sla(write('hist.json', [row('a', 99, old), row('b', 88, old)])); return `${rr.status}|${rr.out.includes('历史欠账')}` })(),
    { detail: '否则门禁在历史上恒红，等于没有门禁' })

  r = sla(write('nopv.json', undefined, { stats: ['已量出版本：0'] }))
  check('sla', 'perVersion 缺失 ⇒ exit 1（旧实现 0/0 ⇒ exit 0，假绿）', '1', String(r.status))
  check('sla', '  且说清"量不出任何版本不能算通过"', true, r.out.includes('perVersion 为空'))
  check('sla', 'perVersion 为空数组 ⇒ exit 1', '1', String(sla(write('empty.json', [])).status))
  check('sla', '报表文件不存在 ⇒ exit 1（读不到 = 没判断）', '1', String(sla(join(SLA, '没有这个文件.json')).status))
  check('sla', '报表是坏 JSON ⇒ exit 1（fail-closed）', '1', String(sla(writeRaw('broken.json', '{ perVersion: ')).status))
  check('sla', '--since 是垃圾日期 ⇒ exit 2（不留默认口径静默判）', '2', String(sla(bad, ['--since', 'garbage']).status))

  // 阈值口径同源（2026-10-19 修）：报表里的 slaHours 与脚本常量不一致 ⇒ 红，不静默择一
  check('sla', '报表 slaHours 缺失 ⇒ exit 1 + 明说"口径不可判定"（不拿硬编码 6h 静默替代）', '1|true',
    (() => { const rr = sla(writeRaw('nohours.json', { perVersion: [row('a', 1)] })); return `${rr.status}|${rr.out.includes('没有 slaHours')}` })())
  check('sla', '报表 slaHours=1（与门禁的 6h 漂移）⇒ exit 2 + 明说"口径漂移"', '2|true',
    (() => { const rr = sla(write('hours.json', [row('a', 1)], { slaHours: 1 })); return `${rr.status}|${rr.out.includes('口径漂移')}` })())

  // 窗口参数必须是正整数：0/非数字/负数都会静默改变门禁口径（2026-10-19 修）
  check('sla', '--recent 0 ⇒ exit 2（旧实现退化成"检查全部版本"）', '2', String(sla(write('out2.json', winRows()), ['--recent', '0']).status))
  check('sla', '--recent abc ⇒ exit 2（旧实现 NaN ⇒ 静默检查全部）', '2', String(sla(write('out3.json', winRows()), ['--recent', 'abc']).status))
  check('sla', '--recent -1 ⇒ exit 2（负数会丢行）', '2', String(sla(write('out4.json', winRows()), ['--recent', '-1']).status))
  check('sla', '--recent 2 是合法值（只查最近 2 个）⇒ exit 0', '0', String(sla(write('out5.json', winRows()), ['--recent', '2']).status))

  // ── 待适配 vs 已被更高地板覆盖（2026-10-31）────────────────────────────────
  // 旧判据「没有任何壳版本**恰好**携带该版本作地板」会把被跳过的预发布永久算成 pending
  // （实录 rc.3/rc.4 被 rc.5 跳过）。判据必须用**语义化版本比较**：首次实跑抓到反例 ——
  // `0.2.2-alpha.2` 的发布时间早于 `0.2.1-rc.5`，按时间比会被误判成"已被覆盖"，但它语义上更高。
  const measuredRows = [
    { shell: 'v0.21.0', floor: '0.2.1-rc.2', publishedAt: '2026-10-24T14:00:00Z' },
    { shell: 'v0.21.1', floor: '0.2.1-rc.5', publishedAt: '2026-10-29T23:58:07Z' },
  ]
  const plan = classifyPendingVersions({
    versions: ['0.2.1-rc.3', '0.2.1-rc.4', '0.2.2-alpha.2'],
    measured: measuredRows, carriedFloors: new Set(['0.2.1-rc.5']),
  })
  check('sla', '被更高地板跳过的 rc.3/rc.4 ⇒ 归入 covered、不再算 pending（旧实现永久 pending）', '1|2|0.2.1-rc.5',
    `${plan.pending.length}|${plan.covered.length}|${plan.covered[0]?.floor}`)
  check('sla', '  ⇒ pending 只剩 alpha（0.2.2-alpha.2）', '0.2.2-alpha.2', String(plan.pending[0]))
  check('sla', '  ⇒ **反例**：alpha 发布时间早于 rc.5 但语义上更高，不得判"已被覆盖"（时间代理会误判）', 'false|true',
    `${plan.covered.some((c) => c.version === '0.2.2-alpha.2')}|${plan.pending.includes('0.2.2-alpha.2')}`)
  check('sla', '覆盖者取**最早**发布的那次抬地板 ⇒ v0.21.1（rc.2 语义上更旧）', 'v0.21.1', String(plan.covered[0]?.shell))
  check('sla', '解析不出版本语义的版本 ⇒ 保守留在 pending（不静默清账）', '0|1',
    (() => { const p = classifyPendingVersions({ versions: ['0.2.x'], measured: measuredRows }); return `${p.covered.length}|${p.pending.length}` })())
  check('sla', '恰好被某壳版本携带过（carriedFloors）⇒ 两类都不进（它已进两段表）', '0|0',
    (() => { const p = classifyPendingVersions({ versions: ['0.2.1-rc.5'], measured: measuredRows, carriedFloors: new Set(['0.2.1-rc.5']) }); return `${p.pending.length}|${p.covered.length}` })())
  check('sla', '空输入安全', '0|0',
    (() => { const p = classifyPendingVersions({}); return `${p.pending.length}|${p.covered.length}` })())
  // ── 地板真源 = origin/main（2026-11-16，与 dsh-watch 同源）──────────────────
  // 事故 #259 的同一形态：watch 读工作树时地板落后于发布状态；而 sla-report 的「当前状态」块当时仍按
  // HEAD 读 ⇒ 工作树漂到 feature 分支后，同一台机器上两张表给出两个「壳地板」。下面用与 watch 组
  // 同一套 git 桩（GIT_FLOOR_ENV）构造负向对照：桩里 origin/main 那份与工作树**故意不同** ⇒
  // 实现若退回读工作树，断言必红（不靠再加一条恒真断言）。
  const SLA_WT_FLOOR = floorOfManager(ROOT)
  const SLA_ORIGIN_FLOOR = SLA_WT_FLOOR === '9.9.9-origin' ? '9.9.8-origin' : '9.9.9-origin'
  const slaOriginManager = join(SLA, 'origin-main-server-manager.mjs')
  writeFileSync(slaOriginManager, "const MIN_DSH_VERSION = '" + SLA_ORIGIN_FLOOR + "'")
  const slaPackument = join(SLA, 'packument.json')
  writeFileSync(slaPackument, JSON.stringify({
    'dist-tags': { latest: '0.2.1' }, time: { '0.2.1': '2026-10-18T12:00:00Z' },
  }))
  // gh 桩回放空 issue / 空 release（本组只验地板取数；--check 路径不经过这里，也不该付 fetch 成本）。
  const slaFloor = (name, extra = [], env = {}) => {
    const out = join(SLA, 'floor-' + name + '.json')
    const r = cmd(process.execPath, [join(ROOT, 'scripts/dsh-sla-report.mjs'), '--json', out, '--repo', 'karoc/dsh-desktop', ...extra], {
      env: {
        ...privateTmpEnv, PATH: PATH_WITH_STUBS, FAKE_PACKUMENT: slaPackument,
        GH_BIN: GH_STUB, FAKE_GH_ISSUES: '', FAKE_GH_API: '',
        ...GIT_FLOOR_ENV, ...env,
      },
    })
    return { ...r, json: jsonOf(out) }
  }
  const slaGitCalls = join(SLA, 'git-calls.log')
  const resetSlaGitCalls = () => writeFileSync(slaGitCalls, '')
  const slaGitCallsText = () => (existsSync(slaGitCalls) ? readFileSync(slaGitCalls, 'utf8') : '')

  resetSlaGitCalls()
  let fr = slaFloor('origin', [], { FAKE_GIT_SHOW_FILE: slaOriginManager, GIT_CALLS: slaGitCalls })
  check('sla', '地板 (a) 工作树与 origin/main 不同 ⇒ 报表取 origin/main（真源不是工作树）', SLA_ORIGIN_FLOOR + '|origin/main',
    `${fr.json?.currentStatus?.floor}|${fr.json?.currentStatus?.floorSource}`)
  check('sla', '  ⇒ 负向对照成立：两份地板确实不同（否则本断言无效）', 'true', String(SLA_WT_FLOOR !== SLA_ORIGIN_FLOOR))
  check('sla', '  ⇒ 真的做了有界 fetch + git show origin/main:<file>（不是 readFileSync 工作树）', 'true|true',
    `${slaGitCallsText().includes('fetch --no-tags origin main')}|${slaGitCallsText().includes('show origin/main:scripts/server-manager.mjs')}`)
  check('sla', '地板 (d) 人读输出带「真源 origin/main」+ 读到的文件名', 'true|true',
    `${fr.stdout.includes('真源 origin/main')}|${fr.stdout.includes('scripts/server-manager.mjs')}`)
  const slaOriginSrc = fr.json?.currentStatus?.floorSource

  fr = slaFloor('fallback', [], { GIT_BIN: '/bin/false' })
  const slaFallbackWarn = fr.stderr.split('\n').filter((l) => l.includes('地板真源回退到工作树'))
  check('sla', '地板 (b) git 取不到（GIT_BIN=/bin/false）⇒ 回退工作树，floorSource=worktree', 'worktree|' + SLA_WT_FLOOR,
    `${fr.json?.currentStatus?.floorSource}|${fr.json?.currentStatus?.floor}`)
  check('sla', '  ⇒ stderr 恰好一行告警（工具名 + 真源 + 原因 + 读数），人读输出标回退', '1|true|true|true',
    `${slaFallbackWarn.length}|${slaFallbackWarn[0]?.startsWith('!! dsh-sla-report：地板真源回退到工作树')}|${slaFallbackWarn[0]?.includes('取不到 origin/main:scripts/server-manager.mjs')}|${fr.stdout.includes('真源 worktree·回退：取不到 origin/main')}`)
  const slaWorktreeSrc = fr.json?.currentStatus?.floorSource

  resetSlaGitCalls()
  fr = slaFloor('arg', ['--floor', '0.1.2'], { GIT_CALLS: slaGitCalls, FAKE_GIT_SHOW_FILE: slaOriginManager })
  check('sla', '地板 (c) --floor 是最高优先级：覆盖真源、floorSource=arg、且不跑 git', 'true|true|true',
    `${fr.json?.currentStatus?.floorSource === 'arg'}|${fr.json?.currentStatus?.floor === '0.1.2'}|${!slaGitCallsText().includes('fetch') && !slaGitCallsText().includes('show origin/main')}`)
  const slaArgSrc = fr.json?.currentStatus?.floorSource
  check('sla', '地板 (c) JSON floorSource 三种取值各有一例：arg / origin/main / worktree', 'arg,origin/main,worktree',
    [slaArgSrc, slaOriginSrc, slaWorktreeSrc].sort().join(','))

  fr = slaFloor('fetchfail', [], { FAKE_GIT_FETCH_FAIL: '1', FAKE_GIT_SHOW_FILE: slaOriginManager })
  check('sla', '地板 (e) fetch 失败不阻塞：仍用本地 origin/main，并告警可能不是最新', SLA_ORIGIN_FLOOR + '|origin/main|true',
    `${fr.json?.currentStatus?.floor}|${fr.json?.currentStatus?.floorSource}|${fr.stderr.includes('git fetch origin main 失败')}`)

  const floorLibSrc = readFileSync(join(ROOT, 'scripts/lib/floor-source.mjs'), 'utf8')
  check('sla', '地板 fetch 有界：GIT_TIMEOUT_MS=20000 且真的传给 spawnSync', '20000|true',
    `${GIT_TIMEOUT_MS}|${floorLibSrc.includes('timeout: GIT_TIMEOUT_MS')}`)
}

// ══ 3. watch ═══════════════════════════════════════════════════════════════
function groupWatch() {
  console.log('\n── 3. dsh-watch：违约判定在门槛前后与坏输入下 fail-closed 吗 ──────')
  const W = join(TMP, 'watch')
  mkdirSync(W, { recursive: true })
  let seq = 0
  const packument = (tags, time = {}) => {
    seq += 1
    const p = join(W, `pack-${seq}.json`)
    writeFileSync(p, JSON.stringify({ 'dist-tags': tags, time }, null, 2))
    return p
  }
  const watch = ({ pack, args, out = true, env = {} }) => {
    const o = join(W, `w-${++seq}.json`)
    // 每次运行一个独立 --state-dir：脚本默认用 ~/.dsh（真实锁/PAUSE 所在），
    // 测试绝不能去碰真实目录（否则可能被本机 timer 的锁挤掉，或在真实 PAUSE 存在时静默零写）。
    const sd = join(W, 'sd', `run-${seq}`)
    const r = cmd(process.execPath, [join(ROOT, 'scripts/dsh-watch.mjs'), ...(out ? ['--dry-run', '--json', o] : []), '--state-dir', sd, ...args], {
      env: { PATH_WITH_STUBS: undefined, ...privateTmpEnv, PATH: PATH_WITH_STUBS, FAKE_PACKUMENT: pack, GH_BIN: GH_STUB, ...GIT_FLOOR_ENV, ...env },
    })
    return { ...r, report: jsonOf(o), outPath: o }
  }
  const P = (version, iso) => packument({ latest: version }, { [version]: iso })
  const TARGET = ['--force-target', '0.2.1']


  let r = watch({ pack: P('0.2.1', '2026-10-18T18:00:06Z'), args: [...TARGET, '--force-published', '2026-10-18T18:00:06Z', '--now', '2026-10-19T00:00:00Z', '--sla-hours', '6'] })
  check('watch', 'published 距今 5.998h（门槛 6h）⇒ breached=false', 'false', String(r.report?.breached))
  r = watch({ pack: P('0.2.1', '2026-10-18T17:59:54Z'), args: [...TARGET, '--force-published', '2026-10-18T17:59:54Z', '--now', '2026-10-19T00:00:00Z', '--sla-hours', '6'] })
  check('watch', 'published 距今 6.0017h ⇒ breached=true', 'true', String(r.report?.breached))
  // 演练注入面（审计曾登记"地板/registry 不可注入"）：--floor 与 --registry 必须真的进判定与报告
  r = watch({ pack: P('0.2.1', '2026-10-18T12:00:00Z'), args: ['--floor', '9.9.9', '--now', '2026-10-19T00:00:00Z'] })
  check('watch', '--floor 注入生效：地板比 latest 新 ⇒ target=null、"无需适配"、exit 0', 'null|true',
    `${r.report?.target === null ? 'null' : r.report?.target}|${r.stdout.includes('无需适配')}`)
  r = watch({ pack: P('0.2.1', '2026-10-18T12:00:00Z'), args: ['--floor', '0.2.1-rc.2', '--registry', 'http://127.0.0.1:9', '--now', '2026-10-19T00:00:00Z'] })
  check('watch', '--floor / --registry 注入进报告（演练可完全离线复刻）', '0.2.1-rc.2|http://127.0.0.1:9',
    `${r.report?.floor}|${r.report?.registry}`)

  // ══ 2026-11-16：地板真源 = origin/main（#259「已关闭跟踪单被反复更新」的根因）════════════
  // 事故：默认读**工作树** scripts/server-manager.mjs。工作树漂到 feature 分支时地板落后于发布状态
  // （实测 main=0.2.2-rc.1 / 工作树=0.2.1-rc.5）⇒ 每轮把已适配的版本当"未适配"、去 edit 已关闭的
  // #259；autopilot 吃同一份读数。下面四组断言都靠 GIT_BIN 桩构造，**不联网、不碰真仓库**：
  // 桩里 origin/main 那份 server-manager.mjs 的地板与工作树**故意不同** ⇒ 实现若还读工作树，断言必红。
  const wtFloor = floorOfManager(ROOT)
  const originFloor = wtFloor === '9.9.9-origin' ? '9.9.8-origin' : '9.9.9-origin'
  const originManager = join(W, 'origin-main-server-manager.mjs')
  writeFileSync(originManager, `const MIN_DSH_VERSION = '${originFloor}'\n`)
  const gitCalls = join(W, 'git-calls.log')
  const resetGitCalls = () => writeFileSync(gitCalls, '')
  const gitCallsText = () => readFileSync(gitCalls, 'utf8')

  resetGitCalls()
  r = watch({ pack: P('0.2.1', '2026-10-18T12:00:00Z'), args: ['--now', '2026-10-19T00:00:00Z'],
    env: { FAKE_GIT_SHOW_FILE: originManager, GIT_CALLS: gitCalls } })
  check('watch', '(a) 工作树与 origin/main 的地板不同 ⇒ 取 origin/main（真源不是工作树）', `${originFloor}|origin/main|true`,
    `${r.report?.floor}|${r.report?.floorSource}|${String(wtFloor !== originFloor)}`)
  check('watch', '  ⇒ 真去做了有界 fetch 且用 git show 取文件（不是 readFileSync 工作树）', 'true|true|true',
    `${gitCallsText().includes('fetch --no-tags origin main')}|${gitCallsText().includes('show origin/main:scripts/server-manager.mjs')}|${r.stdout.includes('（真源 origin/main）')}`)
  const originSrc = r.report?.floorSource

  resetGitCalls()
  r = watch({ pack: P('0.2.1', '2026-10-18T12:00:00Z'), args: ['--now', '2026-10-19T00:00:00Z'], env: { GIT_BIN: '/bin/false' } })
  const fallbackWarn = r.stderr.split('\n').filter((l) => l.includes('地板真源回退到工作树'))
  check('watch', '(b) git 取不到（GIT_BIN=/bin/false）⇒ 回退工作树，floorSource=worktree', `worktree|${wtFloor}`,
    `${r.report?.floorSource}|${r.report?.floor}`)
  check('watch', '  ⇒ stderr 恰好一行明确告警（真源 + 原因 + 读数），人读输出也标"回退"', '1|true|true|true',
    `${fallbackWarn.length}|${fallbackWarn[0]?.startsWith('!! dsh-watch：地板真源回退到工作树')}|${fallbackWarn[0]?.includes('取不到 origin/main:scripts/server-manager.mjs')}|${r.stdout.includes('（真源 worktree·回退：取不到 origin/main）')}`)
  const worktreeSrc = r.report?.floorSource

  resetGitCalls()
  r = watch({ pack: P('0.2.1', '2026-10-18T12:00:00Z'), args: ['--floor', '0.1.2', '--now', '2026-10-19T00:00:00Z'],
    env: { FAKE_GIT_SHOW_FILE: originManager, GIT_CALLS: gitCalls } })
  check('watch', '(c) --floor 仍是最高优先级：覆盖真源、且不 fetch/show（floorSource=arg）', 'true|true|true',
    `${r.report?.floorSource === 'arg'}|${r.report?.floor === '0.1.2'}|${!gitCallsText().includes('fetch') && !gitCallsText().includes('show origin/main')}`)
  const argSrc = r.report?.floorSource

  check('watch', '(d) floorSource 三种取值各有一例：arg / origin/main / worktree', 'arg,origin/main,worktree',
    [argSrc, originSrc, worktreeSrc].sort().join(','))

  resetGitCalls()
  r = watch({ pack: P('0.2.1', '2026-10-18T12:00:00Z'), args: ['--now', '2026-10-19T00:00:00Z'],
    env: { FAKE_GIT_FETCH_FAIL: '1', FAKE_GIT_SHOW_FILE: originManager, GIT_CALLS: gitCalls } })
  check('watch', '(e) fetch 失败但本地已有 origin/main ⇒ 仍用 origin/main，并告警"可能不是最新"', `${originFloor}|origin/main|true`,
    `${r.report?.floor}|${r.report?.floorSource}|${r.stderr.includes('git fetch origin main 失败')}`)

  r = watch({ pack: P('0.2.1', '2026-10-19T01:00:00Z'), args: [...TARGET, '--force-published', '2026-10-19T01:00:00Z', '--now', '2026-10-19T00:00:00Z'] })
  check('watch', 'published 在未来 1h ⇒ elapsed=-1、breached=false（未到点不违约）', '-1|false', `${r.report?.elapsed}|${r.report?.breached}`)

  r = watch({ pack: P('0.2.1', '2026-10-18T12:00:00Z'), args: [...TARGET, '--force-published', '2026-10-18T12:00:00Z', '--now', 'garbage'] })
  check('watch', '--now 是垃圾 ⇒ exit 2 + 明确拒绝（旧实现 NaN ⇒ 静默判"未违约"）', '2|true', `${r.status}|${r.stderr.includes('不是合法时间')}`)
  check('watch', '  且没有写出任何"未违约"的报告（拒绝而不是继续）', true, !existsSync(r.outPath))

  r = watch({ pack: P('0.2.1', '2026-10-18T12:00:00Z'), args: [...TARGET, '--force-published', 'not-a-date', '--now', '2026-10-19T00:00:00Z'] })
  check('watch', '--force-published 是垃圾 ⇒ 不静默放行：pubUnknown=true 且 breached=true（fail-closed）', 'true|true|?',
    `${r.report?.pubUnknown}|${r.report?.breached}|${r.report?.deadline}`)
  check('watch', '  （KNOWN_GAP 已修：期限未知时按违约处理，不再落进"永远不违约"）', 'true', String(r.report?.breached), { gap: false })

  // 地板显式注入（2026-11-16）：这条断言验的是"取不到发布时间戳 ⇒ fail-closed"，不是"当前地板是多少"；
  // 不注入就会随真源（origin/main）或工作树地板漂移 —— 与 §6.15 那两条同一类耦合。
  const noTime = packument({ latest: '0.2.2' }, {})
  r = watch({ pack: noTime, args: ['--floor', '0.2.1-rc.2', '--now', '2026-10-19T00:00:00Z'] })
  check('watch', 'target 在 npm packument 里没有发布时间戳 ⇒ deadline=\'?\' 且 breached=true（fail-closed）', '?|true',
    `${r.report?.deadline}|${r.report?.breached}`)

  r = watch({ pack: P('0.2.1', '2026-10-18T12:00:00Z'), args: [...TARGET, '--force-published', '2026-10-18T12:00:00Z', '--now', '2026-10-19T00:00:00Z'] })
  check('watch', '所有通道统一 6h：正文门槛文案与 threshold 一致（2026-11-18 取消 best-effort 24h）', 'true|true',
    `${r.stdout.includes('6h 截止')}|${!r.stdout.includes('24h 截止')}`)

  // rc → 正式版转正：0.2.1 在同号 rc 之后，必须被探到（P0，2026-10-19 修）
  // **地板必须显式注入（2026-11-16 修）**：适配克隆里 dsh-adapt 第 2 步已把 MIN_DSH_VERSION 抬到**目标版本**，
  // 而下面两条断言的期望值写死了 0.2.1 / 0.2.2-rc.1 ⇒ 目标版本 >= 0.2.2-rc.1 时若读仓库地板，
  // 两条都会退化成 target=null（真实适配因此每轮被判门禁红：0.2.2-rc.1 自 2026-11-08 起全部卡在第 7 步）。
  // 断言本身要验的是"通道选择判据"，不是"当前仓库地板是多少"，故注入固定地板 0.2.1-rc.2。
  r = watch({ pack: P('0.2.1', '2026-10-18T12:00:00Z'), args: ['--floor', '0.2.1-rc.2', '--now', '2026-10-19T00:00:00Z'] })
  check('watch', 'latest 由同号 rc 转正（0.2.1 vs 地板 0.2.1-rc.2）⇒ target 落到 latest、走 6h 硬指标', '0.2.1|6',
    `${r.report?.target}|${r.report?.threshold}`)
  r = watch({ pack: packument({ latest: '0.1.9', next: '0.2.2-rc.1' }, { '0.2.2-rc.1': '2026-10-18T12:00:00Z' }), args: ['--floor', '0.2.1-rc.2', '--now', '2026-10-19T00:00:00Z'] })
  check('watch', 'latest 落后、next 超前 ⇒ target=next、统一 6h、channel=next（next 也自动适配）', '0.2.2-rc.1|6|next',
    `${r.report?.target}|${r.report?.threshold}|${r.report?.channel}`)

  r = watch({ pack: P('0.2.1', '2026-10-18T12:00:00Z'), args: [...TARGET, '--force-published', '2026-10-18T12:00:00Z', '--now', '2026-10-19T00:00:00Z'] })
  check('watch', '违约时 --dry-run 的退出码仍是 0（KNOWN_GAP：设计如此，工作流上没有红色兜底信号）', '0|true', `${r.status}|${r.report?.breached}`, { gap: true })
  r = watch({ pack: P('0.2.1', '2026-10-18T12:00:00Z'), args: [...TARGET, '--sla-hours', 'abc', '--force-published', '2026-10-18T12:00:00Z'] })
  check('watch', '--sla-hours 是垃圾 ⇒ exit ≠ 0（fail-closed）', true, r.status !== 0)
  check('watch', '  但崩在 RangeError 且没有判据文案（KNOWN_GAP：错误信息不合格）', true, /RangeError/.test(r.out), { gap: true })

  r = watch({ pack: P('0.2.1', '2026-10-18T12:00:00Z'), args: [...TARGET], env: { FAKE_CURL_FAIL: '1' } })
  check('watch', '拿不到 npm packument ⇒ exit 1（真故障非零退出，不是"今天没新版本"）', '1|true', `${r.status}|${r.stderr.includes('拿不到 npm packument')}`)

  // 非 dry-run 的 issue 路径：用 gh 桩真跑（旧 harness 只跑到 dry-run，issue 那段从未被断言）
  const runIssue = (pkg, extra, issues = []) => {
    const issuesFile = join(W, `issues-${++seq}.json`)
    writeFileSync(issuesFile, JSON.stringify(issues))
    const calls = join(W, `gh-${seq}.log`)
    writeFileSync(calls, '')
    const r2 = watch({ pack: pkg, out: false, args: extra, env: { FAKE_GH_ISSUES: issuesFile, GH_CALLS: calls } })
    return { ...r2, calls: readFileSync(calls, 'utf8') }
  }
  const breachPkg = P('0.2.1', '2026-10-18T12:00:00Z')
  r = runIssue(breachPkg, [...TARGET, '--force-published', '2026-10-18T12:00:00Z'])
  check('watch', '违约 + 没有同名 issue ⇒ 真的调 gh issue create（label=sla-breach）', 'true|true',
    `${r.calls.includes('issue create')}|${r.calls.includes('--label sla-breach')}`)
  r = runIssue(breachPkg, [...TARGET, '--force-published', '2026-10-18T12:00:00Z'], [{ number: 42, title: '[SLA 未达标] dsh 0.2.1 已发布 10.0h（门槛 6h），地板仍停在 0.2.1-rc.2' }])
  check('watch', '已有同 target 的 issue ⇒ 只评论（#42），不新建', 'true|false',
    `${r.calls.includes('issue comment 42')}|${r.calls.includes('issue create')}`)
  r = runIssue(breachPkg, [...TARGET, '--force-published', '2026-10-18T12:00:00Z'], [{ number: 7, title: '[dsh-watch] dsh 0.2.1-rc.2 比地板新' }])
  check('watch', '去重按版本词边界：target=0.2.1 不匹配已存在的 0.2.1-rc.2 issue ⇒ 新建（旧实现 contains() 会误合并）', 'true',
    String(r.calls.includes('issue create')))

  // ══ 2026-10-24 事故 #201–#217 的回归面 ════════════════════════════════════
  // A1 确定性去重（不依赖 label）：run(); run() ⇒ open 数量不增加；冷启动只建 1 条；
  //   事故同构（label 从未落地 + edit 403）下仍不许再建。
  // A2 单写者（flock 真并发）/ PAUSE 零写。 A10 对账：收敛成功、失败只出清单不报假成功。
  // 这些断言用**有状态** gh 桩（GH_STATE_STUB）+ 独立 state-dir；回放固定列表会变成恒真断言。
  const S = join(W, 'idem')
  mkdirSync(S, { recursive: true })
  let idemSeq = 0
  const sleepFor = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }
  const waitFor = (fn, timeoutMs) => { const end = Date.now() + timeoutMs; while (Date.now() < end) { if (fn()) return true; sleepFor(25) } return false }
  const callsFor = (stateFile) => stateFile.replace(/\.json$/, '.calls')
  const seedIssue = (number, { title, body = '', labels = [], assignees = [], createdAt = null } = {}) => ({
    number, title, body,
    labels: labels.map((name) => ({ name })),
    assignees: assignees.map((login) => ({ login })),
    createdAt: createdAt ?? new Date(Date.UTC(2026, 9, 23, 8, 0, number - 200)).toISOString(),
    state: 'open', comments: [],
  })
  const mkState = (name, issues = []) => {
    const p = join(S, `${name}-${++idemSeq}.json`)
    writeFileSync(p, JSON.stringify(issues, null, 2))
    writeFileSync(callsFor(p), '')
    return p
  }
  const readCalls = (stateFile) => readFileSync(callsFor(stateFile), 'utf8')
  const countCalls = (stateFile, re) => readCalls(stateFile).split('\n').filter((l) => re.test(l)).length
  const openCount = (stateFile) => JSON.parse(readFileSync(stateFile, 'utf8')).filter((i) => i.state === 'open').length
  const PACK_IDEM = packument({ latest: '0.2.1-rc.3' }, { '0.2.1-rc.3': '2026-10-23T08:00:00Z' })
  const idemArgs = (stateDir, extra = []) => [join(ROOT, 'scripts/dsh-watch.mjs'),
    '--floor', '0.2.1-rc.2', '--force-target', '0.2.1-rc.3', '--force-published', '2026-10-23T08:00:00Z',
    '--now', '2026-10-24T00:00:00Z', '--state-dir', stateDir, ...extra]
  const idemEnv = (stateFile, extra = {}) => ({
    PATH_WITH_STUBS: undefined, ...privateTmpEnv, PATH: PATH_WITH_STUBS, FAKE_PACKUMENT: PACK_IDEM,
    GH_BIN: GH_STATE_STUB, FAKE_GH_STATE: stateFile, GH_CALLS: callsFor(stateFile), ...GIT_FLOOR_ENV, ...extra,
  })
  const runIdem = (stateFile, { env = {}, extra = [], json = false, stateDir = null } = {}) => {
    const sd = stateDir ?? join(S, `sd-${++idemSeq}`)
    const o = json ? join(W, `idem-${++seq}.json`) : null
    const r = cmd(process.execPath, idemArgs(sd, [...(o ? ['--json', o] : []), ...extra]), { env: idemEnv(stateFile, env) })
    return { ...r, report: o ? jsonOf(o) : null, sid: sd }
  }

  // ① 空状态冷启动：没有任何 open issue、也没有 label ⇒ 只创建 1 条
  let st = mkState('cold')
  let ri = runIdem(st)
  check('watch', '幂等①冷启动：桩里没有任何 issue / 没有 label ⇒ 只创建 1 条', '1|1|0',
    `${countCalls(st, /^issue create/)}|${openCount(st)}|${ri.status}`)

  // ② 幂等性质（核心）：run(); run() ⇒ open issue 数量不增加 —— 第二次必须按标题命中同一条
  ri = runIdem(st)
  check('watch', '幂等②run(); run() ⇒ open issue 数量不增加（第二次按标题命中同一条、只 edit、不新建）', '1|1|0|true',
    `${countCalls(st, /^issue create/)}|${openCount(st)}|${ri.status}|${!ri.stdout.includes('⇒ 新建') && ri.stdout.includes('已静默更新')}`)

  // ③ 事故同构：create 成功但 label/assignee 从未落地（且 edit/comment 403）
  //    旧实现：去重按 label 过滤 ⇒ 查到 0 条 ⇒ 每 10 分钟再建一条（#201–#216 共 16 条）。
  st = mkState('incident')
  ri = runIdem(st, { env: { FAKE_GH_DROP_LABELS: '1', FAKE_GH_FAIL: 'edit,comment' } })
  check('watch', '幂等③事故同构：第一轮 create（label/assignee 丢失、写后复核失败）', 'true|true',
    `${ri.stdout.includes('写后复核失败')}|${ri.stdout.includes('gh issue edit')}`)
  ri = runIdem(st, { env: { FAKE_GH_DROP_LABELS: '1', FAKE_GH_FAIL: 'edit,comment' } })
  check('watch', '  第二轮仍按标题命中同一条 ⇒ 累计只 create 1 次、open 仍是 1（旧实现累计 2 条）', '1|1|1',
    `${countCalls(st, /^issue create/)}|${openCount(st)}|${ri.status}`)

  // ④ 并发：真起两个进程 ⇒ flock 保证只有一个执行，另一个 skipped by lock 且零 gh 调用
  st = mkState('concurrent')
  const sdConc = join(S, 'sd-conc')
  const outA = join(S, 'conc-A.out')
  const callsA = join(S, 'conc-A.calls')
  const callsB = join(S, 'conc-B.calls')
  writeFileSync(outA, ''); writeFileSync(callsA, ''); writeFileSync(callsB, '')
  // 主线程用 Atomics.wait 同步等待时**不会**处理 'exit' 事件 ⇒ child.exitCode 永远是 null。
  // 所以用一个极小的 wrapper 进程把退出码落到文件里，测试只等文件出现（不依赖事件循环）。
  const wrapper = join(S, 'run-and-mark.mjs')
  writeFileSync(wrapper, "import { spawnSync } from 'node:child_process'\nimport { writeFileSync } from 'node:fs'\n"
    + "const [marker, ...rest] = process.argv.slice(2)\n"
    + "const r = spawnSync(process.execPath, rest, { stdio: 'inherit' })\n"
    + 'writeFileSync(marker, String(r.status))\n')
  const markerA = join(S, 'conc-A.exit')
  const fdA = openSync(outA, 'a')
  const childA = spawn(process.execPath, [wrapper, markerA, ...idemArgs(sdConc)], {
    cwd: ROOT,
    stdio: ['ignore', fdA, fdA],
    env: { ...process.env, ...idemEnv(st, { FAKE_GH_SLEEP_MS: '300' }), GH_CALLS: callsA },
  })
  const gotLock = waitFor(() => readFileSync(outA, 'utf8').includes('已获取本机独占锁'), 15000)
  const rB = cmd(process.execPath, idemArgs(sdConc), { env: idemEnv(st, { GH_CALLS: callsB }) })
  const aDone = waitFor(() => existsSync(markerA), 30000)
  if (!aDone) childA.kill('SIGKILL')
  closeSync(fdA)
  const aExit = aDone ? Number(readFileSync(markerA, 'utf8')) : null
  const outAtext = readFileSync(outA, 'utf8')
  check('watch', '并发①两个进程同时跑 ⇒ 先拿到 flock 的执行；另一个打印 skipped by lock 且零 gh 调用', 'true|true|true|true',
    `${gotLock}|${rB.stdout.includes('skipped by lock')}|${rB.status === 0}|${readFileSync(callsB, 'utf8').trim() === ''}`)
  check('watch', '并发②两个进程合计只创建 1 条（open = 1），持锁进程正常走完（exit 0）', '1|1|true',
    `${readFileSync(callsA, 'utf8').split('\n').filter((l) => l.startsWith('issue create')).length}|${openCount(st)}|${outAtext.includes('已获取本机独占锁') && aExit === 0}`)

  // ⑤ PAUSE：已有一条需要更新的 open issue ⇒ 没有 PAUSE 必然有 edit；有 PAUSE 必须零写
  st = mkState('paused', [seedIssue(42, {
    title: '[SLA 未达标] dsh 0.2.1-rc.3 已发布 10.0h（门槛 6h），地板仍停在 0.2.1-rc.2',
    body: '@karoc（负责人）\n\n<!-- dsh-watch-state: target=0.2.1-rc.3 breached=false -->',
  })])
  const sdPause = join(S, 'sd-pause')
  mkdirSync(sdPause, { recursive: true })
  writeFileSync(join(sdPause, 'PAUSE'), '')
  ri = runIdem(st, { stateDir: sdPause })
  check('watch', 'PAUSE：~/.dsh/PAUSE 存在 ⇒ 零写操作（create/edit/comment/close 全 0）、状态不变、日志写明 paused by',
    '0|1|0|true', `${countCalls(st, /^issue (create|edit|comment|close)/)}|${openCount(st)}|${ri.status}|${ri.stdout.includes('paused by')}`)
  check('watch', '  ⇒ 且只读探测继续、明说"本应更新 #42"（没有把 PAUSE 当成故障）', 'true',
    String(ri.stdout.includes('[paused]') && ri.stdout.includes('更新 #42')))

  // ⑥ 对账（A10）：同版本 3 条 ⇒ 保留带 label/assignee 的规范单、其余评论后关闭
  const dupTitle = '[dsh-watch][SLA 6h（next 通道）] dsh 0.2.1-rc.3 比地板 0.2.1-rc.2 新'
  const dupBody = '@karoc（负责人）\n\n<!-- dsh-watch-state: target=0.2.1-rc.3 breached=false -->'
  st = mkState('dup-ok', [
    seedIssue(201, { title: dupTitle, body: dupBody }),
    seedIssue(202, { title: dupTitle, body: dupBody }),
    seedIssue(203, { title: dupTitle, body: dupBody, labels: ['dsh-upgrade'], assignees: ['karoc'] }),
  ])
  ri = runIdem(st, { env: { FAKE_GH_FAIL: 'edit' } })
  check('watch', '对账①同版本 3 条 ⇒ 保留 #203（唯一带 label/assignee 的规范单），其余评论后关闭', 'true|true|2|1',
    `${ri.stdout.includes('保留 #203')}|${/issue comment 201 --body 重复于 #203（同版本跟踪单），由 autopilot 对账关闭/.test(readCalls(st))}|${countCalls(st, /^issue close/)}|${openCount(st)}`)
  check('watch', '  ⇒ 关掉的重复单带统一评论、且 after-对账列表只剩 1 条', 'true|true',
    `${JSON.parse(readFileSync(st, 'utf8')).find((i) => i.number === 201).state === 'closed'}|${ri.stdout.includes('对账完成')}`)

  // ⑦ 对账失败（权限 403）：只出"待人工关闭"清单，**不报假成功**
  st = mkState('dup-fail', [
    seedIssue(201, { title: dupTitle, body: dupBody }),
    seedIssue(202, { title: dupTitle, body: dupBody }),
    seedIssue(203, { title: dupTitle, body: dupBody, labels: ['dsh-upgrade'], assignees: ['karoc'] }),
  ])
  ri = runIdem(st, { env: { FAKE_GH_FAIL: 'close,comment,edit' } })
  check('watch', '对账②close/comment 403 ⇒ 明确报"仍有 1 组重复" + 待人工清单（含可复制命令），不打印"对账完成"',
    'true|true|true|true', `${ri.out.includes('对账后仍有 1 组重复')}|${ri.out.includes('待人工关闭')}`
    + `|${ri.out.includes('issue close 201 --reason')}|${!ri.out.includes('对账完成')}`)
  check('watch', '  ⇒ 三条 issue 仍全部 open（没有假装关掉），且本进程以非零退出如实报错', '3|1',
    `${openCount(st)}|${ri.status}`)

  // ⑧ --dry-run 的只读对账报告（真实仓库上跑之前先在这里钉住）：17 条重复 ⇒ 保留 #217 + 16 条命令、零写入
  st = mkState('dry', Array.from({ length: 17 }, (_, k) => seedIssue(201 + k, {
    title: dupTitle, body: dupBody,
    labels: k === 16 ? ['dsh-upgrade', 'priority:high'] : [], assignees: k === 16 ? ['karoc'] : [],
  })))
  ri = runIdem(st, { extra: ['--dry-run'], json: true })
  check('watch', '对账③--dry-run：17 条重复 ⇒ 保留 #217、输出 16 条关闭命令，零写入且 issue 数不变', 'true|true|0|17',
    `${ri.stdout.includes('保留 #217')}|${ri.stdout.includes('issue close 201 --reason')}|${countCalls(st, /^issue (create|edit|comment|close)/)}|${openCount(st)}`)
  check('watch', '  ⇒ 去重判定也落在规范单上（命中 #217，而不是即将被关掉的 #201）', '217|true',
    `${ri.report?.dedupe?.matched}|${ri.report?.reconcile?.plans?.length === 1}`)

  // ⑨ A12 已适配跟踪单的收敛（2026-10-30）：地板 >= 单的 target ⇒ close(completed) + 说明评论；
  //    比地板新的单（还没适配，例如 alpha 领先的 #239）必须保持 open。负向：地板更旧 ⇒ 一条都不关。
  const ADAPT_PACK = packument({ latest: '0.2.1-rc.5' }, { '0.2.1-rc.5': '2026-10-29T14:00:00Z' })
  const runAdaptClose = (stateFile, { floor = '0.2.1-rc.5', extra = [], env = {}, json = false,
    pack = ADAPT_PACK, stateDir = null } = {}) => {
    const sd = stateDir ?? join(S, `sd-adapt-${++idemSeq}`)
    const o = json ? join(W, `adapt-${++seq}.json`) : null
    const args = [join(ROOT, 'scripts/dsh-watch.mjs'), '--floor', floor, '--registry', 'http://127.0.0.1:9',
      '--now', '2026-10-31T00:00:00Z', '--state-dir', sd, ...(o ? ['--json', o] : []), ...extra]
    const r = cmd(process.execPath, args, {
      env: {
        ...privateTmpEnv, PATH: PATH_WITH_STUBS, FAKE_PACKUMENT: pack,
        GH_BIN: GH_STATE_STUB, FAKE_GH_STATE: stateFile, GH_CALLS: callsFor(stateFile), ...GIT_FLOOR_ENV, ...env,
      },
    })
    return { ...r, report: o ? jsonOf(o) : null, sid: sd }
  }
  const adaptedSeeds = () => [
    seedIssue(217, {
      title: '[SLA 未达标] dsh 0.2.1-rc.3 已发布 79.4h（门槛 24h），地板仍停在 0.2.1-rc.2',
      body: '@karoc\n\n<!-- dsh-watch-state: target=0.2.1-rc.3 breached=true -->',
    }),
    seedIssue(235, { title: '[SLA 未达标] dsh 0.2.1-rc.4 已发布 65.6h（门槛 24h），地板仍停在 0.2.1-rc.2', body: '' }),
    seedIssue(239, {
      title: '[SLA 未达标] dsh 0.2.2-alpha.2 已发布 53.2h（门槛 24h），地板仍停在 0.2.1-rc.5',
      labels: ['sla-breach', 'priority:high'], assignees: ['karoc'],
      body: '@karoc\n\n<!-- dsh-watch-state: target=0.2.2-alpha.2 breached=true -->',
    }),
  ]
  st = mkState('adapted', adaptedSeeds())
  ri = runAdaptClose(st, { json: true })
  check('watch', 'A12①地板 rc.5 ⇒ rc.3/rc.4 的单各 close 一次（reason=completed）+ 说明评论', '1|1|0|true',
    `${countCalls(st, /^issue close 217/)}|${countCalls(st, /^issue close 235/)}|${ri.status}|${readCalls(st).includes('已适配：壳地板已抬到')}`)
  check('watch', '  ⇒ 比地板新的 alpha 单 #239 保持 open（还没适配，不许关）', '1|open',
    `${openCount(st)}|${JSON.parse(readFileSync(st, 'utf8')).find((i) => i.number === 239).state}`)
  check('watch', '  ⇒ 报告里记了 adapted 计划（plans=2、applied.closed=2）', '2|2',
    `${ri.report?.adapted?.plans?.length}|${ri.report?.adapted?.applied?.closed?.length}`)
  ri = runAdaptClose(st)
  check('watch', 'A12②再跑一次：没有新的 close（幂等，已关的不再碰）', '1|1|0',
    `${countCalls(st, /^issue close 217/)}|${countCalls(st, /^issue close 235/)}|${ri.status}`)

  st = mkState('adapted-dry', adaptedSeeds())
  ri = runAdaptClose(st, { extra: ['--dry-run'], json: true })
  check('watch', 'A12③--dry-run：列出将关闭的单 + 可复制命令，零写入', 'true|true|0',
    `${ri.stdout.includes('准备关闭')}|${ri.stdout.includes('issue close 217 --reason completed')}|${countCalls(st, /^issue (close|comment)/)}`)
  check('watch', '  ⇒ 三条 issue 仍全部 open', 3, openCount(st))

  st = mkState('adapted-newer', adaptedSeeds())
  ri = runAdaptClose(st, {
    floor: '0.2.1-rc.2',
    pack: packument({ latest: '0.2.1-rc.2' }, { '0.2.1-rc.2': '2026-10-18T00:00:00Z' }),
  })
  check('watch', 'A12④负向：地板 rc.2（比 rc.3/rc.4 旧）⇒ 一条都不关', '0|3|0',
    `${countCalls(st, /^issue close/)}|${openCount(st)}|${ri.status}`)
}

// ══ 4. adapt ═══════════════════════════════════════════════════════════════
/** 临时仓库副本：git archive HEAD（只读操作）+ node_modules 软链 + 本套件自身 + 短 test 链。 */
function makeRepoCopy(dest) {
  mkdirSync(dest, { recursive: true })
  // 拷**工作树**（不是 `git archive HEAD`）：副本要测的是"你手上这份代码"——本地改了 dsh-*.mjs 还没提交时，
  // HEAD 版会让本套件对着旧实现判分（实测踩过：adapt 的 --dry-run 演练改动因此在副本里看不见）。
  // 同时也让"副本里再造副本"（变异自证的子跑）在没有 .git 时照样成立。
  const r = spawnSync('bash', ['-c',
    'set -euo pipefail\ntar -cf - --exclude=./.git --exclude=./node_modules --exclude=./src-tauri/target --exclude=./.tmp-investigate --exclude=./dist . | tar -xf - -C "$1"',
    'bash', dest], { cwd: ROOT, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`拷贝工作树到副本失败：${(r.stderr ?? '').trim()}`)
  try { symlinkSync(join(ROOT, 'node_modules'), join(dest, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir') } catch { /* 已有就算了 */ }
  mkdirSync(join(dest, 'scripts'), { recursive: true })
  cpSync(SELF, join(dest, 'scripts/test-automation-gates.mjs'))
  // 第 7 步会按 package.json 的 test 链逐条跑 —— 必须换短链：① 否则递归跑本套件；
  // ② 顺便复现"链里有解析不出来的 npm 脚本"这一格（审计 #34 的假跳过）。
  const pkgPath = join(dest, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  pkg.scripts.test = 'node scripts/test-doc-links.mjs && npm run test:does-not-exist && cargo test --quiet'
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
  return dest
}

function groupDoctor() {
  console.log('\n── 3b. dsh-doctor canary：凭据能力探测自测必须绿（A3/A11）────────────')
  // 为什么把 doctor 的自测拉进门禁：A3 的结论是"GitHub 没有模拟写接口，唯一判据是 canary 写"，
  // 而"403 ⇒ 退出码非零"正是那条判据的**唯一出口**。它此前只有 `npm run test:doctor` 这一条
  // 靠人记得跑的入口，且不在 `npm test` 链上 —— 判据坏了没人知道。
  // Windows 上自测自己 SKIP（需要 shebang 可执行的 POSIX gh 桩）⇒ 这里如实登记为覆盖缺口。
  const r = nodeAt(ROOT, 'scripts/dsh-doctor.mjs', ['--self-test'], { env: privateTmpEnv })
  if (process.platform === 'win32') {
    skip('doctor', 'dsh-doctor --self-test 全绿 + 403 ⇒ 非零退出', 'Windows 上该自测自身 SKIP（POSIX shebang 桩）—— 覆盖缺口，不是通过')
    return
  }
  const m = /自测结果：(\d+)\/(\d+) 通过，(\d+) 失败/.exec(r.out)
  const detail = r.out.split('\n').filter((l) => l.startsWith('  FAIL')).slice(0, 3).join(' | ') || r.out.split('\n').slice(-2).join(' | ')
  check('doctor', '自测跑完并给出 通过/失败 计数（没有计数 = 没有判断）', 'true', String(Boolean(m)), { detail })
  const pass = m ? Number(m[1]) : 0
  const total = m ? Number(m[2]) : 0
  const failed = m ? Number(m[3]) : -1
  check('doctor', '自测 0 失败', '0', String(failed), { detail })
  check('doctor', '断言数 ≥ 40 且 通过 == 总数（套件没被删空/没被跳过）', 'true', String(total >= 40 && pass === total))
  // 断言的是"自测真的跑了 403 那一段"—— 自测对每条用例打印 `ok <用例名>`，用例名就是判据本身。
  // （不要把"矩阵输出里的错误文案"当依据：那段只在失败时才打印 detail。）
  check('doctor', '覆盖了 403 场景：既有"该项标 ✗"也有"403 之后没有任何写调用"', 'true',
    String(/该项标 ✗/.test(r.out) && /如实打印 403 错误/.test(r.out) && /403 之后没有任何写调用/.test(r.out)))
  check('doctor', '自测退出码 0（全绿）', '0', String(r.status), { detail })
}

function groupAdapt() {
  console.log('\n── 4. dsh-adapt：任一步失败立即停（含"探针没出报告"）──────────────')
  const R = ensureRuntimes()
  const floor = R.floor
  const copy = makeRepoCopy(join(TMP, 'copy'))
  const adapt = (root, args, opts = {}) => nodeAt(root, 'scripts/dsh-adapt.mjs', args, { ...opts, env: { ...privateTmpEnv, ...(opts.env ?? {}) } })

  let r = adapt(copy, ['--version', floor, '--runtime', join(TMP, 'rt/不存在')])
  check('adapt', 'runtime 目录不存在 ⇒ 停在第 1 步 + exit 1', '1|true', `${r.status}|${r.stdout.includes('✗ 1 runtime')}`)
  r = adapt(copy, ['--version', '9.9.9', '--runtime', R.good])
  check('adapt', '--version 与 runtime 里装的版本不符 ⇒ 停在第 1 步 + exit 1', '1|true', `${r.status}|${r.stdout.includes('✗ 1 runtime')}`)
  r = adapt(copy, ['--version', floor, '--runtime', R.crash])
  check('adapt', '夹具重采门禁崩（bin.js exit 3）⇒ 停在第 4 步 + exit 1', '1|true', `${r.status}|${r.stdout.includes('✗ 4 patch')}`)
  r = adapt(copy, ['--version', floor, '--runtime', R.seam])
  check('adapt', '探针判 RED（缺 seam）⇒ 停在第 6 步 + exit 1', '1|true', `${r.status}|${r.stdout.includes('✗ 6 探针')}`)
  r = adapt(copy, ['--version', floor, '--runtime', R.nat])
  check('adapt', '探针判 YELLOW 且没有 --allow-yellow ⇒ 停在第 6 步 + exit 1', '1|true', `${r.status}|${r.stdout.includes('✗ 6 探针')}`)

  // 金路径：探针 GREEN + 链里的非 node / 解析不出来的条目按现状处理（下一条断言正是它的缺口）
  r = adapt(copy, ['--version', floor, '--runtime', R.good, '--allow-yellow'])
  check('adapt', '探针 GREEN + 全链跑通 ⇒ exit 0（金路径真的能走完，不是只会红）', '0', String(r.status), { detail: (r.stdout.match(/7 全量门禁.*/) ?? [''])[0] })
  check('adapt', '  链里解析不出来的 npm 脚本被算成"跳过（非 node 命令，CI 覆盖）"（KNOWN_GAP：解析失败 ≠ 非 node）', 'true',
    r.stdout.includes('跳过 2 项非 node 命令'), { gap: true })
  r = adapt(copy, ['--version', floor, '--runtime', R.good, '--allow-yellow', '--strict-chain'])
  check('adapt', '--strict-chain 把"本机跳过"算失败 ⇒ exit 1 + 明说覆盖缺口不算通过', '1|true',
    `${r.status}|${r.stdout.includes('覆盖缺口不算通过')}`)

  // 2026-10-31：步骤 2/3 的**改写质量**（旧实现只在真实适配轮次里暴露两类坏结果）。
  // 把副本地板改旧让步骤 2/3 真的执行；README 里种两行：地板语境（应改）+ 历史叙述（不许改）。
  const rewriteCopy = makeRepoCopy(join(TMP, 'copy-rewrite'))
  const OLD_FLOOR = '0.2.0-alpha.9' // 合成版本：保证 README 里除了种的那行不会有别的出现
  for (const rel of ['scripts/server-manager.mjs', 'src-tauri/resources/manager/server-manager.mjs']) {
    const p = join(rewriteCopy, rel)
    writeFileSync(p, readFileSync(p, 'utf8').replace(/MIN_DSH_VERSION = '[^']+'/, `MIN_DSH_VERSION = '${OLD_FLOOR}'`))
  }
  const rewriteReadme = join(rewriteCopy, 'README.md')
  writeFileSync(rewriteReadme, `- 测试用：版本地板：\`${OLD_FLOOR}\`（应被改写）\n`
    + `- 测试用：2026-10-19 实测 \`--version ${OLD_FLOOR} --dry-run\` ⇒ exit 0（历史叙述，不许改）\n`
    + readFileSync(rewriteReadme, 'utf8'))
  const rw = adapt(rewriteCopy, ['--version', floor, '--runtime', R.good, '--allow-yellow'])
  check('adapt', '旧地板的副本：步骤 2/3 真的执行，且整轮仍能走完金路径', '0|true',
    `${rw.status}|${rw.stdout.includes('2 地板（两份）+ 适配记录')}`)
  const mgrText = readFileSync(join(rewriteCopy, 'scripts/server-manager.mjs'), 'utf8')
  const block = mgrText.slice(mgrText.lastIndexOf('/*', mgrText.indexOf('const MIN_DSH_VERSION =')),
    mgrText.indexOf('const MIN_DSH_VERSION ='))
  const bodyLines = block.split('\n').slice(1).filter((l) => l.trim()).slice(0, -1) // 去掉开 `/*` 与收 `*/`
  const misindented = bodyLines.filter((l) => !l.startsWith(' * '))
  check('adapt', '适配记录每行缩进与注释块一致（旧实现首行会写成两空格 `  * `）', '0|true',
    `${misindented.length}|${block.includes(`抬到 ${floor}`)}`)
  const readmeAfter = readFileSync(rewriteReadme, 'utf8')
  check('adapt', 'README 只改地板语境；历史叙述原样保留（旧实现会把 `--version <旧地板>` 一起改掉 ⇒ 伪史）', 'true|true',
    `${readmeAfter.includes(`版本地板：\`${floor}\``)}|${readmeAfter.includes(`--version ${OLD_FLOOR} --dry-run`)}`)
  check('adapt', '  且输出点名被跳过的历史行（人工确认），不是"替换 N 处"了事', 'true',
    String(/跳过 1 处非地板语境（行 2/.test(rw.stdout)))

  // 审计定性 P1：探针进程崩/不写报告时，整轮**必须**停（旧实现 exit 0 = 全链路假绿）
  const crashCopy = makeRepoCopy(join(TMP, 'copy-probe-crash'))
  writeFileSync(join(crashCopy, 'scripts/dsh-compat-probe.mjs'), 'process.exit(7)\n')
  r = adapt(crashCopy, ['--version', floor, '--runtime', R.good, '--allow-yellow'])
  check('adapt', '探针崩/不产出报告 ⇒ 停在第 6 步 + exit 1（不得读成 (no report) 再放行）', '1|true',
    `${r.status}|${r.stdout.includes('探针没有产出报告')}`)

  // canary：三标记分居两个日志文件，只认"检查开始之后新写入的行"
  if (FAST) {
    skip('adapt', '--canary 三条（缺日志 / 只有旧标记 / 启动后新标记）', '--fast：跳过等待型用例')
  } else {
    const logs = join(TMP, 'canary')
    mkdirSync(logs, { recursive: true })
    const sess = join(logs, 'session.log')
    const mgr = join(logs, 'manager.log')
    r = adapt(copy, ['--version', floor, '--runtime', R.good, '--allow-yellow', '--canary',
      '--dev-log', join(logs, '没有这个.log'), '--manager-log', join(logs, '也没有.log'), '--canary-timeout', '1'])
    check('adapt', '--canary 日志文件不存在 ⇒ 停在第 8 步 + exit 1，且指名两个日志的角色', '1|true',
      `${r.status}|${r.stdout.includes('找不到日志文件') && r.stdout.includes('session 日志') && r.stdout.includes('manager 日志')}`)

    const SESSION_MARKERS = 'client/log chrome ready\nclient-ready (http)\n'
    const MANAGER_MARKERS = 'preinstalled bundles:\n'
    writeFileSync(sess, SESSION_MARKERS)
    writeFileSync(mgr, MANAGER_MARKERS)
    r = adapt(copy, ['--version', floor, '--runtime', R.good, '--allow-yellow', '--canary',
      '--dev-log', sess, '--manager-log', mgr, '--canary-timeout', '1'])
    check('adapt', '--canary 日志里早有旧标记、启动后没有新行 ⇒ exit 1（只认新增行）', '1|true',
      `${r.status}|${r.stdout.includes('没看到这些标记')}`)

    writeFileSync(sess, '')
    writeFileSync(mgr, '')
    const writer = join(logs, 'writer.mjs')
    writeFileSync(writer, `import { appendFileSync } from 'node:fs'\n`
      + `setTimeout(() => {\n`
      + `  appendFileSync(${JSON.stringify(sess)}, ${JSON.stringify(SESSION_MARKERS)})\n`
      + `  appendFileSync(${JSON.stringify(mgr)}, ${JSON.stringify(MANAGER_MARKERS)})\n`
      + `}, 1200)\n`)
    const child = spawn(process.execPath, [writer], { stdio: 'ignore', detached: true })
    child.unref()
    r = adapt(copy, ['--version', floor, '--runtime', R.good, '--allow-yellow', '--canary',
      '--dev-log', sess, '--manager-log', mgr, '--canary-timeout', '12'])
    check('adapt', '--canary 启动后两个日志都写入新标记 ⇒ 第 8 步通过 + exit 0', '0|true',
      `${r.status}|${r.stdout.includes('三标记齐全')}`)
  }

  // --dry-run 不落盘：把副本的地板改旧，dry-run 走一遍（会在第 6 步被探针挡下，见 README 的已知限制）
  const dryCopy = makeRepoCopy(join(TMP, 'copy-dry'))
  for (const rel of ['scripts/server-manager.mjs', 'src-tauri/resources/manager/server-manager.mjs']) {
    const p = join(dryCopy, rel)
    writeFileSync(p, readFileSync(p, 'utf8').replace(/MIN_DSH_VERSION = '[^']+'/, "MIN_DSH_VERSION = '0.2.1-alpha.3'"))
  }
  const before = {
    readme: readFileSync(join(dryCopy, 'README.md'), 'utf8'),
    src: readFileSync(join(dryCopy, 'scripts/server-manager.mjs'), 'utf8'),
    fixture: readFileSync(join(dryCopy, 'scripts/fixtures/dsh-web-app-patch-ids.json'), 'utf8'),
  }
  r = adapt(dryCopy, ['--version', floor, '--runtime', R.good, '--dry-run', '--allow-yellow'])
  const after = {
    readme: readFileSync(join(dryCopy, 'README.md'), 'utf8'),
    src: readFileSync(join(dryCopy, 'scripts/server-manager.mjs'), 'utf8'),
    fixture: readFileSync(join(dryCopy, 'scripts/fixtures/dsh-web-app-patch-ids.json'), 'utf8'),
  }
  check('adapt', '--dry-run 一个字节都不写（README / 地板 / 夹具三处逐字比对）', 'true|true|true',
    `${before.readme === after.readme}|${before.src === after.src}|${before.fixture === after.fixture}`)
  check('adapt', '  且目标版本 ≠ 现状时 dry-run 走"演练假设"（--assume-floor/--assume-fixture）⇒ exit 0'
    + '（旧实现必然停在第 6 步 ⇒ 假演练）', '0', String(r.status), { detail: (r.stdout.match(/✗ \d \S+/) ?? [''])[0] })
  check('adapt', '  但必须把"按假设值判定、不代表真实一致"印出来（不许静默冒充真实校验）', 'true',
    String(r.stdout.includes('演练模式') && r.stdout.includes('不代表')))
}

// ══ 5. drift（逐字抽取工作流的一段，在临时目录里跑）═══════════════════════
/** 从 preinstalled-sync.yml 里抽出 `id: drift` 那一步的 run 脚本（按 YAML 缩进切块）。结构变了就判失败，不静默跳过。 */
function extractDriftStep() {
  if (!existsSync(DRIFT_WORKFLOW)) return null
  const lines = readFileSync(DRIFT_WORKFLOW, 'utf8').split('\n')
  const at = lines.findIndex((l) => /^\s*id:\s*drift\s*$/.test(l))
  if (at < 0) return null
  let i = at
  while (i < lines.length && !/^\s*run:\s*\|/.test(lines[i])) i += 1
  if (i >= lines.length) return null
  const indent = lines[i].match(/^\s*/)[0].length
  const body = []
  for (let j = i + 1; j < lines.length; j += 1) {
    const l = lines[j]
    if (l.trim() === '') { body.push(''); continue }
    if (l.match(/^\s*/)[0].length <= indent) break
    body.push(l.slice(indent + 2))
  }
  return body.length ? body.join('\n') : null
}

function groupDrift() {
  console.log('\n── 5. preinstalled-sync 漂移检测：坏输入不得变成"无漂移" ──────────')
  const driftSrc = extractDriftStep()
  if (!driftSrc) {
    nFail += 1
    failures.push('[drift] 抽不到漂移检测段：.github/workflows/preinstalled-sync.yml 结构变了（请在套件里更新抽取逻辑，不要静默跳过）')
    console.log('  FAIL [drift] 抽不到漂移检测段 —— 工作流结构变了；请在套件里更新抽取逻辑（不要静默跳过）')
    return
  }
  check('drift', '前置：能从工作流里逐字抽出"检测漂移"段（id: drift + run: |）', true,
    driftSrc.includes('drifted=') && driftSrc.includes('dist-tags.latest'))
  if (cmd('bash', ['-c', 'printf "1.0.0\\n1.0.1\\n" | sort -V > /dev/null']).status !== 0) {
    skip('drift', '漂移检测段全部用例', '本机缺 bash 或 GNU sort -V（CI 的 ubuntu runner 上会真跑）')
    return
  }

  const scriptPath = join(TMP, 'drift-step.sh')
  writeFileSync(scriptPath, driftSrc)
  const driftRoot = join(TMP, 'drift')
  const outFile = join(TMP, 'drift.out')
  const sumFile = join(TMP, 'drift.summary')
  const mapFile = join(TMP, 'npm-map.json')
  const PKGS = [
    { dir: 'dsh-kanban', name: '@deepseek-ai/dsh-kanban', version: '0.2.10' },
    { dir: 'dsh-model-reasoning', name: 'dsh-model-reasoning', version: '0.2.6' },
    { dir: 'dsh-smoothly-opencode-session', name: '@karoc/dsh-smoothly-opencode-session', version: '0.2.1' },
    { dir: 'dsh-turn-navigator', name: 'dsh-turn-navigator', version: '0.4.8' },
  ]
  const mkTree = (entries = PKGS, { root = true } = {}) => {
    rmSync(join(driftRoot, 'src-tauri'), { recursive: true, force: true })
    if (!root) return
    for (const e of entries) {
      const dir = join(driftRoot, 'src-tauri/resources/preinstalled', e.dir)
      mkdirSync(dir, { recursive: true })
      if (e.noPkg) continue
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: e.name, version: e.version }))
    }
  }
  const runDrift = (map) => {
    writeFileSync(mapFile, JSON.stringify(map))
    writeFileSync(outFile, '')
    writeFileSync(sumFile, '')
    const r = cmd('bash', [scriptPath], {
      cwd: driftRoot,
      env: { PATH: PATH_WITH_STUBS, FAKE_NPM_MAP: mapFile, GITHUB_OUTPUT: outFile, GITHUB_STEP_SUMMARY: sumFile },
    })
    const out = readFileSync(outFile, 'utf8')
    return { ...r, outputs: out, drifted: (/^drifted=(.*)$/m.exec(out) ?? [])[1] ?? null, summary: readFileSync(sumFile, 'utf8') }
  }
  const equalMap = Object.fromEntries(PKGS.map((p) => [p.name, p.version]))

  mkTree()
  let r = runDrift(equalMap)
  check('drift', '四个包本地 == npm latest ⇒ exit 0、drifted 为空（不制造假漂移）', '0|', `${r.status}|${r.drifted ?? '(无 drifted 行)'}`)
  check('drift', '  summary 写"漂移：无"', true, r.summary.includes('漂移（会同步）：**无**'))

  r = runDrift({ ...equalMap, 'dsh-turn-navigator': '0.5.0' })
  check('drift', '本地 < npm latest ⇒ drifted 指名该包（name@latest）', '0|dsh-turn-navigator@0.5.0', `${r.status}|${r.drifted}`)
  r = runDrift({ ...equalMap, 'dsh-turn-navigator': '0.0.1' })
  check('drift', '本地 > npm latest ⇒ **不**同步（旧实现会降级同步）：drifted 空 + summary 记"本地领先"', '0|true',
    `${r.status}|${(r.drifted === '' && r.summary.includes('本地领先（不动）：**dsh-turn-navigator@0.4.8**'))}`)

  const KANBAN = '@deepseek-ai/dsh-kanban'
  r = runDrift({ ...equalMap, [KANBAN]: '@fail' })
  check('drift', 'npm 查询失败 ⇒ exit 1（旧实现折成 `?` ⇒ 制造假漂移且中断整批）', '1', String(r.status))
  check('drift', '  且明说查询失败、不写 drifted 到 GITHUB_OUTPUT（绝不进开 PR 路径）', 'true|true',
    `${r.out.includes('::error::')}|${r.drifted === null}`)
  r = runDrift({ ...equalMap, [KANBAN]: '@empty' })
  check('drift', 'npm 静默返回空 ⇒ exit 1（空 ≠ 无漂移）', '1', String(r.status))
  r = runDrift({ ...equalMap, [KANBAN]: 'npm WARN deprecated 这是垃圾文本' })
  check('drift', 'npm 返回值不是版本号 ⇒ exit 1（垃圾文本不得当版本比较）', '1|true',
    `${r.status}|${r.out.includes('不是版本号')}`)
  r = runDrift({ ...equalMap, [KANBAN]: '@fail', 'dsh-turn-navigator': '0.5.0' })
  check('drift', '有失败 + 有真漂移 ⇒ 仍 exit 1 且不输出 drifted（一次坏查询不允许"部分开 PR"）', '1|true',
    `${r.status}|${r.drifted === null}`)

  mkTree(PKGS, { root: false })
  r = runDrift(equalMap)
  check('drift', '预装目录根本不存在 ⇒ exit 1（旧实现静默"漂移：无" ⇒ 永远不开 PR）', '1|true',
    `${r.status}|${r.out.includes('没有任何预装目录')}`)
  mkTree([])
  r = runDrift(equalMap)
  check('drift', '预装目录存在但没有子目录 ⇒ exit 1', '1', String(r.status))
  mkTree(PKGS.map((p) => (p.dir === 'dsh-kanban' ? { dir: p.dir, noPkg: true } : p)))
  r = runDrift(equalMap)
  check('drift', '某个包目录缺 package.json ⇒ exit 1（旧实现静默 continue）', '1|true',
    `${r.status}|${r.out.includes('缺少 package.json')}`)

  mkTree()
  r = runDrift({ ...equalMap, [KANBAN]: '9.9.9', 'dsh-turn-navigator': '0.5.0' })
  check('drift', '多个包漂移 ⇒ drifted 恰好列出这两个（不吞、不多）', '@deepseek-ai/dsh-kanban@9.9.9 dsh-turn-navigator@0.5.0', String(r.drifted))
}

// ══ 6. flow（tag-dispatch 全链：scan → policy → dispatch，gh 桩）════════════
// 2026-12-02（PR1）：tag-dispatch 的三段判据（有界扫描 / head_branch policy / dispatch 行）
// 各自有单测（test-tag-dispatch-scan.mjs / -policy.mjs / -workflow.mjs），但「整条 run 块能不能
// 从 JSONL 一路走到正确的 gh workflow run」没有任何测试 —— 单测全绿仍可能因为 bash 变量/默认值/
// 失败隔离写错而整轮静默失效。这里把工作流的 `run: |` **逐字抽出**，在临时目录里用 gh 桩跑
// 真实 bash：扫描 →（内联 Node）→ policy →（内联 Node）→ dispatch。stub 只实现 API 形状，
// 不执行 jq（scan/policy 全在 Node），因此 CI 与本机都不需要 jq。
/** 从 tag-dispatch.yml 抽出唯一的 `run: |` 块；结构变了就返回 null（调用方判红，不静默跳过）。 */
function extractTagDispatchStep() {
  if (!existsSync(TAG_WORKFLOW)) return null
  const lines = readFileSync(TAG_WORKFLOW, 'utf8').split('\n')
  if (lines.some((line) => /^\s*run:\s*>/.test(line))) return null
  const starts = []
  lines.forEach((line, i) => { if (/^\s*run:\s*\|\s*$/.test(line)) starts.push(i) })
  if (starts.length !== 1) return null
  const indent = lines[starts[0]].match(/^\s*/)[0].length
  const body = []
  for (let i = starts[0] + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === '') { body.push(''); continue }
    if (line.match(/^\s*/)[0].length <= indent) break
    body.push(line.slice(indent + 2))
  }
  return body.length ? body.join('\n') : null
}

// 桩只认 tag-dispatch 用到的四种调用：releases 列表（--jq '.[]' → JSONL）、git/ref/tags、
// build.yml runs、workflow run。所有失败注入都来自场景目录里的文本文件，不联网。
const GH_FLOW_STUB = String.raw`#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync } = require("node:fs")
const args = process.argv.slice(2)
if (process.env.GH_CALLS) appendFileSync(process.env.GH_CALLS, args.join(" ") + "\n")
const dir = process.env.FLOW_STUB_DIR || ""
const linesOf = (name) => {
  const p = dir + "/" + name
  return existsSync(p) ? readFileSync(p, "utf8").split("\n").map((s) => s.trim()).filter(Boolean) : []
}
const jsonOf = (name, fallback) => {
  const p = dir + "/" + name
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : fallback
}
const fail = (msg) => { process.stderr.write(msg + "\n"); process.exit(1) }
if (args[0] === "workflow" && args[1] === "run") {
  const i = args.indexOf("--ref")
  const ref = i >= 0 ? args[i + 1] : ""
  if (linesOf("fail-dispatch").includes(ref)) fail("HTTP 404: workflow build.yml not found on " + ref)
  process.exit(0)
}
if (args[0] === "api") {
  const path = args[1] || ""
  const jqAt = args.indexOf("--jq")
  const jq = jqAt >= 0 ? args[jqAt + 1] : null
  const q = path.indexOf("?")
  const bare = q >= 0 ? path.slice(0, q) : path
  if (bare.endsWith("/releases")) {
    const releases = jsonOf("releases.json", [])
    if (jq === ".[]") process.stdout.write(releases.map((r) => JSON.stringify(r)).join("\n") + (releases.length ? "\n" : ""))
    else process.stdout.write(JSON.stringify(releases))
    process.exit(0)
  }
  const refMatch = /\/git\/ref\/tags\/(.+)$/.exec(bare)
  if (refMatch) {
    const tag = decodeURIComponent(refMatch[1])
    if (linesOf("missing-refs").includes(tag)) fail("Not Found")
    process.stdout.write(JSON.stringify({ ref: "refs/tags/" + tag }))
    process.exit(0)
  }
  if (bare.endsWith("/actions/workflows/build.yml/runs")) {
    const branch = new URLSearchParams(q >= 0 ? path.slice(q + 1) : "").get("branch") || ""
    if (linesOf("fail-runs").includes(branch)) fail("HTTP 500: fake api failure")
    const all = jsonOf("runs.json", {})
    process.stdout.write(JSON.stringify(all[branch] || { total_count: 0, workflow_runs: [] }))
    process.exit(0)
  }
  fail("fake gh api: unexpected path " + path)
}
fail("fake gh: unexpected argv " + args.join(" "))
`

function groupFlow() {
  console.log('\n── 6. tag-dispatch 全链：有界扫描 → head_branch policy → dispatch（gh 桩）──')
  if (process.platform === 'win32') {
    skip('flow', 'tag-dispatch 全链用例', '需要 bash + gh 桩（CI 的 ubuntu runner / POSIX 上会真跑）')
    return
  }
  const step = extractTagDispatchStep()
  if (!step) {
    nFail += 1
    failures.push('[flow] 抽不到 tag-dispatch 的 run: | 块：.github/workflows/tag-dispatch.yml 结构变了（请更新抽取逻辑，不要静默跳过）')
    console.log('  FAIL [flow] 抽不到 run: | 块 —— 工作流结构变了；请更新套件抽取逻辑（不要静默跳过）')
    return
  }
  check('flow', '前置：唯一 run: | 块里 SCAN/POLICY 内联 Node 标记齐全', 'true|true|true|true',
    `${step.includes('SCAN_NODE_BEGIN')}|${step.includes('SCAN_NODE_END')}|${step.includes('POLICY_NODE_BEGIN')}|${step.includes('POLICY_NODE_END')}`)
  check('flow', '前置：run 块内没有 ${{ … }} 插值（三个 input 只经 env）', 'false', String(step.includes('${{')))

  // 专用 gh 桩目录：PATH 最前面，确保工作流里的裸 `gh` 命中桩（其它组的 npm/gh 桩继续保留在 PATH 后面）。
  const FBIN = join(TMP, 'tagdispatch-bin')
  mkdirSync(FBIN, { recursive: true })
  const stubPath = join(FBIN, 'gh')
  writeFileSync(stubPath, GH_FLOW_STUB)
  chmodSync(stubPath, 0o755)
  const FLOW_PATH = `${FBIN}${process.platform === 'win32' ? ';' : ':'}${PATH_WITH_STUBS}`

  const NOW = 1765000000
  const iso = (seconds) => new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const asset = (name) => ({ name, size: 1024 })
  const incomplete = (tag) => ({ tag_name: tag, draft: false, assets: [asset(`${tag}_amd64.deb`)] })
  const payload = (runs) => ({ total_count: runs.length, workflow_runs: runs })
  const runOf = (tag, seconds, conclusion, status = 'completed') => ({
    status,
    conclusion,
    head_branch: tag,
    created_at: iso(seconds),
    updated_at: iso(seconds),
  })
  const dispatchLine = (tag) => `workflow run build.yml --ref ${tag} --repo karoc/dsh-desktop`

  // 每个场景一个私有目录；env 显式把三个 input 变量设空 = schedule 触发的真实形态（inputs 上下文为空）。
  const flowRun = (name, { releases = [], runs = {}, missingRefs = [], failRuns = [], failDispatch = [], env = {}, script = step } = {}) => {
    const dir = join(TMP, 'tagdispatch', name)
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(join(dir, 'runner'), { recursive: true })
    writeFileSync(join(dir, 'releases.json'), JSON.stringify(releases))
    writeFileSync(join(dir, 'runs.json'), JSON.stringify(runs))
    writeFileSync(join(dir, 'missing-refs'), missingRefs.join('\n'))
    writeFileSync(join(dir, 'fail-runs'), failRuns.join('\n'))
    writeFileSync(join(dir, 'fail-dispatch'), failDispatch.join('\n'))
    const calls = join(dir, 'gh-calls.log')
    writeFileSync(calls, '')
    const summary = join(dir, 'summary.md')
    const scriptPath = join(dir, 'step.sh')
    writeFileSync(scriptPath, script)
    const r = cmd('bash', [scriptPath], {
      cwd: dir,
      env: {
        PATH: FLOW_PATH,
        FLOW_STUB_DIR: dir,
        GH_CALLS: calls,
        GH_TOKEN: 'stub-token',
        REPO: 'karoc/dsh-desktop',
        RUNNER_TEMP: join(dir, 'runner'),
        GITHUB_STEP_SUMMARY: summary,
        NOW_SECONDS: String(NOW),
        RETRY_COOLDOWN_SECONDS: '',
        ONLY_TAG: '',
        DRY_RUN: '',
        MIN_TAG: '',
        ...env,
      },
    })
    const callLines = readFileSync(calls, 'utf8').split('\n').filter(Boolean)
    return {
      ...r,
      calls: callLines,
      dispatches: callLines.filter((line) => line.startsWith('workflow run ')),
      summary: existsSync(summary) ? readFileSync(summary, 'utf8') : '',
      scanFile: existsSync(join(dir, 'runner', 'tag-dispatch-scan.tsv')) ? readFileSync(join(dir, 'runner', 'tag-dispatch-scan.tsv'), 'utf8') : '',
    }
  }

  // ── 正向：scan → policy → dispatch 全链 ─────────────────────────────────
  const a = flowRun('a-dispatch', {
    releases: [incomplete('v0.9.9')],
    runs: { 'v0.9.9': payload([runOf('v0.9.9', NOW - 7200, 'failure')]) },
  })
  check('flow', '失败已过冷却（2h > 1800s）⇒ 真实派发一次，argv 完整', '0|1|true',
    `${a.status}|${a.dispatches.length}|${a.dispatches[0] === dispatchLine('v0.9.9')}`)
  check('flow', '  且扫描结果只含待处理项（TSV：tag + 缺失族）', 'v0.9.9\texe,appimage', a.scanFile.trim())
  check('flow', '  且 summary 记真实派发 1 / dry_run=false', 'true',
    String(a.summary.includes('本轮真实派发：**1**') && a.summary.includes('dry_run：**false**')))
  check('flow', '  有界扫描：只调一次 releases?per_page=100，全链无 --paginate', '1|1|false',
    `${a.calls.filter((l) => l.startsWith('api repos/karoc/dsh-desktop/releases')).length}|${a.calls.filter((l) => l.startsWith('api repos/karoc/dsh-desktop/releases?per_page=100')).length}|${a.calls.some((l) => l.includes('--paginate'))}`)

  const b = flowRun('b-cooldown', {
    releases: [incomplete('v0.9.9')],
    runs: { 'v0.9.9': payload([runOf('v0.9.9', NOW - 120, 'failure')]) },
  })
  check('flow', '刚失败（2min < 1800s）⇒ 冷却跳过、零派发', '0|0|true',
    `${b.status}|${b.dispatches.length}|${b.out.includes('skip: cooldown')}`)

  const c = flowRun('c-inflight-success', {
    releases: [incomplete('v0.9.9'), incomplete('v0.9.8')],
    runs: {
      'v0.9.9': payload([runOf('v0.9.9', NOW - 60, null, 'in_progress')]),
      'v0.9.8': payload([runOf('v0.9.8', NOW - 60, 'success')]),
    },
  })
  check('flow', 'in-flight / success ⇒ 都跳过、零派发', '0|0|true|true',
    `${c.status}|${c.dispatches.length}|${c.out.includes('skip: in-flight')}|${c.out.includes('skip: success')}`)

  const d = flowRun('d-partial-fail', {
    releases: [incomplete('v0.9.9'), incomplete('v0.9.8')],
    failDispatch: ['v0.9.9'],
  })
  check('flow', '一条 dispatch 失败（404）⇒ 后续 tag 继续、exit 1、summary 记 1 失败', '1|2|1|1|true',
    `${d.status}|${d.dispatches.length}|${d.summary.includes('读取/派发失败：**1**') ? 1 : 0}|${d.summary.includes('本轮真实派发：**1**') ? 1 : 0}|${d.dispatches.some((l) => l === dispatchLine('v0.9.8'))}`)

  const schedule = flowRun('e-schedule', {
    releases: [incomplete('v0.9.9'), incomplete('v0.9.8')],
    runs: {
      'v0.9.9': payload([runOf('v0.9.9', NOW - 120, 'failure')]),
      'v0.9.8': payload([runOf('v0.9.8', NOW - 7200, 'failure')]),
    },
  })
  check('flow', 'schedule 形态（三个 env 全空）⇒ 默认冷却 1800 生效：2min 跳过、2h 派发', '0|1|true',
    `${schedule.status}|${schedule.dispatches.length}|${schedule.dispatches[0] === dispatchLine('v0.9.8')}`)

  const dry = flowRun('f-dryrun', { releases: [incomplete('v0.9.9')], env: { DRY_RUN: 'true' } })
  check('flow', 'dry_run=true ⇒ 只打印计划、零派发', '0|0|true|true',
    `${dry.status}|${dry.dispatches.length}|${dry.out.includes('would dispatch build.yml for v0.9.9')}|${dry.summary.includes('计划（dry_run）：**1**')}`)

  const miss = flowRun('g-only-miss', { releases: [incomplete('v0.9.9')], env: { ONLY_TAG: 'v7.7.7' } })
  check('flow', 'only_tag 0 命中 ⇒ ::error:: + exit 1（不静默绿）', '1|0|true',
    `${miss.status}|${miss.dispatches.length}|${miss.out.includes('::error::') && miss.out.includes('0 命中')}`)

  const hit = flowRun('h-only-hit', { releases: [incomplete('v0.1.0'), incomplete('v0.9.9')], env: { ONLY_TAG: 'v0.1.0' } })
  check('flow', 'only_tag 命中低于 MIN_TAG 的 tag ⇒ 绕过过滤、只派发它', '0|1|true',
    `${hit.status}|${hit.dispatches.length}|${hit.dispatches[0] === dispatchLine('v0.1.0') && !hit.dispatches.some((l) => l.includes('v0.9.9'))}`)

  // 2026-12-01（Lead 决定）：only_tag 放宽为 `^[0-9A-Za-z][0-9A-Za-z.+-]*$`，供 PR3 E2E 用非 v tag；
  // 默认心跳仍按 v*/MIN_TAG 过滤，所以非 v tag 只有显式 only_tag 才可见。
  const e2e = flowRun('h2-only-non-v', { releases: [incomplete('e2e-20261201'), incomplete('v0.9.9')], env: { ONLY_TAG: 'e2e-20261201' } })
  check('flow', 'only_tag 非 v tag（PR3 E2E）⇒ bash 校验放行、只派发它', '0|1|true',
    `${e2e.status}|${e2e.dispatches.length}|${e2e.dispatches[0] === dispatchLine('e2e-20261201') && !e2e.dispatches.some((l) => l.includes('v0.9.9'))}`)
  check('flow', '  且默认心跳看不到该非 v tag（同一 fixture 不带 only_tag ⇒ 零派发）', '0',
    String(flowRun('h2-default-non-v', { releases: [incomplete('e2e-20261201')] }).dispatches.length))
  const invalidOnly = [
    ['-bad', '首字符非字母数字（-）'],
    ['e2e/bad', '含非法字符（/）'],
  ]
  invalidOnly.forEach(([bad, why], i) => {
    const r = flowRun(`h3-only-invalid-${i}`, { releases: [incomplete('v0.9.9')], env: { ONLY_TAG: bad } })
    check('flow', `only_tag 非法（${why}）⇒ ::error:: + exit 1、零派发`, '1|0|true',
      `${r.status}|${r.dispatches.length}|${r.out.includes('::error::')}`)
  })

  const refMissing = flowRun('i-ref-missing', { releases: [incomplete('v0.9.9')], missingRefs: ['v0.9.9'] })
  check('flow', 'tag ref 不存在 ⇒ warning + skip、不进 failed、exit 0', '0|0|true|true',
    `${refMissing.status}|${refMissing.dispatches.length}|${refMissing.out.includes('tag ref 不存在')}|${refMissing.summary.includes('tag-ref 缺失）：**1**')}`)

  const runsFail = flowRun('j-runs-fail', { releases: [incomplete('v0.9.9'), incomplete('v0.9.8')], failRuns: ['v0.9.9'] })
  check('flow', '读 runs 的 gh api 失败 ⇒ 单条隔离（failed++）且后续 tag 继续、exit 1', '1|1|true|true',
    `${runsFail.status}|${runsFail.dispatches.length}|${runsFail.dispatches.some((l) => l === dispatchLine('v0.9.8'))}|${runsFail.summary.includes('读取/派发失败：**1**')}`)

  const unknownHead = flowRun('k-unknown-head', {
    releases: [incomplete('v0.9.9')],
    runs: { 'v0.9.9': payload([{ status: 'completed', conclusion: 'failure', head_branch: null, created_at: iso(NOW - 7200), updated_at: iso(NOW - 7200) }]) },
  })
  check('flow', 'head_branch=null ⇒ policy fail-closed 跳过（不盲派）', '0|0|true',
    `${unknownHead.status}|${unknownHead.dispatches.length}|${unknownHead.out.includes('skip: unknown-head-branch')}`)

  // ── 负向对照：把 run 块改坏 ⇒ 同一组断言必须变红（证明这套 flow 判据会失败）──
  const dispatchPass = (r) => r.status === 0 && r.dispatches.length === 1 && r.dispatches[0] === dispatchLine('v0.9.9')
  const negScenario = (script) => flowRun('z-negative', {
    releases: [incomplete('v0.9.9')],
    runs: { 'v0.9.9': payload([runOf('v0.9.9', NOW - 7200, 'failure')]) },
    script,
  })
  check('flow', '负向对照基线：原始 run 块通过上面的派发断言', 'true', String(dispatchPass(negScenario(step))))
  const negations = [
    ['去掉 --repo', (source) => source.replace(' --repo "$REPO"', '')],
    ['去掉 --ref', (source) => source.replace(' --ref "$tag"', '')],
    ['让 dispatch 恒失败（if false）', (source) => source.replace('if gh workflow run build.yml --ref "$tag" --repo "$REPO"; then', 'if false; then')],
  ]
  for (const [label, mutate] of negations) {
    const mutated = mutate(step)
    if (mutated === step) {
      nFail += 1
      failures.push(`[flow] 负向对照未生效（run 块与文本脱钩）：${label}`)
      console.log(`  FAIL [flow] 负向对照未生效（run 块与文本脱钩）：${label}`)
      continue
    }
    check('flow', `负向对照：${label} ⇒ 派发断言变红`, 'false', String(dispatchPass(negScenario(mutated))))
  }

  // ── runner：fetch 传输失败的有界重试（2026-12-02 P1-B；2026-12-05 R5 改确定性）──────
  // `scripts/automation-runner.sh` 是 timer 的实际入口：旧实现在 fetch 失败时只告警一次就放弃，
  // 代理/SSH 抖动 = 这一轮及之后若干轮都跑旧代码。现在默认 3 次、2/5/10s。
  //
  // 2026-12-05（卡 a8eb1fee）：旧断言用 `elapsed >= 6500` 量一次**真实等待**的墙钟，本地跑出
  // elapsed=5418ms 的假红。20 轮注入式复现证明 sleep 每次都是 2s+5s（monotonic 7021–7035ms），
  // 只有 `Date.now()` 差值在 5604–8830ms 之间跳变 —— 是本机（WSL2，NTP active）时钟被 step，
  // 不是 sleep 被 `|| true` 吞掉，也不是环境变量泄漏。所以现在用临时 PATH 里的 `sleep` stub
  // 记录 runner 请求的秒数（不真实等待），断言**恰好 2,5**；墙钟断言删除。
  {
    const RBIN = join(TMP, 'runner-bin')
    mkdirSync(RBIN, { recursive: true })
    const gitStub = join(RBIN, 'git')
    writeFileSync(gitStub, [
      '#!/bin/bash',
      '# 只接管 fetch 的成败；reset/log 永远成功（模拟「沿用旧 checkout」）。',
      'echo "$*" >> "$RUNNER_GIT_LOG"',
      'if [[ "$*" == *" fetch "* ]]; then',
      '  n=$(( $(cat "$RUNNER_GIT_STATE/fetch-count" 2>/dev/null || echo 0) + 1 ))',
      '  echo "$n" > "$RUNNER_GIT_STATE/fetch-count"',
      '  if [ "$n" -le "${RUNNER_FETCH_FAIL:-0}" ]; then',
      '    echo "fatal: unable to access https://github.com/…: proxy connect failed" >&2',
      '    exit 128',
      '  fi',
      'fi',
      'exit 0',
      '',
    ].join('\n'), 'utf8')
    chmodSync(gitStub, 0o755)
    // sleep stub：只记录参数并立即返回。runner 的 `sleep "$delay" 2>/dev/null || true` 会解析到它，
    // 于是「退避秒数」变成可断言的数据（而不是不可靠的墙钟）。
    const sleepStub = join(RBIN, 'sleep')
    writeFileSync(sleepStub, [
      '#!/bin/bash',
      'printf "%s\n" "$*" >> "$RUNNER_SLEEP_LOG"',
      'exit 0',
      '',
    ].join('\n'), 'utf8')
    chmodSync(sleepStub, 0o755)
    const runnerRun = (name, { failFetch = 0, env = {} } = {}) => {
      const dir = join(TMP, 'runner', name)
      rmSync(dir, { recursive: true, force: true })
      mkdirSync(join(dir, 'automation', '.git'), { recursive: true })
      const calls = join(dir, 'git.log')
      writeFileSync(calls, '')
      const sleepLog = join(dir, 'sleep.log')
      writeFileSync(sleepLog, '')
      const r = cmd('bash', [join(ROOT, 'scripts', 'automation-runner.sh'), 'sh', '-c', 'echo inner-ok'], {
        cwd: dir,
        env: {
          PATH: `${RBIN}:${process.env.PATH ?? ''}`,
          DSH_AUTOMATION_DIR: join(dir, 'automation'),
          DSH_RUN_WITH_PROXY: '/nonexistent-run-with-proxy',
          DSH_AUTOMATION_FETCH_THROTTLE: '0',
          DSH_AUTOMATION_FETCH_TIMEOUT: '120',
          // 清空从父环境继承的测试注入：bash 的 ${VAR:-默认} 把空串当「未设置」⇒ 真的走生产默认。
          // 否则祖先进程设过 DSH_AUTOMATION_FETCH_BACKOFFS=0 0 0 时，本组的退避断言会变成恒真。
          DSH_AUTOMATION_FETCH_ATTEMPTS: '',
          DSH_AUTOMATION_FETCH_BACKOFFS: '',
          RUNNER_GIT_LOG: calls,
          RUNNER_GIT_STATE: dir,
          RUNNER_FETCH_FAIL: String(failFetch),
          RUNNER_SLEEP_LOG: sleepLog,
          ...env,
        },
      })
      const lines = readFileSync(calls, 'utf8').split('\n').filter(Boolean)
      const sleeps = readFileSync(sleepLog, 'utf8').split('\n').filter(Boolean)
      return {
        ...r,
        fetches: lines.filter((l) => l.includes(' fetch ')).length,
        resets: lines.filter((l) => l.includes(' reset ')).length,
        stamp: existsSync(join(dir, 'automation', '.automation-fetch-at')),
        inner: r.stdout.includes('inner-ok'),
        sleeps,
      }
    }
    const dead = runnerRun('fetch-dead', { failFetch: 3 })
    check('flow', 'runner：fetch 连续失败 ⇒ 3 次尝试（有界重试，不是无限重试）', '3', String(dead.fetches))
    check('flow', 'runner：默认退避恰好 2/5s（sleep stub 记录参数，不再用墙钟证明「真的等了」）', '2,5', dead.sleeps.join(','))
    check('flow', 'runner：fetch 全败 ⇒ **不写** fetch stamp（没 fetch 到不能记成已 fetch 到）', 'false', String(dead.stamp))
    check('flow', 'runner：fetch 全败 ⇒ 仍 reset 到已知 origin/main 并执行目标命令（沿用旧 checkout，不阻塞）', '1|true|true',
      `${dead.resets}|${dead.inner}|${/连续 3 次失败/.test(dead.stderr)}`)
    const retryOk = runnerRun('fetch-retry-ok', { failFetch: 1, env: { DSH_AUTOMATION_FETCH_BACKOFFS: '0 0 0' } })
    check('flow', 'runner：第 2 次 fetch 成功 ⇒ 只尝试 2 次、推进 stamp、日志说明已恢复', '2|true|true',
      `${retryOk.fetches}|${retryOk.stamp}|${/第 2\/3 次成功/.test(retryOk.stderr)}`)
    const firstOk = runnerRun('fetch-first-ok', { failFetch: 0, env: { DSH_AUTOMATION_FETCH_BACKOFFS: '0 0 0' } })
    check('flow', 'runner：一次成功 ⇒ 只 fetch 1 次、无重试日志、stamp 推进', '1|true|false',
      `${firstOk.fetches}|${firstOk.stamp}|${/后重试/.test(firstOk.stderr)}`)
  }
}

// ══ 7. mutation：本套件自己也要被证明会红 ═════════════════════════════════
const MUTATIONS = [
  {
    group: 'probe',
    name: '探针的 seam 判据不再报红（inBaseline 分支恒不成立）',
    file: 'scripts/dsh-compat-probe.mjs',
    from: '} else if (seam.inBaseline) {',
    to: '} else if (false) {',
    expect: 'seam `plugins.bundle.config` 消失 ⇒ exit 1',
  },
  {
    group: 'adapt',
    name: 'dsh:adapt 第 6 步对"探针 RED"不再停下（red 也当通过）',
    file: 'scripts/dsh-adapt.mjs',
    from: "if (verdict === 'red') abort(",
    to: 'if (false) abort(',
    expect: '探针判 RED（缺 seam）⇒ 停在第 6 步',
  },
  {
    group: 'adapt',
    name: 'dsh:adapt 第 6 步重新把"探针没出报告"当成通过',
    file: 'scripts/dsh-adapt.mjs',
    from: 'if (!existsSync(report)) {',
    to: 'if (false) {',
    expect: '探针崩/不产出报告 ⇒ 停在第 6 步',
  },
  {
    group: 'sla',
    name: 'SLA --check 重新把"没有数据"判成达标',
    file: 'scripts/dsh-sla-report.mjs',
    from: 'if (perVersion.length === 0) {',
    to: 'if (false) {',
    expect: 'perVersion 缺失 ⇒ exit 1',
  },
  {
    group: 'sla',
    // 2026-11-16：地板真源统一到 origin/main 后，这条变异把「取真源」的分支短路掉
    // ⇒ 报表退回工作树读数，sla 组的 (a)(c)(d)(e) 四条地板断言必须变红。
    name: '「当前状态」的地板真源退回工作树（origin/main 分支不再被采用）',
    file: 'scripts/lib/floor-source.mjs',
    from: 'if (fromMain.ok) {',
    to: 'if (false) {',
    expect: '地板 (a) 工作树与 origin/main 不同 ⇒ 报表取 origin/main',
  },
  {
    group: 'sla',
    // 2026-12-02（P0 alpha.3 永久跳过）：计数衰减的两条出口各配一条负向对照。
    // 删掉指纹比较 ⇒ 修好根因也永久跳过；删掉 TTL ⇒ 没人改代码时永久堵链。
    name: '失败计数衰减不再比较根因指纹（修了根因也永久跳过该版本）',
    file: 'scripts/lib/target-fallback.mjs',
    from: 'const fingerprintChanged = Boolean(currentFingerprint) && entry.fingerprint !== currentFingerprint',
    to: 'const fingerprintChanged = false',
    expect: '计数衰减：根因指纹变化',
  },
  {
    group: 'sla',
    name: '失败计数衰减不再看 TTL（同一根因永久跳过该版本）',
    file: 'scripts/lib/target-fallback.mjs',
    from: 'const aged = age > ttlMs',
    to: 'const aged = false',
    expect: '计数衰减：同根因但距上次失败超过 TTL',
  },
  {
    group: 'sla',
    // 2026-12-02（git fetch 抖动）：有界重试退化成"只试一次" ⇒ 网络抖动直接失败，退避判定必须红。
    name: '传输类失败的重试退化成只尝试 1 次（网络抖动直接失败）',
    file: 'scripts/lib/transport-retry.mjs',
    from: 'const total = Math.max(1, Math.floor(Number(attempts) || 1))',
    to: 'const total = 1',
    expect: '传输重试：两次失败后成功',
  },
  {
    group: 'sla',
    // 传输失败被当成目标失败 ⇒ 3 次网络抖动就会永久隔离版本（本次 P0 的形态）。
    name: '传输类失败被当成目标失败（网络抖动会永久隔离版本）',
    file: 'scripts/lib/transport-retry.mjs',
    from: 'if (err.transport === true) return true',
    to: 'if (err.transport === true) return false',
    expect: '传输分类矩阵',
  },
  {
    group: 'sla',
    // 2026-12-02（gh 代理抖动）：gh 有界重试退化成只尝试 1 次 ⇒ 一次 proxyconnect 就整轮失败。
    name: 'gh 传输重试退化成只尝试 1 次（一次代理抖动就整轮失败）',
    file: 'scripts/lib/transport-retry.mjs',
    from: 'for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {',
    to: 'for (let attempt = 1; attempt <= 1; attempt += 1) {',
    expect: 'gh 读重试：两次代理失败后第 3 次成功',
  },
  {
    group: 'sla',
    // 4xx 是服务端明确拒绝；把它当传输会让 404/403 白白重试，并掩盖真实的权限/存在性错误。
    name: '把 404 当传输失败（服务端拒绝也重试）',
    file: 'scripts/lib/transport-retry.mjs',
    from: 'if (GH_NON_TRANSPORT_HTTP.test(text) || GH_NON_TRANSPORT_HTTP_11.test(text)) return false',
    to: 'if (GH_NON_TRANSPORT_HTTP.test(text) || GH_NON_TRANSPORT_HTTP_11.test(text)) return true',
    expect: 'gh 非传输分类',
  },
  {
    group: 'sla',
    // 「最后一次尝试直连」是代理端口死掉时唯一的恢复路径；去掉它 = 代理一死读/写全废。
    name: '禁止最后一次尝试直连（代理死掉就永远恢复不了）',
    file: 'scripts/lib/transport-retry.mjs',
    from: 'if (total < 2 || n < total) return env',
    to: 'if (true) return env',
    expect: '代理回退：读调用前 2 次沿用当前代理',
  },
  {
    group: 'drift',
    name: '漂移检测重新把"预装目录不存在"当成"无漂移"',
    file: '.github/workflows/preinstalled-sync.yml',
    from: 'if [ "$dirs" -eq 0 ]; then',
    to: 'if false; then',
    expect: '预装目录根本不存在 ⇒ exit 1',
  },
  {
    group: 'doctor',
    // doctor 自测在 Windows 上自己 SKIP ⇒ 这条变异显式只在 POSIX 上跑（不是静默跳过）。
    platform: 'posix',
    name: 'dsh-doctor 在"必需能力缺失（403）"时仍以 0 退出（canary 判据不再阻断）',
    file: 'scripts/dsh-doctor.mjs',
    from: ': missing.length ? 1 : 0',
    to: ': 0',
    expect: 'exit 非零',
  },
  {
    group: 'doctor',
    // 回归 2026-10-24 事故：last-ok 在"改正文"步骤就被写，后续评论/加 label/关闭失败时它已经前进
    // ⇒ 云端 --heartbeat-check 读到"新鲜"并静默 exit 0，反向心跳永远不报警。
    platform: 'posix',
    name: 'dsh-doctor 在"改正文"探测时就写 last-ok（失败运行伪造心跳新鲜）',
    file: 'scripts/dsh-doctor.mjs',
    from: 'const target = clean // 还原目标',
    to: "const target = stripProbe(setField(original, 'last-ok', NOW_ISO)) // MUTATION",
    expect: '失败运行不推进 last-ok',
  },
  {
    group: 'flow',
    // 2026-12-05（R5）：墙钟断言删除后，退避数值改由 sleep stub 的**参数**钉住。
    // 把默认退避改成 0 ⇒ stub 记录的秒数不再是 2,5，断言必须红（防「0 延迟连刷」回归）。
    name: 'runner 默认退避改成 0 0 0（0 延迟连刷）',
    file: 'scripts/automation-runner.sh',
    from: 'FETCH_BACKOFFS="${DSH_AUTOMATION_FETCH_BACKOFFS:-2 5 10}"',
    to: 'FETCH_BACKOFFS="${DSH_AUTOMATION_FETCH_BACKOFFS:-0 0 0}"',
    expect: 'runner：默认退避恰好 2/5s',
  },
  {
    group: 'flow',
    name: 'runner 默认只尝试 1 次（fetch 抖动直接放弃、不再重试）',
    file: 'scripts/automation-runner.sh',
    from: 'FETCH_ATTEMPTS="${DSH_AUTOMATION_FETCH_ATTEMPTS:-3}"',
    to: 'FETCH_ATTEMPTS="${DSH_AUTOMATION_FETCH_ATTEMPTS:-1}"',
    expect: 'runner：fetch 连续失败 ⇒ 3 次尝试',
  },
]

function groupMutation() {
  console.log('\n── 7. 变异自证：把判据改坏 ⇒ 本套件必须变红（临时副本上做，仓库只读）──')
  if (NO_MUTATION) {
    skip('mutation', `全部 ${MUTATIONS.length} 条变异自证`, '--no-mutation / 子跑（DSH_GATES_CHILD=1）')
    return
  }
  MUTATIONS.forEach((m, i) => {
    if (m.platform && !((m.platform === 'posix' && process.platform !== 'win32') || m.platform === process.platform)) {
      skip('mutation', `${m.group}：${m.name}`, `该组在 ${process.platform} 上不可跑（仅 ${m.platform}）—— 覆盖缺口，不是通过`)
      return
    }
    const copy = makeRepoCopy(join(TMP, `mut-${i}`))
    const child = (label) => {
      const r = cmd(process.execPath, [join(copy, 'scripts/test-automation-gates.mjs'), '--only', m.group, '--fast', '--no-mutation'], {
        cwd: copy,
        env: { DSH_GATES_CHILD: '1' },
      })
      return { ...r, label }
    }
    // 对照：同一份副本、未注入 ⇒ 该组必须绿（证明"变红"是注入造成的，不是副本环境造成的）
    const base = child('baseline')
    check('mutation', `副本对照：未注入时 ${m.group} 组在本套件里是绿的（exit 0）`, '0', String(base.status),
      { detail: base.status === 0 ? '' : (base.stdout.split('\n').filter((l) => l.includes('FAIL')).slice(0, 2).join(' | ')) })

    const path = join(copy, m.file)
    const original = readFileSync(path, 'utf8')
    const hits = original.split(m.from).length - 1
    if (hits !== 1) {
      check('mutation', `注入点仍与代码耦合（${m.file} 里 "${m.from}" 命中 ${hits} 次，应为 1）`, '1', String(hits),
        { detail: '夹具与被测文本脱钩 ⇒ 变异无效，必须修套件而不是忽略' })
      return
    }
    writeFileSync(path, original.replace(m.from, m.to))
    const red = child('mutated')
    const fails = red.stdout.split('\n').filter((l) => l.includes('FAIL'))
    check('mutation', `注入：${m.name} ⇒ ${m.group} 组必须变红`, true, red.status !== 0 && fails.length > 0,
      { detail: `子跑 exit=${red.status}，红断言 ${fails.length} 条${fails[0] ? `：${fails[0].trim().slice(0, 120)}` : ''}` })
    const hitExpected = red.stdout.includes(m.expect)
    if (!hitExpected) {
      console.log(`         （注意：子跑红了，但没有命中预期的断言"${m.expect}"——请核对注入点是否还咬在判据上）`)
    }
  })
}

// ══ 主流程 ═════════════════════════════════════════════════════════════════
console.log('自动化链路门禁自证（假门禁猎手 harness 的仓库化版本；纯 node、零依赖、仓库只读）')
console.log(`  仓库 = ${ROOT}`)
console.log(`  临时目录 = ${TMP}${KEEP ? '（--keep：跑完保留）' : ''}`)
console.log(`  分组 = ${ONLY ? ONLY : GROUPS.join(' / ')}${FAST ? '；--fast（跳过的用例会逐条打印）' : ''}`)

const started = Date.now()
try {
  if (wants('probe')) groupProbe()
  if (wants('sla')) groupSla()
  if (wants('watch')) groupWatch()
  if (wants('doctor')) groupDoctor()
  if (wants('adapt')) groupAdapt()
  if (wants('drift')) groupDrift()
  if (wants('flow')) groupFlow()
  if (wants('mutation')) groupMutation()
} catch (error) {
  nFail += 1
  failures.push(`套件自身异常：${error.stack ?? error.message}`)
  console.log(`  FAIL [suite] 套件自身异常：${error.message}`)
}

const total = nOk + nFail + nGap + nGapChanged
console.log('\n── 合计 ──────────────────────────────────────────────────────────')
console.log(`  断言 ${total} 条：通过 ${nOk} / 失败 ${nFail}（其中 KNOWN_GAP 仍存在 ${nGap} 条、已变化 ${nGapChanged} 条）`)
console.log(`  跳过 ${nSkipped} 条（不是通过：见上面的 SKIP 行）`)
if (gaps.length) for (const g of gaps) console.log(`    gap  ${g}`)
if (skipped.length) for (const s of skipped) console.log(`    SKIP ${s}`)
if (failures.length) for (const f of failures) console.log(`    FAIL ${f}`)
console.log(`  用时 ${((Date.now() - started) / 1000).toFixed(1)}s`)

if (!KEEP) rmSync(TMP, { recursive: true, force: true })
if (nFail > 0) {
  console.error(`\nFAILED: ${nFail} 条正确性断言未通过（自动化链路的判据没有按设计失败）`)
  process.exit(1)
}
console.log(`\nPASS: 自动化链路门禁自证（${nOk} 条正确性断言 + ${nGap} 条已知缺口已逐条打印${nSkipped ? ` + ${nSkipped} 条显式 SKIP` : ''}）`)
process.exit(0)
