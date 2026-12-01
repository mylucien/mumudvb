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
# 用法：mumudvb-httpfeed.sh <url> <fifo> <config>

URL="$1"
FIFO="$2"
CONF="$3"

if [ -z "$URL" ] || [ -z "$FIFO" ] || [ -z "$CONF" ]; then
	logger -t mumudvb "httpfeed: missing argument (url/fifo/config)"
	exit 1
fi

SRC_PID=
MU_PID=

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

	rm -f "$FIFO"
	exit 0
}

trap cleanup TERM INT EXIT

rm -f "$FIFO"
if ! mkfifo "$FIFO"; then
	logger -t mumudvb "httpfeed: cannot create fifo $FIFO"
	exit 1
fi

logger -t mumudvb "httpfeed: pulling $URL"

# 三种 HTTP 客户端都试一下，优先 curl（它有 --speed-limit，能识别卡死的流）。
# 谁都没有就直接报错退出，让 procd 把实例标成失败，比静默挂在那里好。
if command -v curl >/dev/null 2>&1; then
	# 30 秒内平均低于 1 B/s 就断开，交给 procd 重启整个实例
	curl -sS --connect-timeout 15 --speed-limit 1 --speed-time 30 "$URL" > "$FIFO" 2>/dev/null &
elif command -v uclient-fetch >/dev/null 2>&1; then
	uclient-fetch -q -O - "$URL" > "$FIFO" 2>/dev/null &
elif command -v wget >/dev/null 2>&1; then
	wget -q -O - "$URL" > "$FIFO" 2>/dev/null &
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
MU_LOG="/tmp/mumudvb-$(basename "$CONF" .conf).log"
/usr/bin/mumudvb -d -c "$CONF" >"$MU_LOG" 2>&1 &
MU_PID=$!

while :; do
	if ! kill -0 "$MU_PID" 2>/dev/null; then
		wait "$MU_PID" 2>/dev/null
		RC=$?
		# 把日志尾几行带到 syslog，不看 /tmp 也能大致判断退出原因
		logger -t mumudvb "httpfeed: mumudvb exited (rc=$RC), tail: $(tail -n 3 "$MU_LOG" 2>/dev/null | tr '\n' '|' | cut -c1-240)"
		break
	fi

	if ! kill -0 "$SRC_PID" 2>/dev/null; then
		wait "$SRC_PID" 2>/dev/null
		logger -t mumudvb "httpfeed: source closed or failed, stopping mumudvb"
		break
	fi

	sleep 1
done

cleanup
