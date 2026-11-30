'use strict';
'require view';
'require form';
'require fs';
'require uci';
'require ui';

/*
 * MuMuDVB 设置页
 *
 * 本页只维护 UCI（/etc/config/mumudvb），真正的 mumudvb 配置文件由
 * /etc/init.d/mumudvb 在启动/重载时生成。
 * UCI 选项名与 mumudvb 配置指令同名，因此这里是 1:1 透传，
 * 想要 mumudvb 的完整能力（模板、逐频道 PID 等）请用"配置文件"页面。
 *
 * 注意：这里刻意不在 onclick 里做异步 UI（弹窗/拉日志）。
 * LuCI 的 ui.createHandlerFn 会先把按钮 disabled + spinning，等 promise
 * settle 才恢复；一旦 promise 抛错或挂住，按钮就永久灰掉，看起来就是
 * "点了没反应"。所以状态信息放到独立的 view/mumudvb_status.js 页面上。
 */

var STATUS_PAGE = 'admin/services/mumudvb/status';

/* HLS 网关端口，和 /etc/uci-defaults/95-mumudvb-hls 里的 listen_http 对应 */
var HLS_PORT = '8090';

function urlFor(port, path) {
	return 'http://' + window.location.hostname + (port ? ':' + port : '') + path;
}

/* UCI 布尔值可能是 1/on/yes/true/enabled，别只认 '1' */
function isOn(v) {
	return v === '1' || v === 'on' || v === 'yes' || v === 'true' || v === 'enabled';
}

/*
 * 求值 mumudvb 的端口表达式。
 *
 * port_http 不一定是数字：mumudvb 用 string_comput()（mumudvb.c:800）把
 * %card / %tuner / %server 替换掉之后，按 + 和 * 求值，所以可以写
 * "4242 + %card*10" 让每个实例自动错开端口。
 *
 * 这里手写一遍同样的求值，而不是用 Function()：
 *   1) 不用 eval 类构造器，省得踩 CSP；
 *   2) mumudvb 本身也只支持 + 和 *（string_comput/string_mult 递归下降），
 *      语法完全对得上，不需要通用表达式引擎。
 *
 * 算不出来返回 null，调用方退回默认 4242。
 */
function evalPort(expr, card, tuner) {
	var s = (expr == null || expr === '') ? '4242' : String(expr);

	s = s.replace(/%card/g, String(card))
	     .replace(/%tuner/g, String(tuner))
	     .replace(/%server/g, '0')
	     .replace(/\s+/g, '');

	if (!/^[0-9+*]+$/.test(s))
		return null;

	var total = 0;
	var terms = s.split('+');

	for (var i = 0; i < terms.length; i++) {
		if (!terms[i].length)
			return null;

		var factors = terms[i].split('*');
		var prod = 1;

		for (var j = 0; j < factors.length; j++) {
			if (!/^\d+$/.test(factors[j]))
				return null;
			prod *= parseInt(factors[j], 10);
		}

		total += prod;
	}

	return (total > 0 && total < 65536) ? total : null;
}

/* 某个 tuner 段实际监听的 HTTP 端口（算不出来就按 mumudvb 的默认 4242） */
function httpPortOf(cfg) {
	var card = uci.get('mumudvb', cfg, 'card') || '0';
	var tuner = uci.get('mumudvb', cfg, 'tuner') || '0';
	var p = evalPort(uci.get('mumudvb', cfg, 'port_http'), card, tuner);

	return (p == null) ? 4242 : p;
}

/* navigator.clipboard 只在安全上下文可用，而 LuCI 一般跑在 http://<ip>，
   所以必须有 execCommand 这条回退路径，否则按钮在 http 下完全没反应 */
function copyText(text) {
	if (window.isSecureContext && window.navigator.clipboard) {
		window.navigator.clipboard.writeText(text).catch(function () {});
	}
	else {
		var ta = document.createElement('textarea');
		ta.value = text;
		ta.style.position = 'fixed';
		ta.style.left = '-9999px';
		document.body.appendChild(ta);
		ta.select();
		try { document.execCommand('copy'); } catch (e) {}
		document.body.removeChild(ta);
	}

	ui.addNotification(null, E('p', {}, _('Copied: %s').format(text)), 'info');
}

/* 带超时的 fetch + JSON。不套超时的话，服务没起时这个请求会挂很久 */
function fetchJSON(url, ms) {
	return new Promise(function (resolve, reject) {
		var ctl = null, timer;

		if (typeof AbortController !== 'undefined') {
			ctl = new AbortController();
			timer = window.setTimeout(function () { ctl.abort(); }, ms);
		}
		else {
			timer = window.setTimeout(function () { reject(new Error('timeout')); }, ms);
		}

		window.fetch(url, ctl ? { signal: ctl.signal, cache: 'no-store' } : { cache: 'no-store' })
			.then(function (r) {
				if (!r.ok) throw new Error('HTTP ' + r.status);
				return r.json();
			})
			.then(function (j) { window.clearTimeout(timer); resolve(j); })
			.catch(function (e) { window.clearTimeout(timer); reject(e); });
	});
}

function restartService() {
	return fs.exec('/etc/init.d/mumudvb', [ 'restart' ]).then(function (res) {
		var code = (res && res.code != null) ? res.code : -1;

		if (code === 0) {
			ui.addNotification(null, E('p', {}, _('MuMuDVB restarted.')));
		}
		else {
			var msg = String((res && res.stderr) || '').trim();
			ui.addNotification(null, E('p', {},
				_('Restart failed (code %d).').format(code) + (msg ? ' ' + msg : '')));
		}
	}).catch(function (err) {
		ui.addNotification(null, E('p', {}, _('Restart failed: %s').format(err)));
	});
}

/* autoconf_ip4 模板只在自动配置时参与计算。autoconfiguration=none 的实例用
   new_channel + ip= 把地址写死在 /etc/mumudvb/<段名>.conf 里，模板写什么都
   不影响输出；选项缺省时按 full 处理（和 init 脚本里的 ui_default 一致）。 */
function usesAutoconf(cfg) {
	return uci.get('mumudvb', cfg, 'autoconfiguration') !== 'none';
}

/*
 * 多实例冲突检测
 * --------------
 * 每个启用的 tuner 段 = 一个独立的 mumudvb 进程，但下面三项是"每一路都要
 * 独占一份"的资源，默认值又完全一样，所以多开必然撞：
 *
 *   port_http        都听 4242 -> 第二个 bind 失败。源码在 unicast_http.c:404
 *                    只打一条 MSG_WARN 就返回 -1，而 mumudvb.c:1285 不检查
 *                    返回值：进程不崩、组播和 HLS 照常，只有 4242 单播静默
 *                    失效，极难排查
 *   hls_storage_dir  都写 /tmp/hls -> playlist.m3u8 互相覆盖，切片名是
 *                    <service_id>_<时间戳>.ts，sid 相同直接撞
 *   autoconf_ip4     默认模板带 %card，非 DVB 源的 card 都是 0 -> 两个实例
 *                    把不同频道发到同一批组播地址。只对自动配置的实例成立：
 *                    autoconf=none 时地址来自配置里的 ip=，模板不参与
 *
 * 这里只检测和提示，不偷偷改配置。端口和 HLS 目录是纯本地资源，可以一键
 * 错开；组播地址影响下游播放器（可能已经写死在别处），只报告不动手。
 */
function tunerInfo(t) {
	var cfg = t['.name'];
	var card = uci.get('mumudvb', cfg, 'card') || '0';
	var tuner = uci.get('mumudvb', cfg, 'tuner') || '0';
	var unicast = isOn(uci.get('mumudvb', cfg, 'unicast'));
	var hls = isOn(uci.get('mumudvb', cfg, 'hls'));

	return {
		cfg: cfg,
		label: uci.get('mumudvb', cfg, 'name') || cfg,
		enabled: uci.get('mumudvb', cfg, 'enabled') !== '0',
		unicast: unicast,
		port: unicast ? evalPort(uci.get('mumudvb', cfg, 'port_http'), card, tuner) : null,
		hls: hls,
		dir: hls ? (uci.get('mumudvb', cfg, 'hls_storage_dir') || '/tmp/hls') : null,
		/* %number 是每个频道的编号，冲突与否只看前缀，所以保留原样。
		   组播关掉的实例不参与这项比较，否则会误报。
		   autoconfiguration=none 的实例也不参与：它们的地址是在
		   /etc/mumudvb/<段名>.conf 里用 ip= 写死的，模板根本没用上，而
		   非 DVB 源的 card 又只能是 0，两边一比必然"冲突"，纯属假警报
		   （真正撞地址的话，两台实例的 ip= 会撞，那种事模板这边看不出来）。 */
		net: (mcastOn(cfg) && usesAutoconf(cfg))
			? (uci.get('mumudvb', cfg, 'autoconf_ip4') || '239.100.%card.%number')
				.replace(/%card/g, card)
				.replace(/%server/g, '0')
			: null
	};
}

function findConflicts(list) {
	var issues = [];
	var ports = {}, dirs = {}, nets = {};

	list.forEach(function (it) {
		if (!it.enabled)
			return;

		if (it.port != null) {
			if (ports[it.port] != null)
				issues.push({ kind: 'port', value: String(it.port), a: ports[it.port], b: it.label });
			else
				ports[it.port] = it.label;
		}

		if (it.dir) {
			if (dirs[it.dir] != null)
				issues.push({ kind: 'dir', value: it.dir, a: dirs[it.dir], b: it.label });
			else
				dirs[it.dir] = it.label;
		}

		if (it.net) {
			if (nets[it.net] != null)
				issues.push({ kind: 'net', value: it.net, a: nets[it.net], b: it.label });
			else
				nets[it.net] = it.label;
		}
	});

	return issues;
}

/* 把端口 / HLS 目录错开。只动冲突涉及的两类，组播地址不碰。 */
function applyFixes(list, issues) {
	var kinds = {};
	issues.forEach(function (x) { kinds[x.kind] = true; });

	var changed = 0;
	var nextPort = 4242;
	var seenPort = {}, seenDir = {};

	/*
	 * 目录冲突时统一落到 <基准目录>/<段名>。
	 * 基准目录取第一个 HLS 实例目录的父级：
	 *   "/tmp/hls/card0" + 段名 card0  ->  "/tmp/hls"
	 *   "/tmp/hls"                      ->  "/tmp/hls"
	 * 直接用 <原目录>/<段名> 会得到 "/tmp/hls/card0/card1" 这种没必要的嵌套。
	 */
	var baseDir = '';
	if (kinds.dir) {
		var firstHls = list.filter(function (x) { return x.enabled && x.hls; })[0];

		if (firstHls) {
			var d = String(firstHls.dir).replace(/\/+$/, '');
			var seg = firstHls.cfg;

			baseDir = (d === seg || d.slice(-(seg.length + 1)) === '/' + seg)
				? (d.slice(0, -(seg.length + 1)) || '/')
				: d;
		}
	}

	list.forEach(function (it) {
		if (!it.enabled)
			return;

		if (kinds.port && it.unicast) {
			/* 从 4242 起按 10 递增：和 README 里推荐的
			   "4242 + %card*10" 同一个节奏，好记，中间也留了空档。
			   求值后本来就落在正确位置的实例不动，表达式得以保留。 */
			while (seenPort[nextPort] || nextPort >= 65536)
				nextPort += 10;

			if (it.port !== nextPort) {
				uci.set('mumudvb', it.cfg, 'port_http', String(nextPort));
				changed++;
			}

			seenPort[nextPort] = true;
			nextPort += 10;
		}

		if (kinds.dir && it.hls) {
			var dir = it.dir;

			if (seenDir[dir] && baseDir)
				dir = baseDir.replace(/\/+$/, '') + '/' + it.cfg;

			if (dir !== it.dir) {
				uci.set('mumudvb', it.cfg, 'hls_storage_dir', dir);
				changed++;
			}

			seenDir[dir] = true;
		}
	});

	if (!changed) {
		ui.addNotification(null, E('p', {},
			_('Nothing was changed — only multicast addresses still conflict, and those must be fixed by hand.')));
		return;
	}

	return uci.save()
		.then(function () { return uci.apply(); })
		.then(function () {
			ui.addNotification(null, E('p', {},
				_('Updated %d setting(s). The page will reload.').format(changed)));

			/* 必须重载：表单里还是旧值，不刷新的话下次"保存并应用"
			   会把刚写进去的修正又盖回去 */
			window.setTimeout(function () { window.location.reload(); }, 1200);
		})
		.catch(function (err) {
			ui.addNotification(null, E('p', {}, _('Save failed: %s').format(err)));
		});
}

function sectionConflicts(tuners) {
	if (!tuners || !tuners.length)
		return null;

	var list = tuners.map(tunerInfo);
	var issues = findConflicts(list);

	if (!issues.length)
		return null;

	var sec = E('div', {
		'class': 'cbi-section',
		'style': 'border-inline-start:4px solid #c00;padding-inline-start:12px'
	}, [
		E('h3', { 'style': 'color:#c00;margin-top:0' }, _('Configuration conflicts')),
		E('p', { 'class': 'cbi-value-description' },
			_('Every enabled tuner runs as its own mumudvb process, but these settings are shared. Duplicates fail silently, so they have to be unique per instance.'))
	]);

	var ul = E('ul', { 'style': 'color:#c00;margin:.5rem 0 .75rem 1.1rem;padding:0' });

	issues.forEach(function (it) {
		var text;

		if (it.kind === 'port')
			text = _('HTTP port %s is used by both "%s" and "%s" — the second one cannot bind, and its /bysid/ links silently stop working.')
				.format(it.value, it.a, it.b);
		else if (it.kind === 'dir')
			text = _('HLS directory %s is shared by "%s" and "%s" — their playlist.m3u8 and same-SID chunks overwrite each other.')
				.format(it.value, it.a, it.b);
		else
			text = _('Multicast template %s is shared by "%s" and "%s" — different channels get the same group addresses.')
				.format(it.value, it.a, it.b);

		ul.appendChild(E('li', { 'style': 'list-style:disc' }, text));
	});

	sec.appendChild(ul);

	sec.appendChild(E('button', {
		'type': 'button',
		'class': 'btn cbi-button cbi-button-apply',
		'style': 'flex:0 0 auto;width:auto',
		'click': function (ev) {
			ev.preventDefault();
			ev.stopPropagation();
			/* 不用 createHandlerFn：它会把按钮 disabled + spinning 直到
			   promise settle，一旦出错看起来就是"点了没反应" */
			return applyFixes(list, issues);
		}
	}, _('Fix ports and HLS directories')));

	sec.appendChild(E('p', { 'class': 'cbi-value-description' },
		_('The button only reassigns ports and HLS directories. Multicast addresses are left alone — change autoconf_ip4 yourself if the warning above mentions them.')));

	return sec;
}

/* 组播是否开启。
 * UCI 里没写这两项时按 mumudvb 的内置默认：IPv4 开、IPv6 关（multicast.c:45），
 * 所以不能直接 isOn(undefined)，那会误判成"关闭"。 */
function mcastOn(cfg) {
	var v4 = uci.get('mumudvb', cfg, 'multicast_ipv4');
	var v6 = uci.get('mumudvb', cfg, 'multicast_ipv6');

	if (v4 === undefined || v4 === null)
		v4 = '1';

	return isOn(v4) || isOn(v6);
}

/*
 * 「输出地址」卡片：三种输出各一行，纯静态推算，不等服务起来。
 * 每个启用的 tuner 一块，因为单播端口、HLS 目录、组播模板都是按段独立的。
 *
 * 刻意不用 cbi-section-node 装这一块：部分主题里它是
 * display:flex; flex-direction:column（argon），子元素会被 stretch 拉满整行。
 */
function linksBlock(tuner) {
	var cfg = tuner['.name'];
	/* 端口可能是 "4242 + %card*10" 这种表达式，必须求值后再拼 URL，
	   否则链接里会原样带出 %card */
	var uport = httpPortOf(cfg);
	var uOn = isOn(uci.get('mumudvb', cfg, 'unicast'));
	var hOn = isOn(uci.get('mumudvb', cfg, 'hls'));
	var mOn = mcastOn(cfg);

	var maddr = 'udp://@' +
		(uci.get('mumudvb', cfg, 'autoconf_ip4') || '239.100.%card.%number') + ':' +
		(uci.get('mumudvb', cfg, 'common_port') || '1234');

	function line(kind, desc, url, enabled, noLink) {
		var td = E('td', { 'class': 'td' });

		if (enabled) {
			/* 组播地址里带 %card / %number 模板，塞进 href 会被当成百分号编码，
			   所以只给文本，复制按钮照旧 */
			if (noLink)
				td.appendChild(E('code', { 'style': 'font-size:12px' }, url));
			else
				td.appendChild(E('a', { 'href': url, 'target': '_blank', 'rel': 'noopener' }, url));

			td.appendChild(E('button', {
				'type': 'button',
				'class': 'btn cbi-button',
				'style': 'margin-inline-start:.5rem;flex:0 0 auto;width:auto',
				'click': function (ev) {
					ev.preventDefault();
					ev.stopPropagation();
					copyText(url);
				}
			}, _('Copy')));
		}
		else {
			td.appendChild(E('span', { 'style': 'opacity:.55' }, url));
			td.appendChild(E('span', { 'style': 'opacity:.55;margin-inline-start:.5rem' },
				_('not enabled')));
		}

		return E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td', 'style': 'white-space:nowrap' }, kind),
			E('td', { 'class': 'td' }, desc),
			td
		]);
	}

	return E('table', { 'class': 'table' }, [
		E('tr', { 'class': 'tr table-titles' }, [
			E('th', { 'class': 'th' }, _('Type')),
			E('th', { 'class': 'th' }, _('What it is')),
			E('th', { 'class': 'th' }, _('Address'))
		]),
		line(_('Multicast'), _('One group per channel, built from the address template in this tuner.'),
			maddr, mOn, true),
		line(_('HTTP unicast'), _('Raw TS per channel, lowest latency, no disk use.'),
			urlFor(uport, '/playlist.m3u'), uOn),
		line(_('HLS'), _('Segment based, works in browsers; served by the gateway on port %s.').format(HLS_PORT) + ' ' +
			_('iOS Safari may refuse streams whose audio is AC3 — use the HTTP unicast URL there instead.'),
			urlFor(HLS_PORT, '/' + cfg + '/playlist.m3u8'), hOn)
	]);
}

function sectionLinks(tuners) {
	var sec = E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('Output addresses')) ]);

	if (!tuners || !tuners.length) {
		sec.appendChild(E('p', { 'class': 'cbi-value-description' }, _('Add a tuner first.')));
		return sec;
	}

	tuners.forEach(function (t) {
		if (tuners.length > 1)
			sec.appendChild(E('h4', { 'style': 'margin:16px 0 4px' },
				uci.get('mumudvb', t['.name'], 'name') || t['.name']));

		sec.appendChild(linksBlock(t));
	});

	sec.appendChild(E('p', { 'class': 'cbi-value-description' },
		_('Every tuner controls its own outputs. Turn off "Multicast output" in a tuner to stop multicast for that stream only.')));

	return sec;
}

/*
 * 「频道与链接」卡片：从每个实例自己的 4242 取 channels_list.json。
 * 那边带 Access-Control-Allow-Origin: *，所以浏览器跨端口也能直接读。
 * 多实例时每路的端口不同，必须按实例分别取。
 *
 * 组播 / 单播 / HLS 各列按该实例自己的开关显示，关掉的那一列写 "off"，
 * 这样一眼能看出某一路到底在往哪儿发。
 */
function channelsBlock(tuner, showTitle) {
	var cfg = tuner['.name'];
	var uport = httpPortOf(cfg);
	var uOn = isOn(uci.get('mumudvb', cfg, 'unicast'));
	var hOn = isOn(uci.get('mumudvb', cfg, 'hls'));
	var mOn = mcastOn(cfg);

	var box = E('div', {});

	if (showTitle)
		box.appendChild(E('h4', { 'style': 'margin:16px 0 4px' },
			uci.get('mumudvb', cfg, 'name') || cfg));

	var body = E('div', {});
	box.appendChild(body);
	body.appendChild(E('p', { 'class': 'cbi-value-description' }, _('Reading channels…')));

	if (!uOn) {
		body.innerHTML = '';
		body.appendChild(E('p', { 'class': 'cbi-value-description' },
			_('HTTP unicast is off for this tuner, so its channel list cannot be read from here. HLS still works if enabled.')));
		return box;
	}

	fetchJSON(urlFor(uport, '/channels_list.json'), 2500).then(function (list) {
		body.innerHTML = '';

		if (!Array.isArray(list) || !list.length) {
			body.appendChild(E('p', { 'class': 'cbi-value-description' }, _('No channel discovered yet.')));
			return;
		}

		var rows = [
			E('tr', { 'class': 'tr table-titles' }, [
				E('th', { 'class': 'th' }, '#'),
				E('th', { 'class': 'th' }, _('Name')),
				E('th', { 'class': 'th' }, _('SID')),
				E('th', { 'class': 'th' }, _('Multicast')),
				E('th', { 'class': 'th' }, _('HTTP TS')),
				E('th', { 'class': 'th' }, _('HLS'))
			])
		];

		list.forEach(function (c) {
			var sid = c.service_id;

			rows.push(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td' }, String(c.number)),
				E('td', { 'class': 'td' }, c.name + (c.is_up ? '' : ' ' + _('(not ready)'))),
				E('td', { 'class': 'td' }, String(sid)),
				E('td', { 'class': 'td' }, mOn
					? (c.ip_multicast + ':' + c.port_multicast)
					: E('span', { 'style': 'opacity:.55' }, _('off'))),
				E('td', { 'class': 'td' }, E('a', {
					'href': urlFor(uport, '/bysid/' + sid), 'target': '_blank', 'rel': 'noopener'
				}, '/bysid/' + sid)),
				E('td', { 'class': 'td' }, hOn
					? E('a', {
						'href': urlFor(HLS_PORT, '/' + cfg + '/' + sid + '.m3u8'),
						'target': '_blank', 'rel': 'noopener'
					}, sid + '.m3u8')
					: E('span', { 'style': 'opacity:.55' }, _('off')))
			]));
		});

		body.appendChild(E('table', { 'class': 'table' }, rows));
	}).catch(function () {
		body.innerHTML = '';
		body.appendChild(E('p', { 'class': 'cbi-value-description' },
			_('Cannot read the channel list — the service is not running, or its HTTP port is not %s.').format(uport)));
	});

	return box;
}

function sectionChannels(tuners) {
	var sec = E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('Channels and links')) ]);

	if (!tuners || !tuners.length) {
		sec.appendChild(E('p', { 'class': 'cbi-value-description' }, _('Add a tuner first.')));
		return sec;
	}

	if (tuners.length === 1)
		sec.appendChild(channelsBlock(tuners[0], false));
	else
		tuners.forEach(function (t) { sec.appendChild(channelsBlock(t, true)); });

	return sec;
}

return view.extend({
	load: function () {
		return uci.load('mumudvb');
	},

	render: function () {
		var m, s, o;

		m = new form.Map('mumudvb', _('MuMuDVB'),
			_('Streams a DVB/ATSC transponder to the LAN as multicast, HTTP unicast TS or HLS.') + ' ' +
			_('The real configuration file is generated from this page on every service start.'));

		/* ------------------------------------------------------------------ */
		/* 全局                                                               */
		/* ------------------------------------------------------------------ */
		s = m.section(form.NamedSection, 'main', 'mumudvb', _('General'));

		o = s.option(form.Flag, 'enabled', _('Enable MuMuDVB'),
			_('Master switch. When disabled no instance is started at all.'));
		o.default = '0';
		o.rmempty = false;

		o = s.option(form.Flag, 'custom', _('Use a custom configuration file'),
			_('Ignore all tuner sections below and start a single instance with the given file.') + ' ' +
			_('The file can be edited on the configuration page.'));
		o.default = '0';
		o.rmempty = false;

		o = s.option(form.Value, 'custom_file', _('Configuration file path'));
		o.default = '/etc/mumudvb/mumudvb.conf';
		o.datatype = 'string';
		o.depends('custom', '1');
		o.rmempty = false;

		o = s.option(form.Button, '_status', _('Service'));
		o.inputtitle = _('Status and log');
		o.inputstyle = 'action';
		o.onclick = function () {
			/* 直接跳转到独立的状态页：不涉及异步 UI，
			   不会出现按钮被 disabled 后卡住的情况 */
			window.location.href = L.url(STATUS_PAGE);
			return Promise.resolve();
		};

		o = s.option(form.Button, '_restart', _('Control'));
		o.inputtitle = _('Restart now');
		o.inputstyle = 'apply';
		o.onclick = function () {
			return restartService();
		};

		/* ------------------------------------------------------------------ */
		/* 调谐器                                                             */
		/* ------------------------------------------------------------------ */
		s = m.section(form.GridSection, 'tuner', _('Tuners'),
			_('One entry per DVB frontend. Each entry starts one mumudvb process.') + ' ' +
			_('Click Edit to change the detailed parameters.'));
		s.anonymous = true;
		s.addremove = true;
		s.sortable = true;
		s.addbtntitle = _('Add tuner');
		s.modaltitle = _('Tuner settings');

		/* --- 表格列 --- */
		o = s.option(form.Value, 'name', _('Name'));
		o.placeholder = 'DVB-T 474';
		o.rmempty = false;

		o = s.option(form.Flag, 'enabled', _('Enabled'));
		o.default = '1';
		o.rmempty = false;

		/*
		 * 输入源。mumudvb 内部按 read_file_path > source_addr > DVB 卡 的顺序
		 * 挑输入，这里显式选类型，gen_config 只生成对应那一组参数。
		 */
		o = s.option(form.ListValue, 'src_type', _('Input source'));
		o.value('dvb', _('DVB card'));
		o.value('udp', _('UDP (raw TS)'));
		o.value('rtp', _('RTP (MPEG-TS over RTP)'));
		o.value('http', _('HTTP/HTTPS'));
		o.value('file', _('File or fifo'));
		o.default = 'dvb';
		o.rmempty = false;

		o = s.option(form.ListValue, 'delivery_system', _('Delivery system'));
		o.value('DVBT', _('DVB-T (terrestrial)'));
		o.value('DVBT2', _('DVB-T2 (terrestrial)'));
		o.value('DVBC_ANNEX_AC', _('DVB-C (cable)'));
		o.value('DVBS', _('DVB-S (satellite)'));
		o.value('DVBS2', _('DVB-S2 (satellite)'));
		o.value('ATSC', _('ATSC (North America)'));
		o.default = 'DVBT';
		o.depends('src_type', 'dvb');

		o = s.option(form.Value, 'freq', _('Frequency'),
			_('Terrestrial/cable: MHz (474) or Hz (474000000). Satellite: MHz (11987).'));
		o.placeholder = '474';
		o.datatype = 'string';
		o.rmempty = false;
		o.depends('src_type', 'dvb');

		/* --- 模态框里的详细参数 --- */
		/* --- 输入源参数（按 src_type 显隐） --- */

		o = s.option(form.Value, 'source_addr', _('Source address'),
			_('Multicast group is joined automatically; 0.0.0.0 listens on all IPv4 addresses, :: for IPv6.'));
		o.placeholder = '239.1.2.3';
		o.datatype = 'string';
		o.depends('src_type', 'udp');
		o.depends('src_type', 'rtp');
		o.modalonly = true;

		o = s.option(form.Value, 'source_port', _('Source port'));
		o.placeholder = '5000';
		o.datatype = 'port';
		o.depends('src_type', 'udp');
		o.depends('src_type', 'rtp');
		o.modalonly = true;

		o = s.option(form.Value, 'source_url', _('Source URL'),
			_('Must be a raw MPEG-TS stream, not HLS/m3u8.'));
		o.placeholder = 'http://example.com/stream.ts';
		o.datatype = 'string';
		o.depends('src_type', 'http');
		o.modalonly = true;

		o = s.option(form.Value, 'source_file', _('Source file'),
			_('Absolute path to a .ts file or an existing fifo.'));
		o.placeholder = '/tmp/test.ts';
		o.datatype = 'string';
		o.depends('src_type', 'file');
		o.modalonly = true;

		/* --- DVB 参数 --- */

		o = s.option(form.Value, 'card', _('Adapter index'),
			_('Corresponds to /dev/dvb/adapterN.'));
		o.default = '0';
		o.datatype = 'uinteger';
		o.modalonly = true;
		o.depends('src_type', 'dvb');

		o = s.option(form.Value, 'tuner', _('Frontend index'),
			_('Only needed for cards with more than one frontend.'));
		o.default = '0';
		o.datatype = 'uinteger';
		o.modalonly = true;
		o.depends('src_type', 'dvb');

		o = s.option(form.ListValue, 'autoconfiguration', _('Autoconfiguration'),
			_('"full" discovers every service of the transponder and follows PID changes.') + ' ' +
			_('With "none" you define the channels yourself in the configuration file (new_channel, ip, port, pids). In that case the pids list must also contain the PMT PID of the program (the one the PAT points to) — only PID 0..20 is forwarded unconditionally, so without the PMT the receiver gets PAT/SDT/EIT but no program information and cannot identify the stream.'));
		o.value('full', _('full (recommended)'));
		o.value('none', _('none (manual channels)'));
		o.default = 'full';
		o.modalonly = true;

		/*
		 * 组播输出开关，按 tuner 独立。
		 *
		 * mumudvb 的 multi_p.multicast 恒为 1 —— 源码里没有对应的配置项，
		 * 真正决定要不要建组播 socket 的是 mumudvb_channels.c:400 的
		 * `multi_p->multicast && multi_p->multicast_ipv4`。所以把这两项都关掉
		 * 就是彻底不发组播，只留单播 / HLS。
		 * 默认值与上游一致：IPv4 开、IPv6 关（multicast.c:45）。
		 */
		o = s.option(form.Flag, 'multicast_ipv4', _('Multicast output (IPv4)'),
			_('Turn this off when this tuner should only serve HTTP unicast or HLS.'));
		o.default = '1';
		o.rmempty = false;
		o.modalonly = true;

		o = s.option(form.Flag, 'multicast_ipv6', _('Multicast output (IPv6)'));
		o.default = '0';
		o.rmempty = false;
		o.modalonly = true;

		o = s.option(form.Value, 'autoconf_ip4', _('Multicast address template'),
			_('e.g. 239.100.%card.%number — %number is the channel number, %card the adapter.'));
		o.default = '239.100.%card.%number';
		o.depends('multicast_ipv4', '1');
		o.modalonly = true;

		o = s.option(form.Value, 'autoconf_name_template', _('Channel name template'),
			_('e.g. %number-%name'));
		o.datatype = 'string';
		o.modalonly = true;

		o = s.option(form.Value, 'autoconf_sid_list_ignore', _('Ignore service IDs'),
			_('Space separated list of SIDs to skip.'));
		o.modalonly = true;

		/* DVB-T / DVB-T2 */
		o = s.option(form.ListValue, 'bandwidth', _('Bandwidth'));
		o.value('8MHz', '8 MHz');
		o.value('7MHz', '7 MHz');
		o.value('6MHz', '6 MHz');
		o.value('5MHz', '5 MHz');
		o.value('10MHz', '10 MHz');
		o.default = '8MHz';
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBT' });
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBT2' });
		o.modalonly = true;

		o = s.option(form.ListValue, 'trans_mode', _('Transmission mode'));
		o.value('auto', _('auto'));
		o.value('2k', '2k');
		o.value('8k', '8k');
		o.value('4k', '4k');
		o.value('16k', '16k');
		o.value('32k', '32k');
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBT' });
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBT2' });
		o.modalonly = true;

		o = s.option(form.ListValue, 'guardinterval', _('Guard interval'));
		o.value('auto', _('auto'));
		o.value('1/32', '1/32');
		o.value('1/16', '1/16');
		o.value('1/8', '1/8');
		o.value('1/4', '1/4');
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBT' });
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBT2' });
		o.modalonly = true;

		/* 有线 / 卫星共用 */
		o = s.option(form.Value, 'srate', _('Symbol rate'),
			_('Cable and satellite only, in kSym/s (e.g. 6875 or 27500).'));
		o.datatype = 'uinteger';
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBC_ANNEX_AC' });
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBS' });
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBS2' });
		o.modalonly = true;

		o = s.option(form.ListValue, 'modulation', _('Modulation'));
		o.value('QAM64', 'QAM64');
		o.value('QAM128', 'QAM128');
		o.value('QAM256', 'QAM256');
		o.value('QAMAUTO', _('QAM auto'));
		o.value('QPSK', 'QPSK');
		o.value('8PSK', '8PSK');
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBC_ANNEX_AC' });
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBS2' });
		o.modalonly = true;

		/* 卫星 */
		o = s.option(form.ListValue, 'pol', _('Polarisation'));
		o.value('h', _('horizontal'));
		o.value('v', _('vertical'));
		o.value('l', _('left circular'));
		o.value('r', _('right circular'));
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBS' });
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBS2' });
		o.modalonly = true;

		o = s.option(form.Value, 'sat_number', _('DiSEqC satellite number'),
			_('0 = no DiSEqC, 1..4 = Position/Option A..B'));
		o.datatype = 'range(0,4)';
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBS' });
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBS2' });
		o.modalonly = true;

		o = s.option(form.ListValue, 'lnb_type', _('LNB type'));
		o.value('universal', _('universal (9750/10600)'));
		o.value('standard', _('standard (single LO)'));
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBS' });
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBS2' });
		o.modalonly = true;

		o = s.option(form.Value, 'lnb_lof_low', _('LNB low LO'),
			_('MHz, universal LNB only, default 9750.'));
		o.datatype = 'uinteger';
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBS' });
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBS2' });
		o.modalonly = true;

		o = s.option(form.Value, 'lnb_lof_high', _('LNB high LO'),
			_('MHz, universal LNB only, default 10600.'));
		o.datatype = 'uinteger';
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBS' });
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBS2' });
		o.modalonly = true;

		o = s.option(form.ListValue, 'switch_type', _('Switch type'));
		o.value('C', _('Committed'));
		o.value('U', _('Uncommitted'));
		o.value('B', _('Both'));
		o.value('N', _('Unicable'));
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBS' });
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBS2' });
		o.modalonly = true;

		o = s.option(form.Value, 'switch_input', _('Switch input'),
			_('0..31, overrides the DiSEqC satellite number.'));
		o.datatype = 'range(0,31)';
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBS' });
		o.depends({ 'src_type': 'dvb', 'delivery_system': 'DVBS2' });
		o.modalonly = true;

		/* 网络输出 */
		o = s.option(form.Flag, 'unicast', _('HTTP unicast'),
			_('Serves every channel as an HTTP TS stream plus a playlist and a status page.'));
		o.modalonly = true;

		/*
		 * 端口允许表达式：mumudvb 支持 "%card/%tuner/%server + *"，多实例时
		 * "4242 + %card*10" 就能自动错开。datatype 不能写 'port'，否则表达式
		 * 直接被拒，所以改成 string + 自定义 validate。
		 */
		o = s.option(form.Value, 'port_http', _('HTTP port'),
			_('Default 4242. / is the index page, /playlist.m3u the playlist, /bynumber/1 the first channel.') + ' ' +
			_('When several tuners are enabled, give each one its own port. Expressions are allowed too, e.g. "4242 + %card*10".'));
		o.default = '4242';
		o.datatype = 'string';
		o.validate = function (section_id, value) {
			if (value == null || value === '')
				return true;

			var probe = String(value)
				.replace(/%card/g, '0')
				.replace(/%tuner/g, '0')
				.replace(/%server/g, '0');

			return (evalPort(probe, 0, 0) != null) ? true
				: _('Enter a port between 1 and 65535, or an expression such as "4242 + %card*10".');
		};
		o.depends('unicast', '1');
		o.modalonly = true;

		o = s.option(form.Value, 'common_port', _('Multicast port'));
		o.default = '1234';
		o.datatype = 'port';
		o.depends('multicast_ipv4', '1');
		o.depends('multicast_ipv6', '1');
		o.modalonly = true;

		o = s.option(form.Value, 'multicast_ttl', _('Multicast TTL'),
			_('1 = local network only.'));
		o.default = '2';
		o.datatype = 'range(1,255)';
		o.depends('multicast_ipv4', '1');
		o.depends('multicast_ipv6', '1');
		o.modalonly = true;

		o = s.option(form.Value, 'multicast_iface4', _('Multicast interface'),
			_('Interface to send multicast on, e.g. br-lan. Empty = system default.'));
		o.depends('multicast_ipv4', '1');
		o.depends('multicast_ipv6', '1');
		o.modalonly = true;

		o = s.option(form.Flag, 'rtp_header', _('RTP headers (multicast only)'));
		o.depends('multicast_ipv4', '1');
		o.depends('multicast_ipv6', '1');
		o.modalonly = true;

		o = s.option(form.Flag, 'sap', _('SAP announcements'),
			_('Lets VLC and set-top boxes discover the streams automatically.'));
		o.depends('multicast_ipv4', '1');
		o.depends('multicast_ipv6', '1');
		o.modalonly = true;

		o = s.option(form.Value, 'sap_default_group', _('SAP playlist group'));
		o.depends('sap', '1');
		o.modalonly = true;

		o = s.option(form.Flag, 'hls', _('HLS output'),
			_('Writes HLS chunks to disk so a web server can serve them.') + ' ' +
			_('mumudvb itself does not expose .m3u8/.ts over its own HTTP port; this package adds a dedicated uhttpd instance on port 8090 for it.'));
		o.modalonly = true;

		o = s.option(form.Value, 'hls_storage_dir', _('HLS directory'),
			_('Chunks are written here and served by the gateway on port %s under the section name. Every HLS instance needs its own directory, otherwise their playlists and same-SID chunks overwrite each other.').format(HLS_PORT));
		o.placeholder = '/tmp/hls';
		o.depends('hls', '1');
		o.modalonly = true;

		o = s.option(form.ListValue, 'hls_rotate_time', _('HLS segment length'),
			_('Seconds per chunk. It should be longer than the GOP of the stream, otherwise a chunk may not contain a single keyframe and cannot be cut cleanly. The directory lives on tmpfs, so longer chunks cost RAM: 10 s takes about 120 MB for three HD services, 4 s about 50 MB. Shorter also means lower latency.'));
		o.value('4', _('4 s (recommended)'));
		o.value('2', '2 s');
		o.value('6', '6 s');
		o.value('10', _('10 s (mumudvb default)'));
		o.default = '4';
		o.depends('hls', '1');
		o.modalonly = true;

		o = s.option(form.Flag, 'hls_rotate_iframe', _('Cut chunks on a keyframe'),
			_('Only rotate at a random access point, so a decoder never starts in the middle of a GOP. Without this every chunk begins with undecodable frames and the picture breaks up at each segment boundary, which is what HLS output built from an untouched TS stream usually looks like. Chunks may end up somewhat longer than the segment length; if no keyframe shows up within three segments the cut happens anyway so the playlist keeps moving.'));
		o.default = '1';
		o.depends('hls', '1');
		o.modalonly = true;

		/* 其他 */
		o = s.option(form.Flag, 'rewrite_pat', _('Rewrite PAT'));
		o.modalonly = true;

		o = s.option(form.Flag, 'rewrite_sdt', _('Rewrite SDT'));
		o.modalonly = true;

		o = s.option(form.Value, 'dvr_buffer_size', _('DVR buffer size'),
			_('In TS packets, default 20. Raise it for T2-MI or high bitrate muxes.'));
		o.datatype = 'uinteger';
		o.modalonly = true;

		o = s.option(form.ListValue, 'log_type', _('Log destination'));
		o.value('console', _('console (captured by procd/syslog)'));
		o.value('syslog', _('syslog'));
		o.modalonly = true;

		/*
		 * 隐藏即删除：LuCI 保存表单时，被 depends 挡住（DOM 上带 hidden）
		 * 的选项会走 form.js parse() 的这条分支
		 *
		 *     else if (!this.retain)
		 *         return Promise.resolve(this.remove(section_id));
		 *
		 * 也就是"当前看不见" == "从 UCI 里删掉"，不是"保留原值"。后果很具体：
		 * rtp_header 的显示条件是 multicast_ipv4=1，只要这个条件不成立
		 * （关掉组播，或者这个字段本身不在段里），它连同
		 * multicast_iface4 / multicast_ttl / common_port / sap* 整组都是隐藏的，
		 * 在页面里点一次"保存并应用"，用户根本没碰过的 rtp_header 就被删了；
		 * 生成的配置少一行 rtp_header=1，mumudvb 退回裸 UDP/TS，
		 * 按 RTP 解的接收端（DTMB 调制器、机顶盒）直接认不出流。
		 *
		 * 这些选项只是"当前模式用不到"，值本身没失效，所以统一 retain：
		 * 隐藏时原值留着，切回该模式立刻又能用。
		 */
		for (var cidx = 0; cidx < s.children.length; cidx++) {
			var child = s.children[cidx];

			if (child.depends && child.depends.length)
				child.retain = true;
		}

		return m.render().then(function (formNode) {
			var tuners = uci.sections('mumudvb', 'tuner') || [];
			var enabled = tuners.filter(function (t) {
				return uci.get('mumudvb', t['.name'], 'enabled') !== '0';
			});

			var conflicts = sectionConflicts(tuners);
			var nodes = [];

			/* 冲突提示放最上面：它意味着某个实例的某条输出已经悄悄失效了 */
			if (conflicts)
				nodes.push(conflicts);

			nodes.push(formNode);
			nodes.push(sectionLinks(enabled));
			nodes.push(sectionChannels(enabled));

			return E('div', {}, nodes);
		});
	}
});
