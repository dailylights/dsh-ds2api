/**
 * SPDX-License-Identifier: MITNC-1.0
 * Copyright (c) 2026 dailylights — original dsh-ds2api contribution (MIT + NO CLAUDE).
 *
 * cordis 双模式 + 模型供应商端到端测试（模拟宿主）
 *  - apply（cordis）：模型供应商路由注册、模型发现、webServer.register({kind:'prefix'})
 *  - 插件 API key 自举 → 反代 /v1/models 鉴权行为
 *  - 兼容模式（activate/deactivate）回归
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const BIN = path.resolve(__dirname, '../bin/ds2api-linux-amd64');
const DATA_CORDIS = '/tmp/dsh-ds2api-cordis';
const DATA_LEGACY = '/tmp/dsh-ds2api-legacy';
const DATA_USE = '/tmp/dsh-ds2api-usehost';

function resetDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function request(port, p, headers = {}, method = 'GET', body = '') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers, timeout: 5000 }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    if (body) req.write(body);
    req.end();
  });
}

(async () => {
  const plugin = require('../index.js');
  const assert = (cond, msg) => { if (!cond) throw new Error('断言失败: ' + msg); console.log('✅', msg); };

  resetDir(DATA_CORDIS);
  resetDir(DATA_LEGACY);
  resetDir(DATA_USE);

  // ===== 模拟 cordis 宿主（含 llm 服务 + 新版 webServer.register API）=====
  const llmState = { adapters: [], configurable: [], discoveryNs: null, discoveryFn: null, emitted: 0 };
  const llm = {
    registerAdapter(routes, adapter) {
      llmState.adapters.push({ routes, adapter });
      return { dispose() { llmState.disposed = true; } };
    },
    registerConfigurableProviders(list) { llmState.configurable.push(...list); },
    registerModelDiscovery(ns, fn) { llmState.discoveryNs = ns; llmState.discoveryFn = fn; },
    emitAdaptersUpdated() { llmState.emitted += 1; },
  };
  const prefixes = [];
  const webServer = {
    // 新版宿主形态：server.register({kind:'prefix', path, handler})
    register(entry) {
      if (entry && entry.kind === 'prefix') prefixes.push({ p: entry.path, fn: entry.handler });
      return { dispose() {} };
    },
  };
  const settingsRegistered = [];
  const effects = [];
  const ctx = {
    llm,
    fiber: { entry: { options: { id: 'ds2api' } } },
    effect(fn, label) { effects.push(label); const d = fn(); return d; },
    inject(deps, cb) {
      if (deps[0] === 'webServer') cb({ webServer, effect(fn) { fn(); } });
      if (deps[0] === 'settings') cb({ settings: { register: (id, meta) => settingsRegistered.push(id) } });
      if (deps[0] === 'llm') cb({ llm });
    },
    sidebar: { registerView: () => {} },
  };

  const PORT = 22342;
  const HOST_PORT = 22343;
  await plugin.apply(ctx, { port: PORT, adminKey: 'sk-admin-test', dataDir: DATA_CORDIS, binaryPath: BIN });

  // ---- 1) 模型供应商注册 ----
  assert(llmState.adapters.length === 1 && llmState.adapters[0].routes[0] === 'ds2api', '已注册模型供应商路由 ds2api');
  const adapter = llmState.adapters[0].adapter;
  assert(llmState.configurable[0]?.provider === 'ds2api' && llmState.configurable[0]?.displayName === 'DS2API Next', '可配置供应商注册（设置面板可见）');
  assert(llmState.discoveryNs === 'ds2api' && typeof llmState.discoveryFn === 'function', '模型发现回调注册成功');
  assert(llmState.emitted === 1, '已通知宿主刷新供应商列表');
  assert(effects.some((l) => l.includes('llm provider route')), 'provider 路由挂到 effect 可回收销毁');

  const discovered = await llmState.discoveryFn();
  const ids = discovered.map((m) => m.id);
  assert(discovered.length >= 2 && ids.includes('deepseek-v4-flash'), `模型发现返回真实模型清单: ${ids.join(', ')}`);
  assert(discovered[0].contextWindow === 131072 && Array.isArray(discovered[0].inputModalities), '模型发现条目形状完整');

  // ---- 2) 插件 key 自举 ----
  const keyFile = path.join(DATA_CORDIS, 'plugin-key.json');
  assert(fs.existsSync(keyFile), 'plugin-key.json 已生成');
  const plainKey = JSON.parse(fs.readFileSync(keyFile, 'utf8')).key;
  const cfg = JSON.parse(fs.readFileSync(path.join(DATA_CORDIS, 'config.json'), 'utf8'));
  const pluginEntry = (cfg.api_keys || []).find((it) => it.name === 'dsh-ds2api-plugin');
  assert(pluginEntry && /^sha256:[0-9a-f]{64}$/.test(pluginEntry.key), 'config.json 写入哈希形式插件 key（非明文）');
  assert(!JSON.stringify(cfg).includes(plainKey), 'config.json 不含明文 key');

  // ---- 3) webServer 挂载（register 形态）----
  assert(prefixes.length === 1 && prefixes[0].p === '/ds2api', 'webServer.register({kind:prefix}) 挂载了 /ds2api');
  const hostSrv = http.createServer((req, res) => {
    const hit = prefixes.find((r) => r.p === '/ds2api' && plugin.__internal.matchesPrefix(req.url, r.p));
    if (hit) return hit.fn(req, res);
    res.writeHead(404); res.end('host: not found');
  });
  await new Promise((r) => hostSrv.listen(HOST_PORT, '127.0.0.1', r));

  const h1 = await request(HOST_PORT, '/ds2api/healthz');
  assert(h1.status === 200, `宿主反代 /ds2api/healthz → ${h1.status}`);
  const h2 = await request(HOST_PORT, '/ds2api/admin');
  assert(h2.status === 200 && h2.body.includes('<html'), `宿主反代 /ds2api/admin → ${h2.status}（SPA HTML）`);
  // /v1/models 为公开路由；鉴权在 chat/completions 内执行
  const chatBody = JSON.stringify({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }], stream: false });
  const chatHeaders = { 'content-type': 'application/json' };
  const h4a = await request(HOST_PORT, '/ds2api/v1/chat/completions', chatHeaders, 'POST', chatBody);
  assert(h4a.status === 401, `未带 key 访问反代 chat → ${h4a.status}（鉴权已启用）`);
  const h4b = await request(HOST_PORT, '/ds2api/v1/chat/completions', { ...chatHeaders, authorization: `Bearer ${plainKey}` }, 'POST', chatBody);
  assert(h4b.status === 429 || h4b.status === 200, `带插件 key 访问反代 chat → ${h4b.status}（通过鉴权，无账号时为 429）`);
  const h5 = await request(HOST_PORT, '/other');
  assert(h5.status === 404, `非插件路径仍归宿主处理 → ${h5.status}`);
  const direct = await request(PORT, '/healthz');
  assert(direct.status === 200, `本机直连 /healthz → ${direct.status}`);

  // ---- 4) 优雅停止 ----
  await plugin.deactivate();
  let stopped = false;
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try { await request(PORT, '/healthz'); } catch { stopped = true; break; }
  }
  assert(stopped, 'deactivate 后本机服务已停止');
  hostSrv.close();

  // ===== 兼容模式（activate/deactivate）：无 llm 服务也要能跑 =====
  const plugin2 = require('../index.js');
  await plugin2.activate({ config: { port: 22344, adminKey: 'sk-admin-test', dataDir: DATA_LEGACY, binaryPath: BIN }, sidebar: { registerView: () => {} } });
  const legacy = await request(22344, '/healthz');
  assert(legacy.status === 200, `兼容模式 activate → /healthz ${legacy.status}`);
  const legacyKey = JSON.parse(fs.readFileSync(path.join(DATA_LEGACY, 'plugin-key.json'), 'utf8')).key;
  const lbody = JSON.stringify({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }], stream: false });
  const legacyNoKey = await request(22344, '/v1/chat/completions', { 'content-type': 'application/json' }, 'POST', lbody);
  assert(legacyNoKey.status === 401, `兼容模式无 key → ${legacyNoKey.status}`);
  const legacyModels = await request(22344, '/v1/chat/completions', { 'content-type': 'application/json', authorization: `Bearer ${legacyKey}` }, 'POST', lbody);
  assert(legacyModels.status === 429, `兼容模式插件 key 自举生效 → ${legacyModels.status}（通过鉴权）`);
  await plugin2.deactivate();
  let stopped2 = false;
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try { await request(22344, '/healthz'); } catch { stopped2 = true; break; }
  }
  assert(stopped2, '兼容模式 deactivate 已停止');

  // ===== 旧式宿主（仅 server.use、无 llm 服务）：应降级为独立端口 + use 挂载 =====
  const plugin3 = require('../index.js');
  const usedRoutes = [];
  const ctx3 = {
    inject(deps, cb) {
      if (deps[0] === 'webServer') cb({ webServer: { use: (p, fn) => usedRoutes.push({ p, fn }) } });
    },
  };
  await plugin3.apply(ctx3, { port: 22345, adminKey: 'sk-admin-test', dataDir: DATA_USE, binaryPath: BIN });
  assert(usedRoutes.length === 1 && usedRoutes[0].p === '/ds2api', 'webServer.use(path, fn) 旧形态挂载兼容');
  const useHostPort = 22346;
  const useSrv = http.createServer((req, res) => {
    const hit = usedRoutes.find((r) => r.p === '/ds2api' && plugin3.__internal.matchesPrefix(req.url, r.p));
    if (hit) return hit.fn(req, res);
    res.writeHead(404); res.end('host: not found');
  });
  await new Promise((r) => useSrv.listen(useHostPort, '127.0.0.1', r));
  const u1 = await request(useHostPort, '/ds2api/healthz');
  assert(u1.status === 200, `use 形态宿主反代 /ds2api/healthz → ${u1.status}`);
  await plugin3.deactivate();
  let stopped3 = false;
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try { await request(22345, '/healthz'); } catch { stopped3 = true; break; }
  }
  assert(stopped3, '无 llm 宿主场景 deactivate 已停止');
  useSrv.close();

  console.log('\n全部端到端断言通过 ✅');
  process.exit(0);
})().catch((err) => { console.error('❌ E2E 失败:', err.message); process.exit(1); });
