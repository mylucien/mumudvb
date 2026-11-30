# MuMuDVB for PonWrt / ImmortalWrt (LuCI 24.10 JS)

本仓库就是一个 OpenWrt feed，包含两个可以直接编译的软件包：

| 目录 | 包名 | 说明 |
|---|---|---|
| `mumudvb/` | `mumudvb` | 守护进程 + UCI 默认配置 + procd init 脚本 + 手写配置样例 |
| `luci-app-mumudvb/` | `luci-app-mumudvb` | LuCI 界面（JS 版，适配 LuCI 24.10 / ImmortalWrt master） |

仓库地址：<https://github.com/mylucien/mumudvb>

针对 `https://github.com/pbs05/ponwrt`：该树基于 ImmortalWrt，luci feed 是
`immortalwrt/luci` master，即 **LuCI 24.10 的 JS 架构**（`htdocs/luci-static/resources/view/*.js` +
`menu.d` + `acl.d`），不是老的 Lua CBI，所以这里没有 `luasrc/`。

---

## 一、加到源码里

仓库本身就是一个 **OpenWrt feed**（根目录下直接是包目录），三种加法任选：

```sh
git clone https://github.com/pbs05/ponwrt.git
cd ponwrt

# 方式 A（推荐）：当 git feed，以后 git pull 就能更新
echo 'src-git mumudvb https://github.com/mylucien/mumudvb.git' >> feeds.conf.default
./scripts/feeds update mumudvb
./scripts/feeds install -a -p mumudvb

# 方式 B：直接塞进 package/
git clone https://github.com/mylucien/mumudvb.git /tmp/mumudvb-feed
cp -r /tmp/mumudvb-feed/mumudvb            package/
cp -r /tmp/mumudvb-feed/luci-app-mumudvb   package/

# 方式 C：本地 src-link feed（改代码不用提交）
git clone https://github.com/mylucien/mumudvb.git /opt/mumudvb-feed
echo 'src-link mumudvb /opt/mumudvb-feed' >> feeds.conf.default
./scripts/feeds update mumudvb && ./scripts/feeds install -a -p mumudvb
```

> 用方式 A/C 时，`./scripts/feeds install` 会在 `package/feeds/mumudvb/` 下建软链接，
> 之后改代码要改 feed 目录里的那份，不能改 `package/feeds/` 下的链接。

## 二、选中并编译

```sh
make menuconfig
#   Multimedia  -> <*> mumudvb
#   LuCI        -> Applications -> <*> luci-app-mumudvb
#                                 <*> luci-i18n-mumudvb-zh-cn
#                                 <*> luci-base (已默认)

make -j$(nproc)
# 只编这两个包：
make package/mumudvb/compile V=s
make package/luci-app-mumudvb/compile V=s
```

> `luci-i18n-mumudvb-zh-cn` 由 `luci.mk` 从 `po/zh_Hans/mumudvb.po` 自动生成，是 HIDDEN 包，
> `DEFAULT:=LUCI_LANG_zh_cn||(ALL&&m)` —— 只要你的固件开了中文语言包，它会自动被选中，
> 不用手动勾。没选中也能用，只是界面回到英文。

> 方式 B 把包复制到 `package/` 下时，`luci-app-mumudvb/Makefile` 里的
> `include $(TOPDIR)/feeds/luci/luci.mk` 依然要求 **luci feed 已经 update 过**
> （正常情况下 `./scripts/feeds update -a` 都会跑，`feeds/luci/luci.mk` 存在即可）。

前置条件：宿主机需要 `autoconf`、`automake`（mumudvb 用 autotools，包内已加
`PKG_FIXUP:=autoreconf`）。Debian/Ubuntu：

```sh
sudo apt install build-essential autoconf automake libncurses-dev gawk \
     gettext unzip file python3 rsync git
```

## 三、运行时前提

- 内核里必须有 DVB 子系统（你说驱动已经有了，那 `/dev/dvb/adapter0` 应该在）。
  如果 DVB 编成模块，`/etc/modules.d/` 里要有对应 `kmod-dvb-*`。
- 软件包**故意不依赖 `kmod-dvb-core`**：musl 的官方源里根本没有 `libpthread` 这类包，
  硬写依赖会让 menuconfig 报依赖缺失。驱动由你在内核配置里保证。
- 首次安装默认 `option enabled '0'`，需要在 LuCI 里打开，或
  `uci set mumudvb.main.enabled=1 && uci commit mumudvb && /etc/init.d/mumudvb restart`。

## 四、设计说明

### 1. UCI 选项名 = mumudvb 配置指令名

`/etc/init.d/mumudvb` 把每个 `config tuner` 段翻译成一份 mumudvb 配置文件，
**UCI 选项名与 mumudvb 指令同名，直接透传**，所以加参数不用改脚本：

```
config tuner 'card0'
	option freq '474'            →  freq=474
	option bandwidth '8MHz'      →  bandwidth=8MHz
	option autoconfig_ip4 '...'  →  autoconf_ip4=...
```

一个 tuner 段 = 一个 mumudvb 进程（procd 多实例），互不影响，
可以同时跑 DVB-T 卡和 DVB-S 卡。

### 2. 两种模式

- **默认（`main.custom=0`）**：按 UCI 生成配置 → `/var/etc/mumudvb/<段名>.conf`
- **自定义（`main.custom=1`）**：直接用 `main.custom_file`（默认
  `/etc/mumudvb/mumudvb.conf`）启动单个实例，适合手写频道/PID/模板。
  LuCI 的「服务 → MuMuDVB → 配置文件」页面可以直接编辑它。

### 3. 给某个实例追加原始指令

生成模式下想加 mumudvb 原生配置（`new_channel`、逐频道 PID 等），
写 `/etc/mumudvb/<段名>.conf`（例如 `/etc/mumudvb/card0.conf`），
内容会被原样追加到生成配置末尾，优先级高于前面的同名指令。

### 4. 为什么打了 `100-build-without-gettext.patch`

上游 `configure.ac` 里有 `AM_GNU_GETTEXT_VERSION([0.15])` 和 `AM_ICONV`，
但源码里**一次 `gettext()` 都没调用**（只有 iconv，而 iconv 在 musl/glibc 里是 libc 自带的）。
留着这两个宏会让 `autoreconf` 强制调用 `autopoint`，宿主机没装 gettext 就直接失败。
补丁顺便修掉 `AC_PROG_CC_STDC`（新 autoconf 已废弃）、`AC_HEADER_RESOLV`、
空的 `AC_CONFIG_MACRO_DIR([m4])`，以及 `AC_INIT` 里用 `git rev-parse HEAD` 拼版本号
（git 导出的源码树里没有 `.git`，会失败）。

### 5. `200-rtp-input.patch` 做了什么

给接收分支加 RTP 头剥离，新增配置项 `source_proto`（`rtp` = 剥，其它/缺省 = 不剥）。
改动三处：`tune.h` 加一个 `int source_rtp` 字段、`tune.c` 加解析分支、
`mumudvb.c` 的 `recvfrom` 之后按 `CC`/`X` 位算头长并 `memmove`。

剥头逻辑用七种输入单独跑过（标准 12 字节头、CC=2、X 扩展、裸 TS 误配、
不配 rtp、尾部半包、只有头没载荷），都能还原出完整的 188 字节对齐 TS。

### 6. `300-fifo-ts-packet-align.patch` 做了什么

修 `card_read()` 在"读到半个包"时丢弃余数的问题（fifo/pipe 输入必踩，详见
[HLS](#hls) 前面的 [fifo 读不全包会毁掉整条流](#fifo-读不全包会毁掉整条流)）。
`card_buffer_t` 加 `rsv_len` / `rsv[188]` 两个字段存残余，`card_read()` 里
先拼后读、按 `0x47` 重同步、尾部留到下次。DVB 卡和 UDP 路径的行为不变。

### 7. `400-hls-iframe-align.patch` 做了什么

重写 `hls_find_iframe()` 并默认打开 `hls_rotate_iframe`，让切片从关键帧开始。
顺带把 `#EXTINF` / `#EXT-X-TARGETDURATION` 改成切片的真实时长。
细节见 [切点必须落在关键帧上](#切点必须落在关键帧上)。

### 8. 多实例：三个默认值会打架

一个 tuner 段就是一个独立的 mumudvb 进程，五种输入源可以随便混着跑
（DVB 卡 + UDP + HTTP + 文件同时开都没问题）。但下面三项是"每一路要独占一份"
的资源，**默认值完全一样，多开必撞**，而且撞了不报错：

| 项 | 默认值 | 撞了会怎样 |
|---|---|---|
| `port_http` | 都是 4242 | 第二个实例 bind 失败。源码在 `unicast_http.c:404` 只打一条 `MSG_WARN` 就返回 `-1`，而 `mumudvb.c:1285` **不检查返回值**：进程不崩、组播和 HLS 照常，只有 4242 单播静默失效 |
| `hls_storage_dir` | 都是 `/tmp/hls` | `playlist.m3u8` 互相覆盖；切片名是 `<service_id>_<时间戳>.ts`，sid 相同直接撞名 |
| `autoconf_ip4` | `239.100.%card.%number` | `%card` 取 `card` 参数，非 DVB 源默认都是 0 → 两个实例把不同频道发到同一批组播地址 |

`port_http` 支持表达式（mumudvb 的 `string_comput()` 认 `%card` / `%tuner` /
`%server` 加 `+` 和 `*`），所以最省事的写法是让它自动错开：

```sh
for i in 0 1; do
    uci set mumudvb.@tuner[$i].card="$i"
    uci set mumudvb.@tuner[$i].port_http='4242 + %card*10'
    uci set mumudvb.@tuner[$i].hls_storage_dir="/tmp/hls/card$i"
    uci set mumudvb.@tuner[$i].autoconf_ip4="239.10$i.%card.%number"
done
```

`card` 在非 DVB 模式下也要设 —— 它不影响输入，只是被 `%card` 当变量用。

**LuCI 会自动检查这些冲突**：设置页顶上一旦发现重复，会红字列出是哪个实例和
哪个实例撞了，并提供「自动修正端口与 HLS 目录」按钮（按 4242/4252/4262 递增，
目录改成 `<原目录>/<段名>`）。**组播地址不会自动改** —— 它影响下游播放器，
可能已经在别处写死了，只提示不代劳。

> 注意：如果只把 HLS 目录改开但端口没改，两个实例都能落盘，但只有一个能通过
> 4242 出单播流。反过来只改端口不改目录，HLS 就互相覆盖。所以要么两样都改，
> 要么用上面那段循环一次配好。

## 五、版本

固定在上游 `mumudvb2` 分支 commit `ce2db87f23`（2026-09-13）。

改版本只需动 `mumudvb/Makefile` 两行（**不要**加 `PKG_VERSION`）：

```make
PKG_SOURCE_VERSION:=<新的 commit sha>
PKG_SOURCE_DATE:=<日期>
```

包版本由 OpenWrt 自动推导成 `2026.09.13~ce2db87f` 这种形式。

> ⚠️ 别写 `PKG_VERSION:=2.1.0+git20260913` 这种带 `+` 的版本号。
> apk 的版本号只接受 `[0-9.]`、字母、`_suffix`、`~<hex>`、`-r<N>`，
> `+` 非法（apk-tools `src/version.c` 走 default → `TOKEN_INVALID`，
> `src/apk_adb.c` 的 `version_fromstring()` 返回 `APKE_PKGVERSION_FORMAT`），
> `apk mkpkg` 会以 99 退出，构建日志里就是
> `[...]/mumudvb-....apk] Error 99`。
>
> 同时**不要设 `PKG_MIRROR_HASH`**（包括 `:=skip`）：只要非空，OpenWrt 会先去
> `sources.openwrt.org` 探测同名 tarball，git 源必然 404，日志里刷一堆 curl 报错。

> 上游 2.1.0 之后的提交修了不少现代 GCC/musl 的问题
> （`sys/poll.h` → POSIX `poll.h`、gcc15、`-std=c23` 等），所以不要退回 2.1.0 tag。

## 六、用起来

```sh
# 状态
/etc/init.d/mumudvb status
logread -e mumudvb

# 看生成的配置
cat /var/etc/mumudvb/card0.conf

# HTTP 单播（unicast=1 时），上游只有这几条路径：
#   http://<路由器IP>:4242/         索引页
#   http://<路由器IP>:4242/playlist.m3u        m3u 播放列表（可直接丢给 VLC）
#   http://<路由器IP>:4242/channels_list.html   频道状态页
#   http://<路由器IP>:4242/bynumber/1           第 1 个频道（序号）
#   http://<路由器IP>:4242/bysid/1025           按 SID 取频道
#   http://<路由器IP>:4242/byname/CCTV-1        按频道名取
# 注意没有 /1.ts 这种写法。

# 组播（默认 autoconf_ip4=239.100.%card.%number，端口 1234）
# VLC 打开 udp://@239.100.0.1:1234
```

### 输入源：DVB 卡 / UDP / RTP / HTTP / 文件

`src_type` 五选一，只生成对应那一组配置，其它组的参数会被忽略。

| `src_type` | 额外参数 | 说明 |
|---|---|---|
| `dvb` | `card` `tuner` `delivery_system` `freq` `bandwidth` … | 默认，从 DVB 前端调谐 |
| `udp` | `source_addr` `source_port` | UDP 里的裸 TS。组播地址会自动 join；单播填 `0.0.0.0`（IPv4）或 `::`（IPv6） |
| `rtp` | 同上 | MPEG-TS over RTP（RFC 2250），先把 RTP 头剥掉再交给 TS 解析 |
| `http` | `source_url` | 由 curl 拉流写进 fifo（见下） |
| `file` | `source_file` | 本地 `.ts` 文件或已存在的 fifo |

```sh
# UDP 组播
uci set mumudvb.card0.src_type='udp'
uci set mumudvb.card0.source_addr='239.1.2.3'
uci set mumudvb.card0.source_port='5000'

# RTP
uci set mumudvb.card0.src_type='rtp'
uci set mumudvb.card0.source_addr='0.0.0.0'
uci set mumudvb.card0.source_port='5000'

# HTTP（必须直接吐 TS，不是 HLS/m3u8）
uci set mumudvb.card0.src_type='http'
uci set mumudvb.card0.source_url='http://example.com/stream.ts'

# 文件 / fifo
uci set mumudvb.card0.src_type='file'
uci set mumudvb.card0.source_file='/tmp/test.ts'

uci commit mumudvb && /etc/init.d/mumudvb restart
```

非 `dvb` 模式下不用填 `freq`，也不会写进配置文件（mumudvb 按
`read_file_path` > `source_addr` > DVB 卡的顺序挑输入）。

#### 手工频道（`autoconfiguration=none`）：`pids` 必须带上 PMT PID

`autoconfiguration=none` 时频道来自 `/etc/mumudvb/<段名>.conf` 里的
`new_channel` + `ip=` + `pids=`。这里的 `pids=` 是**白名单**，而 mumudvb 只会
无条件转发 `mandatory_pid[]` 里那几个（`mumudvb.c:1211` 起的初始化：PAT 0、
CAT 1、NIT 16、SDT 17、EIT 18、TDT 20，全在 32 以下）。

PMT 不在其中，`autoconfiguration=none` 又没有别的地方去补 `pmt_pid`，于是：

```
输出里：PAT(0) ✓  SDT(17) ✓  EIT(18) ✓  TDT(20) ✓   PMT(0x03a2) ✗ 一个包都没有
```

接收端读到 PAT 说"节目 93 的 PMT 在 0x03a2"，回头去找，永远找不到 —— 表现就是
**有流、有 PSI、但认不出节目**（DTMB 调制器锁不上台，机顶盒显示无节目）。
音频视频其实都发出来了，只是没有节目单把它们串起来。

所以手工频道必须把 PAT 指向的那个 PMT PID 一起写进去：

```sh
# 源：Program 93，PMT PID 0x03a2 = 930，视频 0x03a3 = 931，音频 0x03a4~0x03a6
cat > /etc/mumudvb/card0.conf <<'EOF'
new_channel
name=P93
ip=239.255.1.1
port=1234
pids=930 931 932 933 934
EOF
```

查 PMT PID 的办法：

```sh
ffprobe -v error -show_entries program=program_id,pmt_pid -of csv <源>
# 或者抓一段流，看 PAT 里的 program_map_PID
```

不想手工数 PID 的话，把 `autoconfiguration` 设成 `full`，让 mumudvb 自己解析
PAT/PMT 建频道（`autoconf_pat.c` 会填 `pmt_pid`，`autoconf_pmt.c` 再把 ES PID
加进白名单）。注意自动配置会顺带打开 SAP 广播（`mumudvb.c:755`：组播开着且
`sap` 未指定时自动置 on），不想要就在配置里写 `sap=0`。

#### LuCI 里保存会丢 `rtp_header`（已修，`retain`）

以前在 LuCI 页面上点一次"保存并应用"，`rtp_header` 就可能消失。根因在
LuCI 的 `form.js`：

```js
// AbstractValue.parse() 结尾
else if (!this.retain)
    return Promise.resolve(this.remove(section_id));
```

**被 `depends` 挡住的选项在保存时会被删掉，而不是原样保留**——「看不见」等于
「删掉」。`rtp_header` 的显示条件是 `multicast_ipv4=1`，只要这个条件不成立
（关掉组播，或者该字段本身不在段里），它连同 `multicast_iface4`、
`multicast_ttl`、`common_port`、`sap*` 整组都处于隐藏状态，此时点一次保存，
这些**用户根本没碰过**的值就全没了。生成的配置少了 `rtp_header=1`，mumudvb
退回裸 UDP/TS，按 RTP 解的下游（调制器、机顶盒）直接认不出流。

现在这些选项统一加了 `retain = true`（`view/mumudvb.js` 里遍历 tuner 段所有带
`depends` 的选项），隐藏时保留原值。已经中招的设备用 uci 补回来即可：

```sh
uci set mumudvb.<段名>.rtp_header='1'
uci commit mumudvb && /etc/init.d/mumudvb restart
```

#### RTP 是靠补丁实现的

上游只收**裸 TS**（`recvfrom` 拿到什么就当 TS 解析），RTP 头留着会让同步字节
错位。`patches/200-rtp-input.patch` 在 `mumudvb.c` 的接收分支里加了剥头：
按 `CC` 数和 `X` 扩展位算出真实头长，`memmove` 到缓冲区开头，再丢掉不足一个
188 字节包的尾巴。新增配置项 `source_proto=rtp`（UCI 侧就是 `src_type=rtp`）。

如果配了 `rtp` 但流其实是裸 TS，补丁会检查首字节不是 RTP v2（`0x80`）就
原样放行，不会把数据切坏。

#### HTTP 是 fifo + curl 兜出来的

mumudvb 源码里没有任何 http client，只能绕：

```
curl/uclient-fetch/wget  --输出-->  /var/run/mumudvb/<段名>.fifo  -->  mumudvb 的 read_file_path
```

`/usr/bin/mumudvb-httpfeed.sh` 负责建 fifo、拉流、转发信号。它必须存在的原因：
mumudvb 读 fifo 时如果写端全关，`read()` 返回 0，它会当成"这轮没数据"继续
循环 —— **CPU 会 100% 空转**。所以拉流进程一挂，wrapper 就把 mumudvb 一起停掉，
交给 procd 整体重启。

客户端按 `curl` → `uclient-fetch` → `wget` 的顺序自动挑。优先 curl 是因为它有
`--speed-limit/--speed-time`，能识别"连着但没数据"的半死流（30 秒低于 1 B/s 就断）。
`uclient-fetch` 由包依赖保证存在，`curl` 想要更好的重连可以自己装。

**只支持直接输出 TS 的 HTTP 地址**。`http://.../index.m3u8` 这种是 HLS，
mumudvb 不会去解析播放列表，会得到一堆乱码 —— 那种情况用别的工具先转成
裸 TS 或 UDP。

#### fifo 读不全包会毁掉整条流

DVB 卡交给 mumudvb 的永远是整包（内核按 188 字节切好），UDP 也是按报文收，
所以上游 `card_read()` 从没考虑过"读到半个包"的情况：`read()` 返回的长度不是
188 的整数倍时，它直接 `bytes_read -= bytes_read % 188` 把余数**扔掉**。

fifo 是字节流，`read()` 返回的是"当前队列里有多少字节"，写端按 1000 或 1448
字节写，读端就拿到 1000 或 1448 个字节 —— 都不是 188 的倍数。丢掉余数的后果
不是"少几个包"，而是**整条流从此错位**：后面每个 188 字节窗口都落在包内部，
`0x47` 同步头再也对不上，PID 解成垃圾，绝大部分包被丢弃，输出就只有花屏。

`300-fifo-ts-packet-align.patch` 修掉这个：

- 不足一个包的尾部**留到下一次读**，拼在新数据前面，而不是丢弃；
- 万一还是对不上（比如源端从包中间开始推流），扫描"0x47 且 188 字节后
  也是 0x47"的位置重新对齐；
- 累计次数记在 `partial_packet_number` 里，不再往 syslog 刷 WARN。

实测（94000 字节对齐流，写端按 1000 字节分块）：原版丢 5640 字节即 30 个包，
补丁后逐字节完整还原。

### 每路独立控制三种输出

组播、HTTP 单播、HLS 三条输出**都是按 tuner 段独立的**，每一路可以各开各的。
三个开关都在 tuner 的详细设置里，也可以直接改 UCI：

| 输出 | 关掉的写法 | 默认 |
|---|---|---|
| 组播 IPv4 | `multicast_ipv4='0'` | **开** |
| 组播 IPv6 | `multicast_ipv6='0'`（本来默认就是关） | 关 |
| HTTP 单播 | `unicast='0'` | 关 |
| HLS | `hls='0'` | 关 |

**组播要两个一起关**。mumudvb 的 `multi_p.multicast` 恒为 1（源码里没有对应的
配置项），真正决定要不要建组播 socket 的是 `mumudvb_channels.c:400` 的
`multi_p->multicast && multi_p->multicast_ipv4`，所以 `multicast_ipv4=0` 就够了，
`multicast_ipv6` 默认就是 0 —— 但两个都显式写上更清楚，也免得以后改默认值。

几个典型组合：

```sh
# 第一路：只发组播（老式机顶盒用），不要单播和 HLS
uci set mumudvb.card0.multicast_ipv4='1'
uci set mumudvb.card0.unicast='0'
uci set mumudvb.card0.hls='0'

# 第二路：只给手机/浏览器，HLS + 单播，不发组播
uci set mumudvb.card1.multicast_ipv4='0'
uci set mumudvb.card1.multicast_ipv6='0'
uci set mumudvb.card1.unicast='1'
uci set mumudvb.card1.hls='1'
```

关掉组播后，`autoconf_ip4`、组播端口、TTL、RTP 头、SAP 这些字段在界面上会自动
隐藏 —— 没意义了。**设置页的「输出地址」卡片里，关闭的那一路会显示「未启用」**，
「频道与链接」表里对应的列也会写「已关闭」，一眼能看出某一路到底在往哪儿发。

> `autoconfiguration=full` 和 `autoconf_ip4` 只影响**组播地址的生成**，关掉组播
> 不影响频道发现，也不影响单播和 HLS。

### HLS

mumudvb 的 4242 端口**不提供** `.m3u8` / `.ts`（源码里没有这条路由），HLS
切片只是写到 `hls_storage_dir`。本包在首次启动时通过
`/etc/uci-defaults/95-mumudvb-hls` 建一个专用 uhttpd 实例当网关：

```
uhttpd.mumudvb_hls
  listen_http  0.0.0.0:8090
  home         /etc/mumudvb/gw          ← 只是一个只含 cgi-bin/ 的壳
  cgi_prefix   /cgi-bin
  error_page   /cgi-bin/hls             ← 所有真实请求先 404，再转给 CGI
```

```sh
# 单实例时的老写法（不带前缀，走第一个开了 HLS 的实例）
http://<路由器IP>:8090/            落地页（列出所有实例和各自的频道）
http://<路由器IP>:8090/playlist.m3u8
http://<路由器IP>:8090/1.m3u8       单台，按 service id 命名
http://<路由器IP>:8090/1_5206.ts    切片

# 多实例：加 /<段名>/ 前缀，一个 8090 服务所有实例
http://<路由器IP>:8090/card0/playlist.m3u8
http://<路由器IP>:8090/card1/1.m3u8
http://<路由器IP>:8090/card1/1_5206.ts
```

前缀分发靠 `/etc/init.d/mumudvb` 每次启动写出的实例表
`/var/etc/mumudvb/instances`（每行 `<段名> TAB <目录> TAB <端口>`），CGI 按
第一段路径查目录。master playlist 里的子列表写的是相对名，浏览器相对当前
URL 解析，所以 `/card0/playlist.m3u8` 里的 `1.m3u8` 自然落到
`/card0/1.m3u8`，不需要改写列表内容。

`/instances.json` 是给落地页用的实例清单（只含段名和端口，不含其他 UCI 内容）。

#### 为什么要绕一层 CGI，不能直接静态服务

两个坑，都是实测确认过的：

1. **uhttpd 的 mime 表改不了**。它编译进二进制（`mimetypes.h` 62 条，没有
   m3u8/ts/mpegurl），`-m` 参数在 2026.10.19 版里**不存在**，能自定义响应的
   `uhttpd-mod-ucode` / `uhttpd-mod-lua` 在裁剪固件里通常没装。直接静态服务
   会给 `.m3u8` 回 `application/octet-stream`，**iOS Safari 见到就当成文件下载，
   不播放**。
2. **mumudvb 写的主列表不合 HLS 规范**。`hls.c:290` 用 `#EXTINF:0,名字` 标台，
   而 master playlist 只能用 `#EXT-X-STREAM-INF`。Safari / hls.js 判定非法直接
   拒绝；VLC 是把它当普通 m3u 容错掉了，所以会出现「VLC 能放、浏览器不能」的
   错觉。

所以网关的 docroot 里只有 `cgi-bin/hls` 和 `index.html`，请求先 404、
经 `-E` 转给 CGI 由它决定 Content-Type（顺带把 master 转成合法格式）。
给 CGI 的 `REQUEST_URI` 仍是原始路径（`PATH_INFO` 是空的）。

**4242 那条路不用管**：mumudvb 自己发的头是对的
（`playlist.m3u` → `audio/x-mpegurl`，`bysid/N` → `video/mpeg`，
`channels_list.json` → `application/json` 且带 `Access-Control-Allow-Origin: *`）。

#### 两个注意点

- **只暴露 `/etc/mumudvb/gw`，不碰 `/tmp`**。`/tmp/luci-sessions` 里是 LuCI 的
  会话文件，把 `/tmp` 整棵挂出去等于公开后台登录态。CGI 里对 `..` 直接 400。
- **`/tmp` 是 tmpfs，切片吃的是内存**。mumudvb 默认 10 秒一片，3 个高清台实测
  占 120MB；`hls_rotate_time=4` 后降到 50MB 左右。本包默认 4 秒 +
  `hls_rotate_count=3`（12 秒缓冲，比默认 2 片抗抖动）。

#### 切点必须落在关键帧上

mumudvb 只是把 PES 搬运进切片文件，不重编码，也不默认对齐关键帧。
`hls_rotate_iframe=0`（上游默认）时它在**任意位置**切开，新切片开头没有 IDR，
播放器只能从 P 帧开始解 —— 于是每个切点都花屏到下一个关键帧，表现为
「画面一直有马赛克」。本包默认打开 `hls_rotate_iframe=1`，并在补丁里
重写了 `hls_find_iframe()`：

- 优先看适配域的 `random_access_indicator`（MPEG-TS 层的随机接入标志，
  与编码格式无关）；
- 其次解析 PES 头，在 ES 数据里找 H.264 IDR NAL（含 FU-A 起始分片）；
- 连续三片都等不到关键帧时强制切开，避免播放列表卡死。

配套地，`#EXT-X-TARGETDURATION` 和 `#EXTINF` 用切片的**真实时长**，
不是写死的 `hls_rotate_time`，所以等关键帧导致切片变长时播放器不会算错时间轴。

`hls_rotate_time` 必须**大于流的 GOP**，否则一片里可能连一个关键帧都没有。
DTMB 的 HDTV 业务 GOP 通常 1~2 秒，所以默认取 4 秒。

#### iOS 的硬限制：AC3

香港 DTMB 这几个台的音频是 **AC3**。裸 TS 切片里的 AC3 没有 `CODECS` 声明，
iOS/iPadOS Safari 无法确认能否解码，常见表现是黑屏或无声。**这个服务端解决
不了**，只能转码（路由器算力不够）。

- iPhone/iPad：建议装 VLC / Infuse / nPlayer 之类，直接拉
  `http://<路由器IP>:4242/bysid/1`（HTTP TS 单播）
- PC / Android / 电视盒子：HLS 和 HTTP TS 都能用

不想用 HLS 就 `option hls '0'`，HTTP 单播已经能喂 VLC/Kodi/PotPlayer，还不落盘。

#### 要改端口

```sh
uci set uhttpd.mumudvb_hls.listen_http='0.0.0.0:9090'
uci commit uhttpd && /etc/init.d/uhttpd restart
```

界面上的链接固定按 8090 生成，改端口后需要同步改
`luci-app-mumudvb` 里的 `HLS_PORT`。

## 七、排错

| 现象 | 原因 / 处理 |
|---|---|
| 打包阶段 `[...]/*.apk] Error 99` | apk 的错误被钳到 99。看上一行有没有 `info field 'version' has invalid value`：`PKG_VERSION` 里出现了 `+` 等非法字符。本包已改为不设 `PKG_VERSION`，由 OpenWrt 推导 |
| 日志里 `curl: (22) ... 404`（git 源） | 设了 `PKG_MIRROR_HASH` 导致先去官方镜像探测。删掉该行即可 |
| `mumudvb` 起不来，日志 `cannot open /dev/dvb/adapter0` | 适配器序号填错，或 DVB 模块没加载 |
| 生成配置里没有 `freq` | LuCI 里频率是必填项，`uci show mumudvb` 确认 |
| LuCI 页面 403 / 空白 | 没装 `luci-base`，或没更新 luci feed |
| 界面还是英文 | 没装 `luci-i18n-mumudvb-zh-cn` |
| 提示 `ln: ... autoreconf` 失败 | 宿主机缺 autoconf/automake |
| 想用 CAM/SCAM 解扰 | 本包已 `--disable-cam-support/--disable-scam-support`：OpenWrt 源里没有 libdvben50221/libdvbcsa，需要自己再加包 |
| 多实例时第二路的 `4242/bysid/N` 打不开、但日志没有报错 | 两个实例都用了 4242。`mumudvb.c:1285` 不检查 bind 返回值，进程照跑只是单播失效。用 `port_http='4242 + %card*10'` 或各段写死不同端口；LuCI 设置页会红字提示 |
| 多实例时 `playlist.m3u8` 忽大忽小、频道列表来回跳 | 两个实例写同一个 `hls_storage_dir`。每个实例给一个子目录，然后按 `/card0/`、`/card1/` 前缀访问 |
| `/card0/1.m3u8` 404 但 `/1.m3u8` 正常 | `/var/etc/mumudvb/instances` 里没有 `card0`：这个实例没开 `hls`，或者服务还没重启过（表是每次 start 时写的） |

## 八、用 GitHub Actions 编译

不想在本地装工具链的话，仓库里带了一个只编这两个包的 workflow：
`.github/workflows/build-packages.yml`。

**触发方式**

- 仓库页面 Actions → Build packages → Run workflow（可改源码仓库 / 分支 / 目标配置）
- 或者改 `mumudvb/**`、`luci-app-mumudvb/**` 后推送，自动跑

**它做什么**

```
clone pbs05/ponwrt（默认 master）
  → 把本仓库作为 src-link feed 加进去
  → kconfig.pl 合并 configs/<target>.config + configs/release.config
  → make tools/install + toolchain/install
  → make package/mumudvb/compile + package/luci-app-mumudvb/compile
  → 三个 apk 上传成 artifact
```

用源码本身而不是官方 SDK，是为了 ABI 和依赖版本跟设备完全一致 ——
`apk add` 时不会因为 libc 版本或 abi 对不上被拒。

**耗时**

- 首次约 40 分钟（工具链占 30 分钟左右）
- 之后 3~5 分钟：`staging_dir/toolchain-*` 和 `build_dir/host` 走
  `actions/cache`，key 带源码 commit，PonWrt 更新后自动重建，命中时跳过工具链

**装到设备**

```sh
# artifact 里三个包，一起装（本地文件要 --allow-untrusted，因为没走官方签名）
apk add --allow-untrusted \
    mumudvb-*.apk luci-app-mumudvb-*.apk luci-i18n-mumudvb-zh-cn-*.apk
```

**两个实测发现**

- `luci.mk` 会用 uglify 压缩 `htdocs` 里的 JS（本包 34214 → 23845 字节）。
  所以设备上 `/www/luci-static/resources/view/mumudvb.js` 比源码小是正常的。
- 包安装时，如果 `/etc/config/mumudvb` 已经存在且内容不同，apk 会保留现有文件，
  把包里的存成 `mumudvb.apk-new`。想用包里的默认配置就
  `mv /etc/config/mumudvb.apk-new /etc/config/mumudvb`。

