#!/usr/bin/env node
/**
 * flclash-vpn MCP Server (stdio)
 *
 * 作用：把本机 FlClash（mihomo 内核）的代理能力暴露成 MCP 工具，让 agent 能：
 *   - 诊断当前是否真的在走代理（进程 / 端口 / 系统代理 / Clash API / 出口 IP）
 *   - 取到让 curl/git/pip/npm 走代理的环境变量前缀（agent 的 shell 命令不读 Windows 系统代理）
 *   - 对比直连与代理的实测下载速度，判断"开 VPN 到底有没有变快"
 *   - 通过 Clash API 切换出站模式（rule/global/direct）
 *   - 对策略组自动延迟测速 + 带宽复测，切换到最快节点
 *   - 一键在 FlClash 覆写配置里开启 external-controller（需退出 FlClash 后执行）
 *
 * 零第三方依赖：只用 Node 18+ 内置模块 + 系统自带 curl.exe。
 * 重要：stdout 只能输出 JSON-RPC 报文，所有日志走 stderr。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const https = require('https');
const { execFile } = require('child_process');

const SERVER_NAME = 'flclash-vpn';
const SERVER_VERSION = '1.1.0';
const PROTOCOL_VERSION = '2024-11-05';

// 服务级指引：客户端会把这段随 initialize 注入模型上下文。
// 触发条件必须写成可观测的信号，不能写成"当用户抱怨时"——后者等于教模型永远等用户开口。
const SERVER_INSTRUCTIONS = `本机装了 FlClash（mihomo 内核），但它只改了 Windows 系统代理；agent 的每条 Shell 命令都是独立进程，curl/git/pip/npm 一律不读系统代理。所以"VPN 明明开着、外网下载还是超时或极慢"是常态，不是偶发故障。

默认策略：先直连；直连慢或报错才上代理。不要一上来就挂代理，也不要靠反复重试同一条命令硬扛。

遇到下列任一信号，立即停止重试，先调用 vpn_autofix（一次调用给出"该走哪条链路"的结论 + 可直接粘贴的代理前缀）：
- curl / Invoke-WebRequest / wget 超时、SSLEOFError、SSL_ERROR、certificate verify failed、connection reset by peer
- pip 卡在 Collecting / Downloading 超过 60 秒，或报 ReadTimeout、ConnectionError、ProxyError、镜像源返回 403/502
- npm 卡在 idealTree、ETIMEDOUT；git clone 卡在 Receiving objects 或 remote hung up
- 单文件下载速度低于约 500 KB/s 且仍在下降
- 用户说"太慢了""下不动""是不是被墙了""开一下 VPN"

调用顺序：vpn_autofix → 用返回的前缀把刚才失败的那条命令重跑一次（只重跑一次）→ 仍失败才 vpn_select_fastest 换节点，再重跑。vpn_status 要 10-20 秒，只在需要看全局状态时用，不要当第一步。

不要做的：不要用换国内镜像源来掩盖网络问题；国内镜像（清华源等）与代理互斥，代理开启时清华源会返回 403，两者只能选一个；不要在没测速前就向用户断言"挂代理会更快"。`;

function log(...args) {
  process.stderr.write('[flclash-vpn] ' + args.join(' ') + '\n');
}

// ------------------------------------------------------------------ 配置

const CONFIG_PATH = path.join(__dirname, 'config.json');

const DEFAULTS = {
  apiUrl: 'http://127.0.0.1:9090',
  secret: '',
  proxyHost: '127.0.0.1',
  proxyPort: 7890,
  probePorts: [7890, 7891, 7897, 1080, 10808, 10809, 2080, 10810, 6152],
  delayTestUrl: 'https://www.gstatic.com/generate_204',
  speedTestUrl: 'https://speed.cloudflare.com/__down?bytes=10485760',
  traceUrl: 'https://www.cloudflare.com/cdn-cgi/trace',
  timeoutMs: 15000,
};

function loadConfig() {
  let fileCfg = {};
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    }
  } catch (e) {
    log('config.json 解析失败，使用默认配置:', e.message);
  }
  const cfg = Object.assign({}, DEFAULTS, fileCfg);
  if (process.env.FLCLASH_API) cfg.apiUrl = process.env.FLCLASH_API;
  if (process.env.FLCLASH_SECRET !== undefined) cfg.secret = process.env.FLCLASH_SECRET;
  if (process.env.FLCLASH_PROXY_PORT) cfg.proxyPort = Number(process.env.FLCLASH_PROXY_PORT);
  return cfg;
}

function saveConfig(patch) {
  let cur = {};
  try {
    if (fs.existsSync(CONFIG_PATH)) cur = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) { /* ignore */ }
  const next = Object.assign({}, DEFAULTS, cur, patch);
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2) + '\n', 'utf8');
}

// ------------------------------------------------------------------ 通用工具

function canConnect(host, port, timeout = 600) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(v);
    };
    socket.setTimeout(timeout);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function detectProxyPort(cfg) {
  if (await canConnect(cfg.proxyHost, cfg.proxyPort)) return cfg.proxyPort;
  for (const port of cfg.probePorts || []) {
    if (port === cfg.proxyPort) continue;
    if (await canConnect(cfg.proxyHost, port)) return port;
  }
  return null;
}

function clashApi(cfg, method, apiPath, bodyObj, timeoutMs) {
  const timeout = timeoutMs || cfg.timeoutMs || 8000;
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(cfg.apiUrl);
    } catch (e) {
      return reject(new Error('apiUrl 无效: ' + cfg.apiUrl));
    }
    const payload = bodyObj === undefined ? null : Buffer.from(JSON.stringify(bodyObj));
    const headers = {};
    if (cfg.secret) headers.Authorization = 'Bearer ' + cfg.secret;
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    const basePath = url.pathname.replace(/\/$/, '');
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: basePath + apiPath,
      method,
      headers,
      timeout,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data });
      });
    });
    req.on('timeout', () => req.destroy(new Error('Clash API 超时(' + timeout + 'ms)')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function curl(args, timeoutMs) {
  return new Promise((resolve) => {
    execFile('curl.exe', args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: (stdout || '').trim(), stderr: (stderr || '').trim(), code: err ? (err.code || 1) : 0 });
    });
  });
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const idx = cursor++;
      if (idx >= items.length) return;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

function fmtMBps(bps) {
  if (!bps || bps <= 0) return '0 KB/s';
  const kb = bps / 1024;
  if (kb < 1024) return kb.toFixed(0) + ' KB/s';
  return (kb / 1024).toFixed(2) + ' MB/s';
}

// ------------------------------------------------------------------ 状态探测

function readSystemProxy() {
  return new Promise((resolve) => {
    execFile('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      const out = stdout || '';
      const enable = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out);
      const server = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(out);
      const bypass = /ProxyOverride\s+REG_SZ\s+([\s\S]*?)(?:\r?\n\r?\n|$)/i.exec(out);
      resolve({
        enable: enable ? parseInt(enable[1], 16) !== 0 : false,
        server: server ? server[1].trim() : '',
        bypass: bypass ? bypass[1].replace(/\r?\n/g, '').trim() : '',
      });
    });
  });
}

function detectFlClash() {
  return new Promise((resolve) => {
    execFile('tasklist', ['/FI', 'IMAGENAME eq FlClash.exe', '/NH'], { windowsHide: true }, (e1, o1) => {
      const app = /FlClash\.exe/i.test(o1 || '');
      execFile('tasklist', ['/FI', 'IMAGENAME eq FlClashCore.exe', '/NH'], { windowsHide: true }, (e2, o2) => {
        resolve({ app, core: /FlClashCore\.exe/i.test(o2 || '') });
      });
    });
  });
}

async function fetchTrace(cfg, proxyPort, timeoutSec) {
  const t = timeoutSec || 12;
  const args = ['-sS', '-m', String(t)];
  if (proxyPort) args.push('--proxy', 'http://' + cfg.proxyHost + ':' + proxyPort);
  args.push(cfg.traceUrl);
  const r = await curl(args, (t + 6) * 1000);
  if (!r.ok || !r.stdout) return null;
  const obj = {};
  for (const line of r.stdout.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) obj[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  if (!obj.ip) return null;
  return { ip: obj.ip, loc: obj.loc || '', colo: obj.colo || '' };
}

async function measure(url, cfg, proxyPort, maxSeconds) {
  const args = [
    '-sS', '-L', '-o', 'NUL',
    '--max-time', String(maxSeconds),
    '-w', '%{http_code} %{speed_download} %{size_download} %{time_total}',
  ];
  if (proxyPort) args.push('--proxy', 'http://' + cfg.proxyHost + ':' + proxyPort);
  args.push(url);
  const r = await curl(args, (maxSeconds + 10) * 1000);
  const parts = (r.stdout || '').split(/\s+/);
  const bps = Number(parts[1]) || 0;
  return {
    httpCode: Number(parts[0]) || 0,
    bps,
    bytes: Number(parts[2]) || 0,
    seconds: Number(parts[3]) || 0,
    error: r.ok ? '' : (r.stderr || 'curl 退出码 ' + r.code),
  };
}

const GROUP_TYPES = new Set(['Selector', 'URLTest', 'Fallback', 'LoadBalance', 'Relay']);

async function getProxies(cfg) {
  const r = await clashApi(cfg, 'GET', '/proxies', undefined, 8000);
  if (!r.ok || !r.data || !r.data.proxies) {
    throw new Error('Clash API /proxies 调用失败: HTTP ' + r.status);
  }
  return r.data.proxies;
}

function pickGroup(proxies, wanted) {
  const selectors = Object.entries(proxies).filter(([, p]) => p && p.type === 'Selector' && Array.isArray(p.all));
  if (!selectors.length) return { error: '当前配置里没有可切换的 Selector 策略组' };
  if (wanted) {
    const hit = selectors.find(([name]) => name === wanted);
    if (!hit) {
      return {
        error: '未找到策略组 "' + wanted + '"。可用策略组：' + selectors.map(([n]) => n).join('、'),
      };
    }
    return { group: hit[0], node: hit[1] };
  }
  const preferred = [/选择|select/i, /节点|proxy|airport/i, /🚀|✈️/];
  for (const re of preferred) {
    const hit = selectors.find(([name]) => re.test(name));
    if (hit) return { group: hit[0], node: hit[1] };
  }
  selectors.sort((a, b) => (b[1].all.length || 0) - (a[1].all.length || 0));
  return { group: selectors[0][0], node: selectors[0][1] };
}

async function delayTest(cfg, name, url, timeoutMs) {
  const t = timeoutMs || 3000;
  const apiPath = '/proxies/' + encodeURIComponent(name) + '/delay?timeout=' + t + '&url=' + encodeURIComponent(url);
  try {
    const r = await clashApi(cfg, 'GET', apiPath, undefined, t + 4000);
    if (r.ok && r.data && typeof r.data.delay === 'number' && r.data.delay > 0) return r.data.delay;
    return null;
  } catch (e) {
    return null;
  }
}

// ------------------------------------------------------------------ 工具：状态

async function toolStatus(cfg) {
  const lines = [];
  const [proc, sysProxy] = await Promise.all([detectFlClash(), readSystemProxy()]);
  const proxyPort = await detectProxyPort(cfg);

  lines.push('== FlClash 进程 ==');
  lines.push('  FlClash: ' + (proc.app ? '运行中' : '未运行') + '    FlClashCore: ' + (proc.core ? '运行中' : '未运行'));
  lines.push('== 代理端点 ==');
  lines.push('  HTTP/SOCKS 混合端口: ' + (proxyPort ? '127.0.0.1:' + proxyPort + '（可连接）' : '未检测到可用端口'));
  if (sysProxy) {
    lines.push('  系统代理: ' + (sysProxy.enable ? '已开启 → ' + (sysProxy.server || '未知') : '未开启'));
  } else {
    lines.push('  系统代理: 读取失败');
  }

  // Clash API
  let apiOk = false;
  let mode = '未知';
  let selectors = [];
  try {
    const conf = await clashApi(cfg, 'GET', '/configs', undefined, 4000);
    if (conf.ok && conf.data) {
      apiOk = true;
      mode = conf.data.mode || '未知';
      const proxies = await getProxies(cfg);
      selectors = Object.entries(proxies)
        .filter(([, p]) => p && p.type === 'Selector')
        .map(([name, p]) => ({ name, now: p.now || '', count: (p.all || []).length }));
    }
  } catch (e) {
    apiOk = false;
  }

  lines.push('== Clash API ==');
  if (apiOk) {
    lines.push('  ' + cfg.apiUrl + ' 可用，出站模式: ' + mode);
    if (selectors.length) {
      lines.push('  策略组:');
      for (const s of selectors.slice(0, 8)) {
        lines.push('    - ' + s.name + ' → 当前 ' + s.now + '（' + s.count + ' 个节点）');
      }
    }
  } else {
    lines.push('  ' + cfg.apiUrl + ' 不可用（FlClash 默认不开启 external-controller）');
    lines.push('  → 影响：可以诊断/测速/给命令加代理，但无法自动切换节点或模式');
    lines.push('  → 开启方式：先完全退出 FlClash，再调用工具 vpn_enable_api，然后重新打开 FlClash');
  }

  // 出口 IP
  lines.push('== 出口 IP ==');
  const [viaProxy, direct] = await Promise.all([
    proxyPort ? fetchTrace(cfg, proxyPort, 8) : Promise.resolve(null),
    fetchTrace(cfg, null, 8),
  ]);
  lines.push('  经代理: ' + (viaProxy ? viaProxy.ip + ' [' + (viaProxy.loc || '?') + '] 节点机房 ' + (viaProxy.colo || '?') : '不可用'));
  lines.push('  直连  : ' + (direct ? direct.ip + ' [' + (direct.loc || '?') + ']' : '不可用'));

  const envProxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY || '';
  lines.push('== 关键结论 ==');
  lines.push('  agent 进程的代理环境变量: ' + (envProxy ? envProxy : '未设置'));
  if (!envProxy) {
    lines.push('  Windows 系统代理只对浏览器等程序生效，curl/git/pip/npm 一律不读它 —— 这正是"开了 VPN 但 agent 下载没变快"的直接原因。');
    lines.push('  默认策略是先直连；外网下载慢/超时/报 SSL 错误时调用 vpn_autofix，一次拿到结论与代理前缀；只需要命令写法时用 vpn_proxy_env。');
  }
  if (viaProxy && direct && viaProxy.ip === direct.ip) {
    lines.push('  警告：经代理出口与直连出口相同，代理可能未生效（节点为国内/直连）。');
  }
  return lines.join('\n');
}

// ------------------------------------------------------------------ 工具：一键判断该走哪条链路

async function toolAutofix(cfg, args) {
  const port = await detectProxyPort(cfg);
  const maxSeconds = Math.max(3, Math.min(15, Number(args.maxSeconds) || 6));
  const url = speedUrlFor(args.url || cfg.speedTestUrl, 6 * 1024 * 1024);

  if (!port) {
    return [
      '未检测到本地代理端口：FlClash 很可能没在运行（默认混合端口 7890 也连不上）。',
      '→ 先确认托盘里有 FlClash（FlClash.exe / FlClashCore.exe），再重跑本工具。',
      '→ 已启动但仍无端口时，用 vpn_status 看是哪一环没起来。',
      '在此之前：外网资源改用国内镜像（阿里云 pypi、npmmirror），不要继续重试直连。',
    ].join('\n');
  }

  const [viaProxy, direct] = await Promise.all([
    measure(url, cfg, port, maxSeconds),
    measure(url, cfg, null, maxSeconds),
  ]);
  const p = viaProxy.bps;
  const d = direct.bps;
  const proxyUrl = 'http://' + cfg.proxyHost + ':' + port;

  const lines = ['测速目标: ' + url + '（每条链路最多 ' + maxSeconds + 's）'];
  lines.push('  经代理: ' + (p > 0 ? fmtMBps(p) : '不可用') + (viaProxy.error ? '  [' + viaProxy.error + ']' : ''));
  lines.push('  直连  : ' + (d > 0 ? fmtMBps(d) : '不可用') + (direct.error ? '  [' + direct.error + ']' : ''));
  lines.push('');

  if (p <= 0) {
    lines.push('结论：经代理也下不动 → 问题不在"要不要挂代理"，而在节点本身。');
    lines.push('→ 下一步：vpn_select_fastest 换节点（需要 Clash API 已开启）；');
    lines.push('→ Clash API 未开启时，先在 FlClash 界面里手动换一个节点，再重跑本工具。');
    return lines.join('\n');
  }
  if (d > p * 1.15) {
    lines.push('结论：这条链路直连更快 → 继续直连，不要挂代理。');
    lines.push('注意：测的是通用测速点，具体站点（pypi / github / huggingface）可能表现不同；');
    lines.push('若目标站点仍然超时，用 vpn_proxy_env 拿前缀换一条路再试一次即可。');
    return lines.join('\n');
  }

  if (d <= 0) {
    lines.push('结论：直连不可用，只有代理通 → 必须挂代理。');
  } else if (p > d * 1.15) {
    lines.push('结论：代理明显更快（约 ' + (p / d).toFixed(1) + ' 倍）→ 这条命令挂代理重跑。');
  } else {
    lines.push('结论：两条链路速度接近 → 先直连；直连在目标站点上仍失败再挂代理。');
  }

  lines.push('');
  lines.push('把下面这段加到你刚才那条命令前面（每条 Shell 命令都是新进程，必须每条都带）：');
  lines.push('  PowerShell: $env:HTTP_PROXY="' + proxyUrl + '"; $env:HTTPS_PROXY="' + proxyUrl + '"; $env:ALL_PROXY="' + proxyUrl + '"; <原命令>');
  lines.push('  bash:       export HTTP_PROXY=' + proxyUrl + ' HTTPS_PROXY=' + proxyUrl + ' ALL_PROXY=' + proxyUrl + '; <原命令>');
  lines.push('  显式参数:   pip install --proxy ' + proxyUrl + ' <pkg> ｜ curl --proxy ' + proxyUrl + ' -LO <url> ｜ git -c http.proxy=' + proxyUrl + ' clone <url>');
  if (p < 300 * 1024) {
    lines.push('');
    lines.push('提示：代理带宽低于 300 KB/s，属节点瓶颈 → vpn_select_fastest 换节点通常比换链路更有效。');
  }
  lines.push('');
  lines.push('若挂了代理仍失败：先别急着换源，国内镜像（清华源等）在代理开启时会返回 403，镜像与代理二选一。');
  return lines.join('\n');
}

// ------------------------------------------------------------------ 工具：代理环境变量

async function toolProxyEnv(cfg) {
  const port = await detectProxyPort(cfg);
  if (!port) {
    return '未检测到可用的本地代理端口（FlClash 是否在运行？默认混合端口 7890）。';
  }
  const trace = await fetchTrace(cfg, port);
  const p = 'http://' + cfg.proxyHost + ':' + port;
  const lines = [];
  lines.push('代理端点: ' + p + (trace ? '  出口 IP: ' + trace.ip + ' [' + (trace.loc || '?') + ']' : '  出口 IP 检测失败'));
  lines.push('');
  lines.push('【PowerShell / Trae Shell 工具】把下面这段加到每条命令前面（同一条命令内有效）：');
  lines.push('$env:HTTP_PROXY="' + p + '"; $env:HTTPS_PROXY="' + p + '"; $env:ALL_PROXY="' + p + '"; <你的命令>');
  lines.push('');
  lines.push('【bash / zsh】');
  lines.push('export HTTP_PROXY=' + p + ' HTTPS_PROXY=' + p + ' ALL_PROXY=' + p + '; <你的命令>');
  lines.push('');
  lines.push('【不想动环境变量时，各工具的显式参数】');
  lines.push('  curl : curl --proxy ' + p + ' -L -O <url>');
  lines.push('  git  : git -c http.proxy=' + p + ' -c https.proxy=' + p + ' clone <url>');
  lines.push('  pip  : pip install --proxy ' + p + ' <pkg>');
  lines.push('  wget : wget -e use_proxy=yes -e https_proxy=' + p + ' <url>');
  lines.push('  npm  : 环境变量生效即可；npm config set proxy ' + p + ' 可持久化');
  lines.push('');
  lines.push('注意：Trae 的每一条 Shell 命令都是新进程，环境变量不会跨命令保留，必须每条都带前缀。');
  lines.push('另外 FlClash 处于「规则模式」时，命中直连规则的域名（部分国内 CDN、部分海外站点被误判）不会走代理；');
  lines.push('如果确认要走代理，可调用 vpn_set_mode 切到 global（或改用 vpn_speed_test 先验证再决定）。');
  return lines.join('\n');
}

// ------------------------------------------------------------------ 工具：测速对比

async function toolSpeedTest(cfg, args) {
  const via = (args.via || 'both').toLowerCase();
  const maxSeconds = Math.max(4, Math.min(60, Number(args.maxSeconds) || 10));
  const url = args.url || cfg.speedTestUrl;
  const port = await detectProxyPort(cfg);
  const lines = [];
  lines.push('测速目标: ' + url + '（单次最长 ' + maxSeconds + 's）');

  let proxyRes = null;
  let directRes = null;

  if (via === 'proxy' || via === 'both') {
    if (!port) {
      lines.push('经代理: 跳过（未找到代理端口）');
    } else {
      proxyRes = await measure(url, cfg, port, maxSeconds);
      lines.push('经代理: ' + fmtMBps(proxyRes.bps) + '  已下载 ' + (proxyRes.bytes / 1048576).toFixed(2) + ' MB，用时 ' + proxyRes.seconds.toFixed(1) + 's' + (proxyRes.error ? '  [' + proxyRes.error + ']' : ''));
    }
  }
  if (via === 'direct' || via === 'both') {
    directRes = await measure(url, cfg, null, maxSeconds);
    lines.push('直连  : ' + fmtMBps(directRes.bps) + '  已下载 ' + (directRes.bytes / 1048576).toFixed(2) + ' MB，用时 ' + directRes.seconds.toFixed(1) + 's' + (directRes.error ? '  [' + directRes.error + ']' : ''));
  }

  lines.push('');
  if (proxyRes && directRes) {
    const a = proxyRes.bps;
    const b = directRes.bps;
    if (a <= 0 && b <= 0) {
      lines.push('结论：两条链路都没测出有效速度，检查目标 URL 或网络。');
    } else if (a > b * 1.15) {
      lines.push('结论：代理更快，约为直连的 ' + (b > 0 ? (a / b).toFixed(1) + ' 倍' : '∞') + ' → 该类资源应走代理下载。');
    } else if (b > a * 1.15) {
      lines.push('结论：直连更快（代理节点当前偏慢）→ 这类资源不必挂代理，或先调用 vpn_select_fastest 换节点。');
    } else {
      lines.push('结论：两者速度接近，可能是节点带宽瓶颈（当前节点不给力），建议 vpn_select_fastest 做带宽复测换节点。');
    }
    if (proxyRes.bps > 0 && proxyRes.bps < 300 * 1024) {
      lines.push('提示：代理带宽低于 300 KB/s，属于节点瓶颈，换节点通常比切模式更有效。');
    }
  }
  return lines.join('\n');
}

// ------------------------------------------------------------------ 工具：模式

async function toolSetMode(cfg, args) {
  const mode = String(args.mode || '').toLowerCase();
  if (!['rule', 'global', 'direct'].includes(mode)) {
    return 'mode 必须是 rule / global / direct 之一。';
  }
  try {
    const r = await clashApi(cfg, 'PATCH', '/configs', { mode }, 6000);
    if (!r.ok) {
      return '切换失败：HTTP ' + r.status + '。Clash API 可能未开启，先运行 vpn_status 查看。';
    }
    const tips = {
      rule: '已切到规则模式：按规则分流（国内外分流，日常推荐）。',
      global: '已切到全局模式：所有流量走代理，国外资源稳定走代理，但国内站点可能变慢。',
      direct: '已切到直连模式：全部不走代理，仅用于对比测速。',
    };
    return tips[mode];
  } catch (e) {
    return '切换失败：' + e.message + '（Clash API 未开启时请先运行 vpn_enable_api）';
  }
}

// ------------------------------------------------------------------ 工具：节点列表

async function toolListNodes(cfg, args) {
  let proxies;
  try {
    proxies = await getProxies(cfg);
  } catch (e) {
    return '无法读取节点：' + e.message + '\nClash API 未开启。请先调用 vpn_enable_api（需退出 FlClash）。';
  }
  const picked = pickGroup(proxies, args.group);
  if (picked.error) return picked.error;
  const g = proxies[picked.group];
  const members = g.all || [];
  const lines = ['策略组: ' + picked.group + '  当前选中: ' + (g.now || '-') + '  成员: ' + members.length + ' 个'];

  if (args.withDelay) {
    const results = await mapLimit(members, 8, async (name) => {
      const p = proxies[name];
      if (p && GROUP_TYPES.has(p.type)) return { name, delay: null, note: '子策略组' };
      const d = await delayTest(cfg, name, cfg.delayTestUrl, 3000);
      return { name, delay: d };
    });
    results.sort((a, b) => (a.delay === null ? 1e9 : a.delay) - (b.delay === null ? 1e9 : b.delay));
    lines.push('延迟测速结果（ms，超时=不可用）:');
    for (const r of results) {
      lines.push('  ' + (r.delay === null ? '超时  ' : String(r.delay).padStart(5) + '  ') + r.name);
    }
  } else {
    for (const name of members) lines.push('  - ' + name);
    lines.push('（加 withDelay=true 可测延迟）');
  }
  return lines.join('\n');
}

// ------------------------------------------------------------------ 工具：选最快节点

function speedUrlFor(url, bytes) {
  if (/speed\.cloudflare\.com/.test(url)) {
    return 'https://speed.cloudflare.com/__down?bytes=' + bytes;
  }
  return url;
}

async function toolSelectFastest(cfg, args) {
  let proxies;
  try {
    proxies = await getProxies(cfg);
  } catch (e) {
    return '无法切换节点：' + e.message + '\n需要 Clash API。请先完全退出 FlClash，调用 vpn_enable_api，再重新打开 FlClash。';
  }
  const picked = pickGroup(proxies, args.group);
  if (picked.error) return picked.error;
  const group = picked.group;
  const g = proxies[group];
  const members = (g.all || []).filter((name) => {
    const p = proxies[name];
    return !(p && GROUP_TYPES.has(p.type));
  });
  if (!members.length) return '策略组 "' + group + '" 里没有可测速的节点。';

  const delayUrl = args.delayUrl || cfg.delayTestUrl;
  const doBandwidth = args.bandwidthCheck !== false;
  const topN = Math.max(1, Math.min(6, Number(args.bandwidthTop) || 3));
  const port = await detectProxyPort(cfg);

  const lines = ['策略组: ' + group + '  当前选中: ' + (g.now || '-') + '  节点数: ' + members.length, ''];

  // 1) 延迟测速
  const dl = await mapLimit(members, 8, async (name) => ({ name, delay: await delayTest(cfg, name, delayUrl, 3000) }));
  const alive = dl.filter((x) => x.delay !== null).sort((a, b) => a.delay - b.delay);
  const dead = dl.filter((x) => x.delay === null);
  if (!alive.length) return '所有节点延迟测速均超时，检查网络或机场订阅是否过期。';

  lines.push('延迟测速: 可用 ' + alive.length + ' 个，超时 ' + dead.length + ' 个');
  for (const x of alive.slice(0, Math.max(topN, 5))) lines.push('  ' + String(x.delay).padStart(5) + 'ms  ' + x.name);
  if (alive.length > Math.max(topN, 5)) lines.push('  ... 其余 ' + (alive.length - Math.max(topN, 5)) + ' 个更快以外省略');
  lines.push('');

  let best = alive[0];

  // 2) 带宽复测（延迟最低的前 topN 个，逐个切换后实测下载）
  if (doBandwidth && port && alive.length > 1) {
    lines.push('带宽复测（各 ' + topN + ' 个候选，单个 8 秒 / 3MB）:');
    const cands = alive.slice(0, topN).map((x) => Object.assign({}, x, { bps: 0 }));
    for (const c of cands) {
      const setRes = await clashApi(cfg, 'PUT', '/proxies/' + encodeURIComponent(group), { name: c.name }, 6000);
      if (!setRes.ok) {
        lines.push('  切换 ' + c.name + ' 失败，跳过');
        continue;
      }
      await new Promise((r) => setTimeout(r, 500));
      const m = await measure(speedUrlFor(cfg.speedTestUrl, 3 * 1024 * 1024), cfg, port, 8);
      c.bps = m.bps;
      lines.push('  ' + String(c.delay).padStart(5) + 'ms  ' + fmtMBps(m.bps).padStart(10) + '  ' + c.name);
    }
    const withBw = cands.filter((c) => c.bps > 0);
    if (withBw.length) {
      withBw.sort((a, b) => b.bps - a.bps);
      best = withBw[0];
      lines.push('');
      lines.push('按带宽排序，最优: ' + best.name + '（' + best.delay + 'ms, ' + fmtMBps(best.bps) + '）');
    } else {
      lines.push('带宽复测未取得有效数据，回退到延迟最优。');
    }
  } else if (doBandwidth && !port) {
    lines.push('未找到代理端口，跳过带宽复测。');
  }

  // 3) 切换到最优
  const finalSet = await clashApi(cfg, 'PUT', '/proxies/' + encodeURIComponent(group), { name: best.name }, 6000);
  if (!finalSet.ok) {
    return lines.join('\n') + '\n最终切换失败：HTTP ' + finalSet.status;
  }
  lines.push('');
  lines.push('已切换 ' + group + ' → ' + best.name + '（' + best.delay + 'ms' + (best.bps ? ', ' + fmtMBps(best.bps) : '') + '）');
  lines.push('下一步：用 vpn_proxy_env 拿到代理前缀，再执行 curl/git/pip 下载；用 vpn_speed_test 验证提速效果。');
  return lines.join('\n');
}

// ------------------------------------------------------------------ 工具：开启 Clash API

function findFlClashPrefs() {
  const appData = process.env.APPDATA;
  if (!appData) return null;
  const candidates = [];
  try {
    for (const d of fs.readdirSync(appData)) {
      if (/^com\.follow/i.test(d)) {
        candidates.push(path.join(appData, d, 'clash', 'shared_preferences.json'));
        candidates.push(path.join(appData, d, 'shared_preferences.json'));
      }
    }
  } catch (e) { /* ignore */ }
  return candidates.find((p) => fs.existsSync(p)) || null;
}

async function freePort(host, ports) {
  for (const p of ports) {
    if (!(await canConnect(host, p, 400))) return p;
  }
  return null;
}

async function toolEnableApi(cfg, args) {
  const proc = await detectFlClash();
  if (proc.app || proc.core) {
    return [
      '检测到 FlClash 正在运行。FlClash 退出时会用内存中的设置覆盖配置文件，',
      '所以必须在完全退出后再改。请：',
      '  1) 托盘图标右键 → 退出 FlClash（确认任务管理器里没有 FlClash.exe / FlClashCore.exe）',
      '  2) 再次调用 vpn_enable_api',
      '  3) 重新打开 FlClash，然后用 vpn_status 验证 API 是否可用',
    ].join('\n');
  }

  const prefs = findFlClashPrefs();
  if (!prefs) {
    return '没找到 FlClash 配置（%APPDATA%\\com.follow\\...\\shared_preferences.json）。请确认 FlClash 已安装并至少启动过一次。';
  }

  const apiHost = '127.0.0.1';
  const port = await freePort(apiHost, [9090, 9091, 9092, 9093, 9094]);
  if (!port) return '9090-9094 端口都被占用，无法为 Clash API 分配端口。';

  const secret = (args && args.secret) || require('crypto').randomBytes(12).toString('hex');

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(prefs, 'utf8'));
  } catch (e) {
    return '读取 FlClash 配置失败: ' + e.message;
  }
  const key = 'flutter.config';
  if (!raw[key]) return 'FlClash 配置结构不认识（缺少 flutter.config 字段），为避免损坏配置已中止。';

  let inner;
  try {
    inner = JSON.parse(raw[key]);
  } catch (e) {
    return 'FlClash 内层配置解析失败，已中止。';
  }
  if (!inner.patchClashConfig) inner.patchClashConfig = {};
  inner.patchClashConfig['external-controller'] = apiHost + ':' + String(port);
  inner.patchClashConfig['secret'] = secret;
  raw[key] = JSON.stringify(inner);

  const backup = prefs + '.bak-' + new Date().toISOString().replace(/[:.]/g, '-');
  try {
    fs.copyFileSync(prefs, backup);
    fs.writeFileSync(prefs, JSON.stringify(raw), 'utf8');
  } catch (e) {
    return '写入 FlClash 配置失败: ' + e.message + '\n备份路径: ' + backup;
  }

  const newApiUrl = 'http://' + apiHost + ':' + port;
  saveConfig({ apiUrl: newApiUrl, secret });

  return [
    '已在 FlClash 覆写配置中写入 external-controller: ' + apiHost + ':' + port,
    'secret 已同步到本 MCP 的 config.json。',
    '配置备份: ' + backup,
    '',
    '请现在启动 FlClash，然后调用 vpn_status 验证。',
    '若 FlClash 启动失败或行为异常，把备份文件复制回原文件名即可还原。',
  ].join('\n');
}

// ------------------------------------------------------------------ 工具定义

const TOOLS = [
  {
    name: 'vpn_autofix',
    description: '外网下载变慢、超时、报 SSL 错误、或用户说"下不动/是不是被墙了"时的第一个补救工具。一次调用完成：检测本地代理端口 → 直连与代理并行测速 → 给出该走哪条链路的结论 + 可直接粘贴的代理环境变量前缀。默认不改节点、不改出站模式，无副作用。命中任一信号即调用，不要先重试同一条命令：curl/Invoke-WebRequest/wget 超时或 SSLEOFError、SSL_ERROR、certificate verify failed、connection reset；pip 卡在 Collecting/Downloading 或报 ReadTimeout、ConnectionError、ProxyError、pypi 403；npm 卡在 idealTree、ETIMEDOUT；git clone 卡在 Receiving objects；速度低于 500 KB/s；访问 pypi.org、github.com、huggingface.co、raw.githubusercontent.com、speed.cloudflare.com 缓慢。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '想测的具体下载地址（如某个 pypi 包、github release、huggingface 文件）。省缺则用通用测速文件' },
        maxSeconds: { type: 'number', description: '每条链路最长测速秒数，默认 6，最大 15' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'vpn_status',
    description: '诊断 FlClash / VPN 全局状态：进程、代理端口、Windows 系统代理、Clash API、出站模式（rule/global/direct）、当前节点、经代理与直连的出口 IP。用于回答"代理到底有没有生效""为什么挂着代理还是慢""出口是不是落到国内了"。注意较慢（10-20 秒），下载已经失败时优先用 vpn_autofix，不要把它当第一步。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'vpn_proxy_env',
    description: '已经确定要走代理、只缺命令写法时用它：返回本地混合代理端点 + PowerShell/bash 环境变量前缀 + curl/git/pip/npm/wget 的显式 --proxy 参数，并实测一次代理出口 IP。适用于目标站点已知需要代理（海外 API、被墙站点）、或 vpn_autofix 已判定代理更快的场景。只想判断"要不要挂代理"时用 vpn_autofix 更省事。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'vpn_speed_test',
    description: '针对指定 URL 做直连 vs 代理的速度对比，回答"这个具体源该不该挂代理"以及"节点是不是带宽瓶颈"。适合在下载大文件前先验证某个源（pypi 包、github release、huggingface 模型、docker registry）的可用带宽；不指定 URL 的通用判断用 vpn_autofix。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '测速地址，默认 Cloudflare 10MB 测试文件' },
        via: { type: 'string', enum: ['proxy', 'direct', 'both'], description: '测哪条链路，默认 both' },
        maxSeconds: { type: 'number', description: '单次最长秒数，默认 10，最大 60' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'vpn_select_fastest',
    description: '代理带宽不够时换节点：对机场策略组测延迟 + 带宽复测，并切换到实测最快的节点。调用时机：vpn_autofix 显示代理比直连还慢、或代理速度低于 300 KB/s、或当前节点已失效。会真实改变你的节点选择（需要 Clash API 已开启）。',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: '策略组名称，默认自动挑选（如"🚀 代理"/"选择节点"）' },
        bandwidthCheck: { type: 'boolean', description: '是否做带宽复测，默认 true。false 则只按延迟选' },
        bandwidthTop: { type: 'number', description: '带宽复测取延迟最快的几个节点，默认 3，最大 6' },
        delayUrl: { type: 'string', description: '延迟测速用的 URL，默认 gstatic generate_204' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'vpn_list_nodes',
    description: '查看机场有哪些节点、各自延迟、当前选中哪一个（只读，不改任何状态）。用于回答"现在用的哪个节点""哪个节点快"；需要真正切换节点时用 vpn_select_fastest。',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: '策略组名称，默认自动挑选' },
        withDelay: { type: 'boolean', description: '是否逐个测延迟，默认 false' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'vpn_set_mode',
    description: '切换 FlClash 出站模式：rule（规则分流，日常）/ global（全部走代理，海外源稳定但国内站变慢）/ direct（全部直连，仅用于对比排查）。用于"规则模式误判把海外站走了直连"这类情况。会改变全局网络行为（需要 Clash API 已开启）。',
    inputSchema: {
      type: 'object',
      properties: { mode: { type: 'string', enum: ['rule', 'global', 'direct'], description: '目标模式' } },
      required: ['mode'],
      additionalProperties: false,
    },
  },
  {
    name: 'vpn_enable_api',
    description: '一次性配置项：在 FlClash 覆写配置里开启 external-controller（Clash API），让换节点/切模式可用。要求 FlClash 已完全退出后再执行，会自动备份配置文件。只在 vpn_select_fastest / vpn_set_mode 报"Clash API 未开启"时才需要。',
    inputSchema: {
      type: 'object',
      properties: { secret: { type: 'string', description: '自定义 API secret，默认随机生成' } },
      additionalProperties: false,
    },
  },
];

// ------------------------------------------------------------------ MCP 协议

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function callTool(cfg, name, args) {
  switch (name) {
    case 'vpn_autofix': return toolAutofix(cfg, args || {});
    case 'vpn_status': return toolStatus(cfg);
    case 'vpn_proxy_env': return toolProxyEnv(cfg);
    case 'vpn_speed_test': return toolSpeedTest(cfg, args || {});
    case 'vpn_select_fastest': return toolSelectFastest(cfg, args || {});
    case 'vpn_list_nodes': return toolListNodes(cfg, args || {});
    case 'vpn_set_mode': return toolSetMode(cfg, args || {});
    case 'vpn_enable_api': return toolEnableApi(cfg, args || {});
    default: throw new Error('未知工具: ' + name);
  }
}

async function handleMessage(msg) {
  const id = msg.id;
  const method = msg.method;

  if (method === 'initialize') {
    reply(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      instructions: SERVER_INSTRUCTIONS,
    });
    return;
  }
  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (method === 'ping') {
    reply(id, {});
    return;
  }
  if (method === 'tools/list') {
    reply(id, { tools: TOOLS });
    return;
  }
  if (method === 'tools/call') {
    const name = msg.params && msg.params.name;
    const args = (msg.params && msg.params.arguments) || {};
    try {
      const cfg = loadConfig();
      const text = await callTool(cfg, name, args);
      reply(id, { content: [{ type: 'text', text }] });
    } catch (e) {
      log('tool error', name, e.message);
      reply(id, { content: [{ type: 'text', text: '工具执行失败: ' + e.message }], isError: true });
    }
    return;
  }
  if (id !== undefined) {
    replyError(id, -32601, 'Method not found: ' + method);
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      log('无法解析 JSON-RPC 行:', line.slice(0, 200));
      continue;
    }
    handleMessage(msg).catch((e) => {
      log('处理消息异常:', e.message);
      if (msg && msg.id !== undefined) replyError(msg.id, -32603, e.message);
    });
  }
});

process.stdin.on('end', () => process.exit(0));
log('started, config:', JSON.stringify(loadConfig().apiUrl));
