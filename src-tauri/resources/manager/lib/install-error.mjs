/**
 * 安装失败的分类（2026-11-29）。
 *
 * 背景：`installDshUpdate` 原来对**任何**失败都切备用镜像；镜像对新发布的版本天然
 * `ERR_PNPM_NO_MATCHING_VERSION`，于是「本地资源类瞬时失败（如 ENOMEM）」被放大成
 * 「两个源都装不上」——0.2.3-alpha.3 在 2026-11-28 曾因此连续三败，而同一命令稍后
 * 手工安装成功。分类后：本地/资源类失败**重试同一 registry**；镜像缺版本且主源此前
 * 失败时**回主源**再试；只有网络类才切镜像。
 *
 * 纯函数：不读文件、不启动进程；调用方负责重试与日志。
 */

const VERSION_MISSING = [
  /ERR_PNPM_NO_MATCHING_VERSION/i,
  /ERR_PNPM_FETCH_404/i,
  /No matching version/i,
  /\bE404\b/i,
]

const LOCAL = [
  /ERR_PNPM_ENOMEM/i,
  /\bENOMEM\b/,
  /Cannot allocate memory/i,
  /\bENOSPC\b/,
  /no space left/i,
  /\bEACCES\b/,
  /\bEPERM\b/,
  /\bEMFILE\b/,
  /\bENFILE\b/,
]

const NETWORK = [
  /ECONNRESET/i,
  /ETIMEDOUT/i,
  /ENOTFOUND/i,
  /EAI_AGAIN/i,
  /ERR_SOCKET_TIMEOUT/i,
  /ERR_PNPM_FETCH_5\d\d/i,
  /socket hang up/i,
  /\bnetwork\b/i,
  // runChild 的卡死/超时判定：没有输出本身就是传输层不健康，按网络类切镜像。
  /无任何输出/,
  /操作超时/,
  /\btimed out\b/i,
]

/**
 * Classify one install failure from its combined output.
 * @param {string} text - error message plus any captured stderr/stdout.
 * @returns {'version-missing' | 'local' | 'network' | 'unknown'} the retry bucket.
 */
export function classifyInstallError(text) {
  const value = String(text ?? '')
  if (VERSION_MISSING.some((pattern) => pattern.test(value))) return 'version-missing'
  if (LOCAL.some((pattern) => pattern.test(value))) return 'local'
  if (NETWORK.some((pattern) => pattern.test(value))) return 'network'
  return 'unknown'
}

/**
 * Join an error's message with the streams `runChild` attached, for classification.
 * @param {unknown} error - anything thrown by the installer.
 * @returns {string} newline-joined non-empty parts.
 */
export function errorText(error) {
  const parts = [error instanceof Error ? error.message : String(error)]
  if (error !== null && typeof error === 'object') {
    const record = /** @type {{stderr?: unknown, stdout?: unknown}} */ (error)
    if (typeof record.stderr === 'string') parts.push(record.stderr)
    if (typeof record.stdout === 'string') parts.push(record.stdout)
  }
  return parts.filter((part) => typeof part === 'string' && part.length > 0).join('\n')
}