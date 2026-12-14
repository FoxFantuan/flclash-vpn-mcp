#!/usr/bin/env node
/**
 * flclash-vpn MCP 本地自测脚本。
 * 用法：node selftest.js
 * 会依次发送 initialize / tools/list / 各工具调用，打印返回文本。
 */

'use strict';

const { spawn } = require('child_process');
const path = require('path');

const child = spawn(process.execPath, [path.join(__dirname, 'index.js')], { stdio: ['pipe', 'pipe', 'pipe'] });

let buf = '';
const waiters = new Map();
let nextId = 1;

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch (e) { continue; }
    const w = waiters.get(msg.id);
    if (w) { waiters.delete(msg.id); w(msg); }
  }
});

child.stderr.setEncoding('utf8');
const errLines = [];
child.stderr.on('data', (d) => errLines.push(d));

function request(method, params, timeoutMs) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters.delete(id);
      reject(new Error('超时: ' + method));
    }, timeoutMs || 60000);
    waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

(async () => {
  const init = await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'selftest', version: '1.0.0' } });
  console.log('[initialize]', JSON.stringify(init.result && init.result.serverInfo));
  console.log('[instructions]', (init.result.instructions || '(缺失)').split('\n')[0]);

  const list = await request('tools/list', {});
  console.log('[tools]', (list.result.tools || []).map((t) => t.name).join(', '));

  for (const [name, args, timeout] of [
    ['vpn_autofix', { maxSeconds: 6 }, 60000],
    ['vpn_status', {}, 90000],
    ['vpn_proxy_env', {}, 40000],
    ['vpn_speed_test', { via: 'both', maxSeconds: 8 }, 60000],
    ['vpn_list_nodes', {}, 30000],
  ]) {
    const res = await request('tools/call', { name, arguments: args }, timeout);
    const text = res.result && res.result.content && res.result.content[0] && res.result.content[0].text;
    console.log('\n===== ' + name + ' =====');
    console.log(text);
  }

  console.log('\n[stderr]', errLines.join('').trim());
  child.kill();
  process.exit(0);
})().catch((e) => {
  console.error('自测失败:', e.message);
  console.error('[stderr]', errLines.join('').trim());
  child.kill();
  process.exit(1);
});
