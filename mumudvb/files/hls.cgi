#!/bin/sh
#
# MuMuDVB HLS 文件服务（uhttpd CGI 网关）
#
# 为什么需要它
# ------------
# uhttpd 的 mime 表是编译进二进制的（mimetypes.h，62 条），既没有 m3u8 也没有
# ts；uhttpd 也没有 -m 参数读外部 mime 文件；能自定义响应的 uhttpd-mod-ucode /
# uhttpd-mod-lua 在裁剪过的固件里通常没装。结果静态服务给 .m3u8 回的是
# application/octet-stream，iOS/Safari 见到这个类型会把列表当文件下载。
#
# 所以把 8090 这个 uhttpd 实例的 docroot 指到一个只含 cgi-bin/ 的目录，
# 所有真实请求先 404，再用 -E 内部转到这里。uhttpd 传给 CGI 的 REQUEST_URI
# 仍是原始路径（PATH_INFO 是空的，实测 SCRIPT_NAME=/cgi-bin/hls、
# PATH_INFO=[]），脚本据此读文件、给出正确 Content-Type。
#
# 多实例
# ------
# /etc/init.d/mumudvb 每次启动会写一份实例表 /var/etc/mumudvb/instances：
#
#	<段名> TAB <HLS 目录> TAB <HTTP 端口>
#
# 于是每个实例的切片可以用 /<段名>/ 前缀访问，一个 8090 服务所有实例：
#
#	/card0/playlist.m3u8   /card0/1.m3u8   /card0/1_1234.ts
#	/card1/playlist.m3u8   ...
#
# 不带前缀的 /playlist.m3u8 仍然可用，走 hls_root（第一个开了 HLS 的实例），
# 保证单实例时代的老链接不会失效。
#
# 顺带修一个上游问题
# ------------------
# mumudvb 写的主播放列表用 "#EXTINF:0,名字" 标台（hls.c:290），而 HLS 规范
# 里 master playlist 只能用 #EXT-X-STREAM-INF，#EXTINF 只属于媒体播放列表。
# Safari / hls.js 判定为非法直接拒绝（VLC 是当普通 m3u 容错掉了，所以才会有
# "VLC 能放、浏览器不能放"的错觉）。这里对 playlist.m3u8 现转成合法格式。
#
# 注意：4242 端口那个 mumudvb 自带 HTTP 服务不用管，它的 Content-Type 是对的
# （playlist.m3u -> audio/x-mpegurl，bysid/N -> video/mpeg）。

INST_FILE=/var/etc/mumudvb/instances
ROOT=/tmp/hls

# 无前缀请求时的默认目录：单实例时代只有 hls_root，保留兼容
if [ -r /var/etc/mumudvb/hls_root ]; then
	_r=$(cat /var/etc/mumudvb/hls_root 2>/dev/null)
	[ -n "$_r" ] && [ -d "$_r" ] && ROOT=$_r
fi

TAB=$(printf '\t')

# 按段名查 HLS 目录，查不到返回非 0
lookup_dir() {
	[ -r "$INST_FILE" ] || return 1

	while IFS="$TAB" read -r _n _d _p; do
		if [ "$_n" = "$1" ] && [ -n "$_d" ]; then
			printf '%s' "$_d"
			return 0
		fi
	done < "$INST_FILE"

	return 1
}

bad() {
	printf 'Status: %s\r\nContent-Type: text/plain\r\n\r\n%s\n' "$1" "$2"
	exit 0
}

uri=${REQUEST_URI:-/}
uri=${uri%%\?*}
uri=${uri%%#*}

# 挡掉目录穿越。注意这里只做粗筛，真正的隔离靠下面"只允许单层文件名"。
case "$uri" in
	*..*) bad '400 Bad Request' 'Bad Request' ;;
esac

rel=${uri#/}

# ---- 实例清单，给落地页用 ---------------------------------------------
# 只暴露"有哪几个实例"，不暴露 UCI 里的其他内容。
if [ "$rel" = "instances.json" ]; then
	_body='['
	_sep=''
	if [ -r "$INST_FILE" ]; then
		while IFS="$TAB" read -r _n _d _p; do
			[ -n "$_n" ] || continue
			_body="$_body$_sep{\"name\":\"$_n\",\"port\":\"$_p\"}"
			_sep=','
		done < "$INST_FILE"
	fi
	_body="$_body]"

	printf 'Content-Type: application/json\r\n'
	printf 'Cache-Control: no-cache\r\n'
	printf 'Content-Length: %s\r\n\r\n' "$(printf '%s' "$_body" | wc -c)"
	[ "$REQUEST_METHOD" = "HEAD" ] && exit 0
	printf '%s\n' "$_body"
	exit 0
fi

# ---- 路径解析 ---------------------------------------------------------
# /<段名>/<文件>  ->  用该实例的目录
# /<文件>         ->  用默认目录（hls_root）
name=$rel
case "$rel" in
*/*)
	seg=${rel%%/*}
	rest=${rel#*/}

	# 只允许两层，再深就当不存在（切片本来也只是单层文件名）
	case "$rest" in
	*/*|'') bad '404 Not Found' 'Not Found' ;;
	esac

	if ! d=$(lookup_dir "$seg"); then
		bad '404 Not Found' 'Not Found'
	fi

	ROOT=$d
	name=$rest
	;;
esac

[ -n "$name" ] || name=playlist.m3u8
file="$ROOT/$name"

case "$name" in
	*.*) ext=${name##*.} ;;
	*)   ext='' ;;
esac

# 白名单：不认识的扩展名一律 403，避免目录里被塞东西后顺带暴露
case "$ext" in
	m3u8|m3u) ctype='application/vnd.apple.mpegurl'; cache='no-cache' ;;
	ts)       ctype='video/mp2t';                    cache='max-age=60' ;;
	m4s)      ctype='video/iso.segment';             cache='max-age=60' ;;
	aac)      ctype='audio/aac';                     cache='max-age=60' ;;
	vtt)      ctype='text/vtt';                      cache='no-cache' ;;
	srt)      ctype='application/x-subrip';          cache='no-cache' ;;
	mp4)      ctype='video/mp4';                     cache='max-age=60' ;;
	json)     ctype='application/json';              cache='no-cache' ;;
	*)        ctype='' ;;
esac

[ -n "$ctype" ] || bad '403 Forbidden' 'Forbidden'
[ -f "$file" ] || bad '404 Not Found' 'Not Found'

# 把 mumudvb 那个不合规的 master 转成标准写法。
# 子列表写的是相对名（1.m3u8），浏览器会相对当前 URL 解析，
# 所以 /card0/playlist.m3u8 里的 1.m3u8 自然变成 /card0/1.m3u8。
transform_master() {
	_out='#EXTM3U
#EXT-X-VERSION:3'
	_name=''
	while IFS= read -r _line; do
		case "$_line" in
		"#EXTINF:0,"*)
			_name=${_line#\#EXTINF:0,}
			;;
		"#"*|"")
			;;
		*)
			_out="$_out
#EXT-X-STREAM-INF:BANDWIDTH=12000000,NAME=\"$_name\"
$_line"
			;;
		esac
	done < "$1"
	printf '%s' "$_out"
}

if [ "$name" = "playlist.m3u8" ]; then
	_out=$(transform_master "$file")
	size=$(printf '%s\n' "$_out" | wc -c)
	mode=string
else
	size=$(wc -c < "$file" 2>/dev/null)
	[ -n "$size" ] || size=0
	mode=file
fi

printf 'Content-Type: %s\r\n' "$ctype"
printf 'Content-Length: %s\r\n' "$size"
printf 'Cache-Control: %s\r\n' "$cache"
printf '\r\n'

# HEAD 只要头，不读文件内容
[ "$REQUEST_METHOD" = "HEAD" ] && exit 0

if [ "$mode" = "string" ]; then
	printf '%s\n' "$_out"
else
	cat "$file"
fi
