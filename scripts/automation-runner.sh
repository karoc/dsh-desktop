#!/usr/bin/env bash
# 自动化入口（2026-11-17）：让 timer 跑一份**常驻 main 的专用 checkout**，而不是开发者的工作树。
#
# 为什么：本仓工作树 30 天内切了 500+ 次分支、并在 feature 分支上连续停过 15.5 天；而 timer 的
# ExecStart 直接指向工作树脚本 ⇒ 线上心跳长期跑旧代码（技能 §6.14 的两次实录：2026-10-24→10-30
# 的旧 dsh-doctor、2026-11-01→11-16 的旧 dsh-watch/dsh-adapt）。tree-guard 只能告警，治不了根。
#
# 用法（systemd unit）：
#   ExecStart=%h/dsh-automation/scripts/automation-runner.sh /usr/bin/node %h/dsh-automation/scripts/dsh-watch.mjs --issue
#   WorkingDirectory=%h/dsh-automation
# 一次性准备：
#   git clone git@github.com:karoc/dsh-desktop.git ~/dsh-automation && git -C ~/dsh-automation checkout main
#
# 语义：
#   * fetch 节流 300s（多个 10 分钟心跳共享一次 fetch）；节流窗口内只做本地 reset，仍与已知 origin/main 一致；
#   * fetch **传输类失败有界重试**（2026-12-02）：默认 3 次、2/5/10s 退避、单次 120s 超时（与
#     scripts/lib/transport-retry.mjs 的 FETCH_RETRY 同口径）；**只有 fetch 真正成功才写** `.automation-fetch-at`，
#     最终失败会明确告警并沿用旧 checkout（下一个节流窗口会再试）—— 自动化不能因为一次网络抖动停摆，
#     但也绝不能把「没 fetch 到」记成「已 fetch 到」；
#   * reset 失败 **不上报失败**，只告警并沿用当前 checkout；沿用旧代码这件事会写进日志，
#     脚本自身的 tree-guard 也会独立告警（双保险）；
#   * checkout 不存在 ⇒ exit 3（拒绝在未知目录跑自动化）；
#   * 代理发现交给 run-with-proxy.sh（本机 ~/.dsh/bin/，可用 DSH_RUN_WITH_PROXY 覆盖；不存在就直接 exec）。
#   * 测试注入：DSH_AUTOMATION_FETCH_ATTEMPTS / DSH_AUTOMATION_FETCH_BACKOFFS（秒，空格分隔）
#     / DSH_AUTOMATION_FETCH_TIMEOUT（秒）—— 只给门禁用，正常环境不要设。
set -uo pipefail
DIR="${DSH_AUTOMATION_DIR:-$HOME/dsh-automation}"
THROTTLE="${DSH_AUTOMATION_FETCH_THROTTLE:-300}"
STAMP="$DIR/.automation-fetch-at"
PROXY="$HOME/.dsh/bin/run-with-proxy.sh"
FETCH_ATTEMPTS="${DSH_AUTOMATION_FETCH_ATTEMPTS:-3}"
FETCH_BACKOFFS="${DSH_AUTOMATION_FETCH_BACKOFFS:-2 5 10}"
FETCH_TIMEOUT="${DSH_AUTOMATION_FETCH_TIMEOUT:-120}"
TIMEOUT_BIN="$(command -v timeout 2>/dev/null || true)"
[ -n "${DSH_RUN_WITH_PROXY:-}" ] && PROXY="$DSH_RUN_WITH_PROXY"
if [ ! -d "$DIR/.git" ]; then
  echo "[automation] $DIR 不存在或不是 git 仓库 —— 拒绝在未知目录跑自动化（先按注释里的 clone 一次）" >&2
  exit 3
fi
if [ -z "$TIMEOUT_BIN" ]; then
  echo "[automation] 没有 timeout 命令 —— git fetch 不设单次超时（每次 ${FETCH_TIMEOUT}s 的有界性失效）" >&2
fi
# 第 n 次重试前的等待秒数（超过列表长度取最后一个；缺省 5s）。
backoff_at() {
  local want="$1" i=1 d=5
  for d in $FETCH_BACKOFFS; do
    if [ "$i" -ge "$want" ]; then printf "%s" "$d"; return 0; fi
    i=$((i + 1))
  done
  printf "%s" "$d"
}
run_fetch() {
  if [ -n "$TIMEOUT_BIN" ]; then
    "$TIMEOUT_BIN" "$FETCH_TIMEOUT" git -C "$DIR" fetch -q --no-tags origin main 2>/dev/null
  else
    git -C "$DIR" fetch -q --no-tags origin main 2>/dev/null
  fi
}
now=$(date +%s)
last=$(cat "$STAMP" 2>/dev/null || echo 0)
case "$last" in (*[!0-9]*|"") last=0 ;; esac
if [ $((now - last)) -ge "$THROTTLE" ]; then
  attempt=1
  fetched=0
  while [ "$attempt" -le "$FETCH_ATTEMPTS" ]; do
    if run_fetch; then fetched=1; break; fi
    if [ "$attempt" -lt "$FETCH_ATTEMPTS" ]; then
      delay="$(backoff_at "$attempt")"
      echo "[automation] git fetch origin main 失败（第 ${attempt}/${FETCH_ATTEMPTS} 次），${delay}s 后重试" >&2
      sleep "$delay" 2>/dev/null || true
    fi
    attempt=$((attempt + 1))
  done
  if [ "$fetched" -eq 1 ]; then
    echo "$now" > "$STAMP" 2>/dev/null || true
    if [ "$attempt" -gt 1 ]; then
      echo "[automation] git fetch 在第 ${attempt}/${FETCH_ATTEMPTS} 次成功（传输抖动已恢复，推进 fetch stamp）" >&2
    fi
  else
    echo "[automation] git fetch origin main 连续 ${FETCH_ATTEMPTS} 次失败 —— 沿用旧 checkout（可能是旧代码）；下一轮会再试" >&2
  fi
fi
if ! git -C "$DIR" reset -q --hard origin/main 2>&1; then
  echo "[automation] reset --hard origin/main 失败，沿用当前 checkout（可能是旧代码）" >&2
fi
echo "[automation] checkout=$(git -C "$DIR" log --oneline -1)" >&2
if [ -x "$PROXY" ]; then exec "$PROXY" "$@"; fi
echo "[automation] 没找到 $PROXY —— 直接执行（不设代理）" >&2
exec "$@"
