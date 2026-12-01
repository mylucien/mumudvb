#!/bin/sh
#
# MuMuDVB HTTP(S) 输入拉流器
#
# mumudvb 自己没有 http client（源码里没有任何 HTTP 下载代码），只能从
# DVB 卡、UDP socket 或本地文件/fifo 读 TS。所以 HTTP 输入用 fifo 兜：
#
#     curl  --输出-->  <fifo>  -->  mumudvb 的 read_file_path
#
# 为什么要一个 wrapper 而不是让 procd 分别管两个进程：
# mumudvb 读 fifo 时，一旦写端全部关闭，read() 返回 0，它会当成"这轮没数据"
# 继续循环，结果是 100% CPU 空转。必须有人在 curl 挂掉时把 mumudvb 也停掉，
# 让 procd 整体重启。这个脚本就是干这个的。
#
# 失败退避：
# 本脚本退出后由 procd 重启实例，那个间隔是固定的（init 里 respawn 的第二个
# 参数，5 秒），改不了。所以退避只能做在脚本里——退出前先按连续失败次数等一
# 段时间。次数记在 /tmp/mumudvb-<cfg>.fail，跨进程保留；实例连续正常跑满
# STABLE 秒就把计数清零。
#
#   第 1、2 次：立即重试（覆盖瞬时抖动，实际间隔≈procd 的 5s）
#   第 3 次 +5s、第 4 次 +15s、第 5 次 +30s、第 6 次起 +60s
#
# 这样源长时间不可达时不会每 5 秒重连一次刷日志，源恢复后最多再等一分钟。
#
# 用法：mumudvb-httpfeed.sh <url> <fifo> <config>

URL="$1"
FIFO="$2"
CONF="$3"

if [ -z "$URL" ] || [ -z "$FIFO" ] || [ -z "$CONF" ]; then
	logger -t mumudvb "httpfeed: missing argument (url/fifo/config)"
	exit 1
fi

BASE=$(basename "$CONF" .conf)
FAIL_FILE="/tmp/mumudvb-$BASE.fail"
STABLE=60

SRC_PID=
MU_PID=
STOPPING=0
REASON=

FAILS=$(cat "$FAIL_FILE" 2>/dev/null)
case "$FAILS" in
'' | *[!0-9]*) FAILS=0 ;;
esac

backoff_delay() {
	case "$1" in
	1 | 2) echo 0 ;;
	3) echo 5 ;;
	4) echo 15 ;;
	5) echo 30 ;;
	*) echo 60 ;;
	esac
}

cleanup() {
	trap - TERM INT EXIT

	[ -n "$MU_PID" ] && kill "$MU_PID" 2>/dev/null
	[ -n "$SRC_PID" ] && kill "$SRC_PID" 2>/dev/null

	# 给它们一点时间自己退；curl 可能还阻塞在 fifo 的 open 上
	for _ in 1 2 3 4 5; do
		{ [ -z "$MU_PID" ] || ! kill -0 "$MU_PID" 2>/dev/null; } &&
			{ [ -z "$SRC_PID" ] || ! kill -0 "$SRC_PID" 2>/dev/null; } && break
		sleep 1
	done

	[ -n "$MU_PID" ] && kill -9 "$MU_PID" 2>/dev/null
	[ -n "$SRC_PID" ] && kill -9 "$SRC_PID" 2>/dev/null

	# 用户主动 stop/restart 不代表源有问题，别把退避计数带过去
	[ "$STOPPING" = 1 ] && rm -f "$FAIL_FILE"
	rm -f "$FIFO"
	exit 0
}

trap 'STOPPING=1; cleanup' TERM INT
trap cleanup EXIT

rm -f "$FIFO"
if ! mkfifo "$FIFO"; then
	logger -t mumudvb "httpfeed: cannot create fifo $FIFO"
	exit 1
fi

logger -t mumudvb "httpfeed: pulling $URL (连续失败 $FAILS 次)"

# 三种 HTTP 客户端都试一下，优先 curl（它有 --speed-limit，能识别卡死的流）。
# 谁都没有就直接报错退出，让 procd 把实例标成失败，比静默挂在那里好。
if command -v curl >/dev/null 2>&1; then
	# 30 秒内平均低于 1 B/s 就断开，交给 procd 重启整个实例
	curl -sS --connect-timeout 15 --speed-limit 1 --speed-time 30 "$URL" >"$FIFO" 2>/dev/null &
elif command -v uclient-fetch >/dev/null 2>&1; then
	uclient-fetch -q -O - "$URL" >"$FIFO" 2>/dev/null &
elif command -v wget >/dev/null 2>&1; then
	wget -q -O - "$URL" >"$FIFO" 2>/dev/null &
else
	logger -t mumudvb "httpfeed: no http client available (need curl, uclient-fetch or wget)"
	rm -f "$FIFO"
	exit 1
fi
SRC_PID=$!

# mumudvb 启动时会打几十行 "DMX SET PES FILTER : Not a tty"（没有 /dev/dvb 时的
# 必然噪音）。全部灌进 syslog 的话，源断流、实例反复重启时几分钟就能把 128KB
# 的环形缓冲冲满，把 pppoe 之类真正有用的日志挤没。改写到 /tmp（tmpfs，不磨损
# flash），每次启动覆盖，只保留本次。
MU_LOG="/tmp/mumudvb-$BASE.log"
/usr/bin/mumudvb -d -c "$CONF" >"$MU_LOG" 2>&1 &
MU_PID=$!
START_TS=$(date +%s)

while :; do
	if ! kill -0 "$MU_PID" 2>/dev/null; then
		wait "$MU_PID" 2>/dev/null
		RC=$?
		REASON="mumudvb 退出 rc=$RC"
		# 把日志尾几行带到 syslog，不看 /tmp 也能大致判断退出原因
		logger -t mumudvb "httpfeed: mumudvb exited (rc=$RC), tail: $(tail -n 3 "$MU_LOG" 2>/dev/null | tr '\n' '|' | cut -c1-240)"
		break
	fi

	if ! kill -0 "$SRC_PID" 2>/dev/null; then
		wait "$SRC_PID" 2>/dev/null
		REASON="源断开"
		logger -t mumudvb "httpfeed: source closed or failed, stopping mumudvb"
		break
	fi

	# 已经跑满 STABLE 秒说明源是正常的，把历史失败次数清掉
	if [ "$FAILS" -gt 0 ]; then
		NOW=$(date +%s)
		if [ $((NOW - START_TS)) -ge "$STABLE" ]; then
			rm -f "$FAIL_FILE"
			logger -t mumudvb "httpfeed: $BASE 已稳定 ${STABLE}s，失败计数清零"
			FAILS=0
		fi
	fi

	sleep 1
done

# 走到这里说明是异常结束（收到 TERM 时 trap 直接 cleanup，不会到这儿）
FAILS=$((FAILS + 1))
echo "$FAILS" >"$FAIL_FILE"
DELAY=$(backoff_delay "$FAILS")
if [ "$DELAY" -gt 0 ]; then
	logger -t mumudvb "httpfeed: $BASE 第 $FAILS 次失败（$REASON），退避 ${DELAY}s 后重试"
	sleep "$DELAY"
else
	logger -t mumudvb "httpfeed: $BASE 第 $FAILS 次失败（$REASON），立即重试"
fi

cleanup
