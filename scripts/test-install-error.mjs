#!/usr/bin/env node
// Unit coverage for scripts/lib/install-error.mjs: the retry policy depends on
// these buckets (local => retry the same registry, version-missing on a mirror
// => go back to the primary, network => switch mirror).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyInstallError, errorText } from './lib/install-error.mjs'

test('local resource failures retry the same registry', () => {
  for (const text of [
    'ERR_PNPM_ENOMEM Cannot allocate memory',
    'Error: spawn ENOMEM',
    'ENOSPC: no space left on device, write',
    'EACCES: permission denied, mkdir',
    'EMFILE: too many open files',
  ]) assert.equal(classifyInstallError(text), 'local', text)
})

test('missing versions on a mirror are their own bucket', () => {
  for (const text of [
    'ERR_PNPM_NO_MATCHING_VERSION No matching version found for @deepseek-ai/dsh@0.2.3-alpha.3',
    'ERR_PNPM_FETCH_404 GET https://registry.npmmirror.com/@deepseek-ai%2Fdsh: Not Found - 404',
  ]) assert.equal(classifyInstallError(text), 'version-missing', text)
})

test('transport failures switch to the fallback mirror', () => {
  for (const text of [
    'ECONNRESET socket hang up',
    'ETIMEDOUT request timed out',
    'ENOTFOUND registry.npmjs.org',
    'EAI_AGAIN getaddrinfo EAI_AGAIN',
    'ERR_SOCKET_TIMEOUT',
    'pnpm 已 180 秒无任何输出（疑似网络或安装卡住），已中止',
    'pnpm 操作超时（可设 DSH_DESKTOP_REGISTRY 切换镜像加速）',
  ]) assert.equal(classifyInstallError(text), 'network', text)
})

test('unrecognised failures stay unknown (mirror fallback keeps the old behavior)', () => {
  assert.equal(classifyInstallError(''), 'unknown')
  assert.equal(classifyInstallError('pnpm exited with code 1'), 'unknown')
  assert.equal(classifyInstallError(undefined), 'unknown')
})

test('version-missing wins over local when both appear', () => {
  assert.equal(classifyInstallError('ERR_PNPM_NO_MATCHING_VERSION after ENOMEM retry'), 'version-missing')
})

test('errorText joins the message with captured stderr and stdout', () => {
  const error = Object.assign(new Error('pnpm 退出码 1: boom'), { stderr: 'stderr-line', stdout: 'stdout-line' })
  const text = errorText(error)
  assert.match(text, /boom/)
  assert.match(text, /stderr-line/)
  assert.match(text, /stdout-line/)
  assert.equal(errorText('plain'), 'plain')
  assert.equal(errorText({ message: 'no streams' }), '[object Object]')
})