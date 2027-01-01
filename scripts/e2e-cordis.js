/**
 * SPDX-License-Identifier: MITNC-1.0
 * Copyright (c) 2026 dailylights — original dsh-ds2api contribution (MIT + NO CLAUDE).
 *
 * cordis 双模式 + 模型供应商 + 凭据注入 + 原生面板 API 端到端测试（模拟宿主）
 *  - apply（cordis）：模型供应商路由注册、模型发现、webServer.register({kind:'prefix'})
 *  - 插件 API key 自举 → 自动注入宿主 credentials（DS2API_API_KEY）
 *  - 面板 API（/api/ds2api/）：状态、模型、设置保存、账号启停、重启、key 管理（同源校验）
 *  - credentials/reference-updated 事件 → 同步 config.json 并重启服务
 *  - 兼容模式（activate/deactivate）回归
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const BIN = path.resolve(__dirname, '../bin/ds2api-linux-amd64');
const DATA_CORDIS = '/tmp/dsh-ds2api-cordis';
const DATA_LEGACY = '/tmp/dsh-ds2api-legacy';
const DATA_USE = '/tmp/dsh-ds2api-usehost';

delete process.env.DS2API_API_KEY;
// 网页登录捕获端点在本地测试中不做真实上游校验
process.env.DS2API_LOGIN_VERIFY = 'false';

function resetDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function request(port, p, headers = {}, method = 'GET', body = '') {
  const clean = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined) clean[k] = v;
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: clean, timeout: 8000 }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, body: text, headers: res.headers }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    if (body) req.write(body);
    req.end();
  });
}

function hashKey(plain) {
  return 'sha256:' + crypto.createHash('sha256').update(String(plain).trim()).digest('hex');
}

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    if (Date.now() > deadline) throw new Error(`等待超时: ${label}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

(async () => {
  const plugin = require('../index.js');
  const assert = (cond, msg) => { if (!cond) throw new Error('断言失败: ' + msg); console.log('✅', msg); };

  resetDir(DATA_CORDIS);
  resetDir(DATA_LEGACY);
  resetDir(DATA_USE);

  // ---- 0) 凭据解析优先级（宿主凭据 > 环境变量 > 自举 key，自动注入）----
  {
    const { resolveCredentialKey, CREDENTIAL_NAME } = require('../lib/credential');
    const { ensurePluginKey } = require('../lib/key');
    const UNIT = '/tmp/dsh-ds2api-cred-unit';
    const prepare = (bootKey) => {
      resetDir(UNIT);
      fs.writeFileSync(path.join(UNIT, 'plugin-key.json'), JSON.stringify({ key: bootKey, hash: hashKey(bootKey), createdAt: new Date().toISOString() }));
      ensurePluginKey(UNIT);
    };
    const readCfg = () => JSON.parse(fs.readFileSync(path.join(UNIT, 'config.json'), 'utf8'));
    const boot = 'sk-ds2-boot-' + crypto.randomBytes(8).toString('hex');

    // (a) 无凭据、无环境变量 → 自举 key
    prepare(boot);
    const a = await resolveCredentialKey({ ctx: undefined, dataDir: UNIT, bootstrapKey: boot, env: {} });
    assert(a.key === boot && a.source === 'plugin-key' && a.injected === false, '凭据解析：无宿主凭据/环境变量 → 使用自举 key');
    assert((readCfg().api_keys || []).some((it) => it.name === 'dsh-ds2api-plugin' && it.key === hashKey(boot)), '凭据解析：config.json 使用自举条目标记哈希');

    // (b) 宿主凭据为空 + 环境变量有值 → 环境变量，且不调用 set（不污染宿主凭据）
    prepare(boot);
    let setCalls = 0;
    const seamEmpty = { async resolve() { return undefined; }, async set() { setCalls += 1; } };
    const envKey = 'sk-env-' + crypto.randomBytes(8).toString('hex');
    const envCtx = { get: (name) => (name === 'credentials' ? seamEmpty : undefined) };
    const b = await resolveCredentialKey({ ctx: envCtx, dataDir: UNIT, bootstrapKey: boot, env: { [CREDENTIAL_NAME]: envKey } });
    assert(b.key === envKey && b.source === 'env' && setCalls === 0, '凭据解析：环境变量优先于自举 key，且不改动宿主凭据');
    assert((readCfg().api_keys || []).some((it) => it.name === 'dsh-ds2api-credential' && it.key === hashKey(envKey)), '凭据解析：环境变量 key 以凭证条目写入 config.json');
    assert(!(readCfg().api_keys || []).some((it) => it.name === 'dsh-ds2api-plugin'), '凭据解析：外部 key 生效时自举条目被移除');

    // (c) 宿主凭据已有值 → 最高优先级，不覆盖、不再 set
    prepare(boot);
    let setCalls2 = 0;
    const storedKey = 'sk-stored-' + crypto.randomBytes(8).toString('hex');
    const seamStored = { async resolve() { return storedKey; }, async set() { setCalls2 += 1; } };
    const storedCtx = { get: (name) => (name === 'credentials' ? seamStored : undefined) };
    const c = await resolveCredentialKey({ ctx: storedCtx, dataDir: UNIT, bootstrapKey: boot, env: { [CREDENTIAL_NAME]: envKey } });
    assert(c.key === storedKey && c.source === 'credentials' && setCalls2 === 0, '凭据解析：宿主凭据优先于环境变量，且不覆盖已有值');

    // (d) 全空 + 自动注入 → 把自举 key 写入宿主凭据服务
    prepare(boot);
    const injectedValues = [];
    const seamInject = { async resolve() { return undefined; }, async set(name, value) { injectedValues.push({ name, value }); } };
    const injectCtx = { get: (name) => (name === 'credentials' ? seamInject : undefined) };
    const d = await resolveCredentialKey({ ctx: injectCtx, dataDir: UNIT, bootstrapKey: boot, env: {} });
    assert(d.key === boot && d.source === 'plugin-key' && d.injected === true, '凭据解析：全空时自动注入自举 key 到宿主凭据');
    assert(injectedValues.length === 1 && injectedValues[0].name === CREDENTIAL_NAME && injectedValues[0].value === boot, '凭据解析：自动注入使用标准凭据名 DS2API_API_KEY');

    // (e) 自动注入关闭（refresh 场景）不调用 set
    prepare(boot);
    let setCalls3 = 0;
    const seamNoInject = { async resolve() { return undefined; }, async set() { setCalls3 += 1; } };
    const e = await resolveCredentialKey({ ctx: { get: (name) => (name === 'credentials' ? seamNoInject : undefined) }, dataDir: UNIT, bootstrapKey: boot, env: {}, autoInject: false });
    assert(e.key === boot && e.injected === false && setCalls3 === 0, '凭据解析：autoInject=false 时不写入宿主凭据（避免清除后又被写回）');
    fs.rmSync(UNIT, { recursive: true, force: true });
  }

  // ===== 模拟 cordis 宿主（llm + credentials + 新版 webServer.register API）=====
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
  const credentialValues = new Map();
  const credentialLog = { set: [], unset: [], resolve: [] };
  const credentials = {
    async resolve(name) {
      credentialLog.resolve.push(name);
      return credentialValues.get(name);
    },
    async set(name, value) {
      credentialLog.set.push({ name, value });
      credentialValues.set(name, value);
    },
    async unset(name) {
      credentialLog.unset.push(name);
      credentialValues.delete(name);
    },
    async describe(name) {
      const value = credentialValues.get(name);
      return value === undefined ? { configured: false, source: 'missing' } : { configured: true, source: 'user-file' };
    },
  };
  const credentialsListeners = {};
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
    get(service) {
      if (service === 'credentials') return credentials;
      if (service === 'llm') return llm;
      return undefined;
    },
    on(event, handler) {
      (credentialsListeners[event] || (credentialsListeners[event] = [])).push(handler);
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

  // ---- 2) 插件 key 自举 + 宿主凭据自动注入 ----
  const keyFile = path.join(DATA_CORDIS, 'plugin-key.json');
  assert(fs.existsSync(keyFile), 'plugin-key.json 已生成');
  const plainKey = JSON.parse(fs.readFileSync(keyFile, 'utf8')).key;
  const cfgFile = path.join(DATA_CORDIS, 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  const pluginEntry = (cfg.api_keys || []).find((it) => it.name === 'dsh-ds2api-plugin');
  assert(pluginEntry && /^sha256:[0-9a-f]{64}$/.test(pluginEntry.key), 'config.json 写入哈希形式插件 key（非明文）');
  assert(!JSON.stringify(cfg).includes(plainKey), 'config.json 不含明文 key');
  assert(credentialLog.set.some((s) => s.name === 'DS2API_API_KEY' && s.value === plainKey), '自举 key 已自动注入宿主凭据体系（DS2API_API_KEY）');
  assert((fs.statSync(keyFile).mode & 0o777) === 0o600, 'plugin-key.json 权限 0600');

  // ---- 3) webServer 挂载（register 形态）----
  const proxyPrefix = prefixes.find((r) => r.p === '/ds2api');
  const panelPrefix = prefixes.find((r) => r.p === '/api/ds2api');
  const adminPrefix = prefixes.find((r) => r.p === '/admin');
  const loginPrefix = prefixes.find((r) => r.p === '/login');
  const loginFallbackPrefix = prefixes.find((r) => r.p === '/login/fallback');
  const cdPrefix = prefixes.find((r) => r.p === '/cd');
  const apiV0Prefix = prefixes.find((r) => r.p === '/api/v0');
  assert(
    prefixes.length === 8 && proxyPrefix && panelPrefix && adminPrefix && loginPrefix && loginFallbackPrefix && prefixes.some((r) => r.p === '/sign_in') && cdPrefix && apiV0Prefix && !prefixes.some((r) => ['/static', '/manifest.json', '/favicon.ico'].includes(r.p)),
    'webServer.register({kind:prefix}) 挂载 8 个必要前缀（含 /login /login/fallback /sign_in /cd /api/v0），不抢注 /static /manifest.json /favicon.ico'
  );
  const hostSrv = http.createServer((req, res) => {
    const pathname = (req.url || '').split('?')[0];
    const hit = prefixes.find((r) => plugin.__internal.matchesPrefix(pathname, r.p));
    if (hit) return hit.fn(req, res);
    res.writeHead(404); res.end('host: not found');
  });
  await new Promise((r) => hostSrv.listen(HOST_PORT, '127.0.0.1', r));

  const h1 = await request(HOST_PORT, '/ds2api/healthz');
  assert(h1.status === 200, `宿主反代 /ds2api/healthz → ${h1.status}`);
  const h2 = await request(HOST_PORT, '/ds2api/admin');
  assert(h2.status === 302 && h2.headers.location === '/admin', `旧地址 /ds2api/admin → ${h2.status} ${h2.headers.location}（302 到 /admin）`);
  // 管理台根路径直通：HTML 引用的绝对 /admin/... 资源必须在宿主上全部可加载（否则页面白屏）
  const adminPage = await request(HOST_PORT, '/admin');
  assert(adminPage.status === 200 && adminPage.body.includes('<html'), `宿主 /admin 管理台 SPA HTML → ${adminPage.status}`);
  const assetRefs = [...adminPage.body.matchAll(/(?:src|href)="(\/admin\/[^"]+)"/g)].map((m) => m[1]);
  assert(
    assetRefs.length >= 2 && assetRefs.some((u) => u.endsWith('.js')) && assetRefs.some((u) => u.endsWith('.css')),
    `管理台 HTML 引用 ${assetRefs.length} 个绝对 /admin/ 资源（与前端写死路径一致）`
  );
  let assetsOk = 0;
  for (const ref of assetRefs) {
    const r = await request(HOST_PORT, ref);
    if (r.status === 200) assetsOk += 1;
  }
  assert(assetsOk === assetRefs.length, `管理台全部静态资源经宿主 /admin 加载成功（${assetsOk}/${assetRefs.length}，JS/CSS/favicon）`);
  const adminJsRef = assetRefs.find((u) => u.endsWith('.js'));
  const adminJs = await request(HOST_PORT, adminJsRef);
  assert(adminJs.body.includes('/admin/login'), '管理台 JS 内容原样透传（接口路径 /admin/login 未被改写）');
  const adminApi = await request(HOST_PORT, '/admin/version', { authorization: 'Bearer sk-admin-test' });
  assert(adminApi.status === 200 && adminApi.body.includes('current_version'), `管理台 API 经宿主 /admin 直通 → ${adminApi.status}`);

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

  // ---- 4) 原生面板 API（/api/ds2api/）----
  const baseHeaders = { host: `127.0.0.1:${HOST_PORT}`, origin: `http://127.0.0.1:${HOST_PORT}`, 'content-type': 'application/json' };
  const panel = (body, headers = {}) => request(HOST_PORT, '/api/ds2api/', { ...baseHeaders, ...headers }, 'POST', JSON.stringify(body));
  const panelJson = async (body, headers) => {
    const res = await panel(body, headers);
    let data = null;
    try { data = JSON.parse(res.body); } catch {}
    return { ...res, data };
  };

  // 安全：跨源拒绝；缺 Origin 但 loopback 放行；GET 拒绝
  const evil = await panel({ action: 'status' }, { origin: 'https://evil.example' });
  assert(evil.status === 403, `面板 API 跨源请求被拒绝 → ${evil.status}`);
  const noOrigin = await panelJson({ action: 'status' }, { origin: undefined, host: `127.0.0.1:${HOST_PORT}` });
  assert(noOrigin.status === 200 && noOrigin.data && noOrigin.data.ok === true, '面板 API 缺 Origin + loopback 放行（桌面转发兼容）');
  const getPanel = await request(HOST_PORT, '/api/ds2api/', { ...baseHeaders }, 'GET');
  assert(getPanel.status === 405, `面板 API 非 POST 拒绝 → ${getPanel.status}`);

  const st = await panelJson({ action: 'status' });
  assert(st.status === 200 && st.data.ok === true, `面板 status → ${st.status}`);
  const sd = st.data;
  assert(sd.service && sd.service.ok === true && sd.service.port === PORT, '面板状态含服务运行信息');
  assert(
    sd.service.mounted === true && sd.service.mountPath === '/ds2api' && sd.service.adminPath === '/admin' && sd.service.adminAlias === '/ds2api/admin',
    '面板状态含宿主反代路径（管理台 /admin，旧地址 /ds2api/admin 自动跳转）'
  );
  assert(sd.service.loginPath === '/login' && sd.upgrade && sd.upgrade.pending === false, '面板状态含网页登录入口且运行版本与磁盘一致');
  assert(sd.key && sd.key.configured === true && sd.key.source === 'plugin-key' && sd.key.autoInjected === true, '面板状态显示 key 已配置且已自动注入宿主凭据');
  assert(sd.key.masked && !sd.key.masked.includes(plainKey), '面板状态只返回掩码 key，不泄露明文');
  assert(Array.isArray(sd.models) && sd.models.some((m) => m.id === 'deepseek-v4-flash'), '面板状态含模型目录');
  assert(sd.settings && sd.settings.defaultMaxTokens === 8192 && sd.settings.requestTimeoutMs === 300000, '面板状态含默认设置');
  assert(sd.admin && sd.admin.ok === true, `面板经 adminKey 访问管理端成功: ${sd.admin && sd.admin.ok}`);
  assert(sd.accounts && sd.accounts.total === 0 && Array.isArray(sd.accounts.items), '面板状态含账号列表（初始 0 个）');

  // 设置保存
  const savedSettings = await panelJson({ action: 'save-settings', patch: { defaultMaxTokens: 4096, requestTimeoutMs: 120000 } });
  assert(savedSettings.status === 200 && savedSettings.data.settings.defaultMaxTokens === 4096 && savedSettings.data.settings.requestTimeoutMs === 120000, '面板 save-settings 生效');
  const settingsFile = path.join(DATA_CORDIS, 'settings.json');
  assert(fs.existsSync(settingsFile) && JSON.parse(fs.readFileSync(settingsFile, 'utf8')).defaultMaxTokens === 4096, 'settings.json 已落盘');
  const afterSettings = await adapter.listModels('ds2api');
  assert(afterSettings[0].defaultMaxTokens === 4096, '新设置即时作用于模型元数据（defaultMaxTokens=4096）');
  assert((fs.statSync(settingsFile).mode & 0o777) === 0o600, 'settings.json 权限 0600');

  // key 管理：保存自定义 key → 重启 → 旧 key 失效、新 key 生效
  const custom1 = 'sk-user-custom-1-' + crypto.randomBytes(8).toString('hex');
  const setKeyRes = await panelJson({ action: 'set-key', key: custom1 });
  assert(setKeyRes.status === 200 && setKeyRes.data.ok === true && setKeyRes.data.keyChanged === true && setKeyRes.data.restarted === true, '面板 set-key 写入凭据并重启服务');
  assert(credentialValues.get('DS2API_API_KEY') === custom1, 'set-key 写入了宿主凭据体系');
  const cfgAfterSet = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  const credEntry = (cfgAfterSet.api_keys || []).find((it) => it.name === 'dsh-ds2api-credential');
  assert(credEntry && credEntry.key === hashKey(custom1), 'config.json 改为凭证哈希条目（dsh-ds2api-credential）');
  assert(!(cfgAfterSet.api_keys || []).some((it) => it.name === 'dsh-ds2api-plugin'), '生效 key 为外部凭证时移除自举 key 条目（旧 key 不再被接受）');
  const oldKeyAfterSet = await request(HOST_PORT, '/ds2api/v1/chat/completions', { ...chatHeaders, authorization: `Bearer ${plainKey}` }, 'POST', chatBody);
  assert(oldKeyAfterSet.status === 401, `set-key 后旧自举 key 访问 chat → ${oldKeyAfterSet.status}`);
  const newKeyAfterSet = await request(HOST_PORT, '/ds2api/v1/chat/completions', { ...chatHeaders, authorization: `Bearer ${custom1}` }, 'POST', chatBody);
  assert(newKeyAfterSet.status === 429 || newKeyAfterSet.status === 200, `set-key 后新 key 访问 chat → ${newKeyAfterSet.status}（通过鉴权）`);

  // 外部凭据变更事件（如设置页保存）→ 自动同步并重启
  const custom2 = 'sk-user-custom-2-' + crypto.randomBytes(8).toString('hex');
  credentialValues.set('DS2API_API_KEY', custom2);
  for (const handler of credentialsListeners['credentials/reference-updated'] || []) handler();
  await waitFor(async () => {
    const res = await request(HOST_PORT, '/ds2api/v1/chat/completions', { ...chatHeaders, authorization: `Bearer ${custom1}` }, 'POST', chatBody);
    return res.status === 401;
  }, 20000, 'credentials/reference-updated 后服务重启');
  const cfgAfterEvent = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  const credEntry2 = (cfgAfterEvent.api_keys || []).find((it) => it.name === 'dsh-ds2api-credential');
  assert(credEntry2 && credEntry2.key === hashKey(custom2), 'credentials 事件触发后 config.json 哈希已同步为最新 key');
  const custom2Chat = await request(HOST_PORT, '/ds2api/v1/chat/completions', { ...chatHeaders, authorization: `Bearer ${custom2}` }, 'POST', chatBody);
  assert(custom2Chat.status === 429 || custom2Chat.status === 200, `外部凭据变更后新 key 通过鉴权 → ${custom2Chat.status}`);
  const stAfterEvent = await panelJson({ action: 'status' });
  assert(stAfterEvent.data.key.source === 'credentials' && stAfterEvent.data.service.ok === true, '外部凭据变更后面板状态正确（source=credentials）');

  // 清除自定义 key → 回退自举 key
  const clearRes = await panelJson({ action: 'clear-key' });
  assert(clearRes.status === 200 && clearRes.data.ok === true && clearRes.data.keyChanged === true && clearRes.data.restarted === true, '面板 clear-key 恢复自举 key 并重启');
  assert(!credentialValues.has('DS2API_API_KEY'), 'clear-key 已从宿主凭据体系移除 key');
  const stAfterClear = await panelJson({ action: 'status' });
  assert(stAfterClear.data.key.source === 'plugin-key', '清除后 key 来源回到插件自举');
  const cfgAfterClear = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  assert((cfgAfterClear.api_keys || []).some((it) => it.name === 'dsh-ds2api-plugin' && it.key === hashKey(plainKey)), 'config.json 恢复自举 key 条目');
  assert(!(cfgAfterClear.api_keys || []).some((it) => it.name === 'dsh-ds2api-credential'), 'config.json 移除凭证条目');
  const pluginKeyBack = await request(HOST_PORT, '/ds2api/v1/chat/completions', { ...chatHeaders, authorization: `Bearer ${plainKey}` }, 'POST', chatBody);
  assert(pluginKeyBack.status === 429 || pluginKeyBack.status === 200, `清除后自举 key 恢复通过鉴权 → ${pluginKeyBack.status}`);
  const custom2AfterClear = await request(HOST_PORT, '/ds2api/v1/chat/completions', { ...chatHeaders, authorization: `Bearer ${custom2}` }, 'POST', chatBody);
  assert(custom2AfterClear.status === 401, `清除后原自定义 key 失效 → ${custom2AfterClear.status}`);

  // 账号启停（经管理端添加测试账号后，由面板切换禁用状态）
  const adminHeaders = { authorization: 'Bearer sk-admin-test', 'content-type': 'application/json' };
  const addAcc = await request(PORT, '/admin/accounts', adminHeaders, 'POST', JSON.stringify({ email: 'panel-e2e@example.com', password: 'x' }));
  assert(addAcc.status === 200, `测试账号添加成功 → ${addAcc.status}`);
  const stWithAcc = await panelJson({ action: 'status' });
  assert(stWithAcc.data.accounts.total === 1 && stWithAcc.data.accounts.items[0].disabled === false, '面板状态读到新增账号（启用中）');
  const toggleRes = await panelJson({ action: 'toggle-account', identifier: 'panel-e2e@example.com', disabled: true });
  assert(toggleRes.status === 200 && toggleRes.data.ok === true && toggleRes.data.toggled.disabled === true, '面板 toggle-account 禁用账号成功');
  const stToggled = await panelJson({ action: 'status' });
  assert(stToggled.data.accounts.items[0].disabled === true, '禁用状态已持久并反映到账号列表');
  const toggleBack = await panelJson({ action: 'toggle-account', identifier: 'panel-e2e@example.com', disabled: false });
  assert(toggleBack.status === 200 && toggleBack.data.accounts.items[0].disabled === false, '面板 toggle-account 重新启用成功');
  const missingToggle = await panelJson({ action: 'toggle-account', identifier: 'nobody@example.com', disabled: true });
  assert(missingToggle.status === 404 && missingToggle.data.ok === false, '不存在的账号 toggle 返回 404 错误');
  const delAcc = await request(PORT, '/admin/accounts/panel-e2e%40example.com', adminHeaders, 'DELETE');
  assert(delAcc.status === 200, `测试账号清理成功 → ${delAcc.status}`);



  // 重启动作：pid 变化且服务恢复健康
  const pidBefore = (await panelJson({ action: 'status' })).data.service.pid;
  const restartRes = await panelJson({ action: 'restart' });
  assert(restartRes.status === 200 && restartRes.data.ok === true && restartRes.data.restarted === true, '面板 restart 成功');
  const stAfterRestart = await panelJson({ action: 'status' });
  assert(stAfterRestart.data.service.ok === true && stAfterRestart.data.service.pid !== pidBefore, `restart 后进程换新（pid ${pidBefore} → ${stAfterRestart.data.service.pid}）`);

  // ---- 5) 优雅停止 ----
  // 同源网页登录通道：/login/status 可达，/login/capture 自动把 token+cookies 写入账号池
  const loginStatus = await request(HOST_PORT, '/login/status');
  assert(
    loginStatus.status === 200 && loginStatus.body.includes('capture_path') &&
      loginStatus.body.includes('state_path') && loginStatus.body.includes('diagnose_path') &&
      loginStatus.body.includes('tokens_check_path'),
    `宿主 /login/status → ${loginStatus.status}（含书签/诊断/登录态端点）`
  );
  const bodyBefore = JSON.parse(fs.readFileSync(path.join(DATA_CORDIS, 'config.json'), 'utf8'));
  const captureBody = JSON.stringify({
    token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature_padding_12345',
    cookies: 'cf_clearance=tok1; session=abc',
    device_id: '11111111-2222-4333-8444-555555555555',
    email: 'weblogin@example.com',
    name: '网页登录',
  });
  const captured = await request(
    HOST_PORT,
    '/login/capture',
    { 'content-type': 'application/json', origin: `http://127.0.0.1:${HOST_PORT}` },
    'POST',
    captureBody
  );
  assert(captured.status === 200 && captured.body.includes('weblogin@example.com'), `宿主 /login/capture 自动入库 → ${captured.status}`);
  assert(!captured.body.includes('eyJhbGci'), '捕获响应不回显明文 token');
  const bodyAfter = JSON.parse(fs.readFileSync(path.join(DATA_CORDIS, 'config.json'), 'utf8'));
  const added = (bodyAfter.accounts || []).find((a) => a.email === 'weblogin@example.com');
  assert(
    (bodyBefore.accounts || []).length + 1 === (bodyAfter.accounts || []).length &&
      added && added.cookies === 'cf_clearance=tok1; session=abc',
    '捕获的 token 与 cookies 已持久化到 config.json 账号池'
  );
  const capturedForeign = await request(
    HOST_PORT,
    '/login/capture',
    { 'content-type': 'application/json', origin: 'https://evil.example' },
    'POST',
    captureBody
  );
  assert(capturedForeign.status === 403, `跨源捕获被拒绝 → ${capturedForeign.status}`);

  // 书签一键回传：一次性 state + 跨域授权，重放拒绝
  const stateRes = await request(HOST_PORT, '/login/capture-state');
  const stateData = JSON.parse(stateRes.body);
  assert(
    stateRes.status === 200 && typeof stateData.state === 'string' && stateData.state.length >= 16 &&
      String(stateData.bookmarklet || '').includes('__DS2_ENDPOINT__'),
    '书签回传 /login/capture-state 签发一次性 state 与 bookmarklet'
  );
  const bmBody = JSON.stringify({
    token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature_padding_99887',
    cookies: 'cf_clearance=bookmarklet',
    name: '书签回传',
    email: 'bookmarklet@example.com',
  });
  const bmCapture = await request(
    HOST_PORT,
    `/login/capture?state=${encodeURIComponent(stateData.state)}`,
    { 'content-type': 'text/plain', origin: 'https://chat.deepseek.com' },
    'POST',
    bmBody
  );
  assert(bmCapture.status === 200 && bmCapture.body.includes('bookmarklet@example.com'), `书签跨域回传入库 → ${bmCapture.status}`);
  const bmReplay = await request(
    HOST_PORT,
    `/login/capture?state=${encodeURIComponent(stateData.state)}`,
    { 'content-type': 'text/plain', origin: 'https://chat.deepseek.com' },
    'POST',
    bmBody
  );
  assert(bmReplay.status === 403, `一次性 state 重放被拒绝 → ${bmReplay.status}`);
  const diag = await request(HOST_PORT, '/login/diagnose');
  assert(diag.status === 200 && diag.body.includes('active_proxy') && diag.body.includes('reason'), `出口诊断 /login/diagnose → ${diag.status}`);
  const tokCheck = await request(HOST_PORT, '/login/tokens/check');
  assert(tokCheck.status === 200 && tokCheck.body.includes('expired_count'), `登录态检测 /login/tokens/check → ${tokCheck.status}`);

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
  assert(
    usedRoutes.length === 8 &&
      usedRoutes.some((r) => r.p === '/ds2api') &&
      usedRoutes.some((r) => r.p === '/api/ds2api') &&
      usedRoutes.some((r) => r.p === '/admin') &&
      usedRoutes.some((r) => r.p === '/login') &&
      usedRoutes.some((r) => r.p === '/login/fallback') &&
      usedRoutes.some((r) => r.p === '/cd') &&
      usedRoutes.some((r) => r.p === '/api/v0'),
    'webServer.use(path, fn) 旧形态挂载兼容（/ds2api + /api/ds2api + /admin + 网页登录同源路由 + /login/fallback）'
  );
  const useHostPort = 22346;
  const useSrv = http.createServer((req, res) => {
    const pathname = (req.url || '').split('?')[0];
    const hit = usedRoutes.find((r) => plugin3.__internal.matchesPrefix(pathname, r.p));
    if (hit) return hit.fn(req, res);
    res.writeHead(404); res.end('host: not found');
  });
  await new Promise((r) => useSrv.listen(useHostPort, '127.0.0.1', r));
  const u1 = await request(useHostPort, '/ds2api/healthz');
  assert(u1.status === 200, `use 形态宿主反代 /ds2api/healthz → ${u1.status}`);
  const u1b = await request(useHostPort, '/admin');
  assert(u1b.status === 200 && u1b.body.includes('<html'), `use 形态宿主 /admin 管理台 HTML → ${u1b.status}`);
  const u2 = await request(useHostPort, '/api/ds2api/', { host: `127.0.0.1:${useHostPort}`, origin: `http://127.0.0.1:${useHostPort}`, 'content-type': 'application/json' }, 'POST', JSON.stringify({ action: 'status' }));
  const u2data = (() => { try { return JSON.parse(u2.body); } catch { return null; } })();
  assert(u2.status === 200 && u2data && u2data.ok === true && u2data.service.ok === true, 'use 形态宿主面板 API 可用');
  await plugin3.deactivate();
  let stopped3 = false;
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try { await request(22345, '/healthz'); } catch { stopped3 = true; break; }
  }
  assert(stopped3, '无 llm 宿主场景 deactivate 已停止');
  useSrv.close();

  // ===== 严格 cordis 宿主（dsh-app 手机端实测形态）：未声明服务属性访问必须抛错 =====
  // 复现 "cannot get property \"llm\" without inject" / "sidebar without inject"：
  // ctx 用 Proxy 拦截属性访问，服务只能经 ctx.get(name) 或 ctx.inject([name], scoped => ...) 取得。
  {
    const DATA_STRICT = '/tmp/dsh-ds2api-strict';
    resetDir(DATA_STRICT);
    const plugin4 = require('../index.js');
    const strictState = { adapters: [], configurable: [], discoveryNs: null, discoveryFn: null, emitted: 0 };
    const strictLlm = {
      registerAdapter(routes, adapter) {
        strictState.adapters.push({ routes, adapter });
        return { dispose() {} };
      },
      registerConfigurableProviders(list) {
        strictState.configurable.push(...list);
      },
      registerModelDiscovery(ns, fn) {
        strictState.discoveryNs = ns;
        strictState.discoveryFn = fn;
      },
      emitAdaptersUpdated() {
        strictState.emitted += 1;
      },
    };
    const strictPrefixes = [];
    const strictSettings = [];
    const strictValues = new Map();
    const strictSeam = {
      async resolve(name) { return strictValues.get(name); },
      async set(name, value) { strictValues.set(name, value); },
      async unset(name) { strictValues.delete(name); },
    };
    const target = {
      fiber: { entry: { options: { id: 'ds2api' } } },
      effect(fn) { return fn(); },
      inject(deps, cb) {
        const name = deps[0];
        if (name === 'llm') {
          const scoped = { llm: strictLlm };
          cb(scoped);
        } else if (name === 'webServer') {
          const scoped = {
            webServer: {
              register(entry) {
                if (entry && entry.kind === 'prefix') strictPrefixes.push({ p: entry.path, fn: entry.handler });
                return { dispose() {} };
              },
            },
          };
          cb(scoped);
        } else if (name === 'settings') {
          cb({ settings: { register: (id) => strictSettings.push(id) } });
        }
        // sidebar 服务在现代宿主不存在：不回调
      },
      get(name) {
        return name === 'credentials' ? strictSeam : undefined;
      },
      on() {},
    };
    const guarded = new Set(['llm', 'sidebar', 'settings', 'webServer', 'credentials']);
    const strictCtx = new Proxy(target, {
      get(obj, prop) {
        if (typeof prop === 'string' && guarded.has(prop)) {
          throw new Error(`cannot get property "${prop}" without inject`);
        }
        return obj[prop];
      },
    });

    const capturedWarn = [];
    const origWarn = console.warn;
    const origError = console.error;
    console.warn = (...args) => { capturedWarn.push(args.join(' ')); };
    console.error = (...args) => { capturedWarn.push(args.join(' ')); };
    try {
      await plugin4.apply(strictCtx, { port: 22347, adminKey: 'sk-admin-test', dataDir: DATA_STRICT, binaryPath: BIN });
    } finally {
      console.warn = origWarn;
      console.error = origError;
    }

    assert(
      strictState.adapters.length === 1 && strictState.adapters[0].routes[0] === 'ds2api',
      '严格 cordis 宿主：模型供应商经 inject 作用域注册成功（不再报 llm without inject）'
    );
    assert(strictState.discoveryNs === 'ds2api' && typeof strictState.discoveryFn === 'function', '严格 cordis 宿主：模型发现回调注册成功');
    const strictModels = await strictState.discoveryFn();
    assert(strictModels.some((m) => m.id === 'deepseek-v4-flash'), '严格 cordis 宿主：模型发现返回真实模型');
    assert(strictSettings.includes('ds2api'), '严格 cordis 宿主：设置面板入口注册成功');
    assert(
      strictPrefixes.length === 8 &&
        strictPrefixes.some((r) => r.p === '/ds2api') &&
        strictPrefixes.some((r) => r.p === '/api/ds2api') &&
        strictPrefixes.some((r) => r.p === '/admin') &&
        strictPrefixes.some((r) => r.p === '/login') &&
        strictPrefixes.some((r) => r.p === '/login/fallback') &&
        strictPrefixes.some((r) => r.p === '/cd') &&
        strictPrefixes.some((r) => r.p === '/api/v0'),
      '严格 cordis 宿主：webServer 八前缀挂载成功（含网页登录同源路由与 /login/fallback，不抢注通用前缀）'
    );
    assert(strictValues.get('DS2API_API_KEY') !== undefined, '严格 cordis 宿主：自举 key 仍写入宿主凭据体系');
    assert(
      !capturedWarn.some((line) => /模型供应商注册失败|注册视图失败|cannot get property|llm 服务注入失败/.test(line)),
      `严格 cordis 宿主：无 inject 相关报错（warnings=${capturedWarn.length}）`
    );
    const strictHealth = await request(22347, '/healthz');
    assert(strictHealth.status === 200, `严格 cordis 宿主：服务健康 → ${strictHealth.status}`);
    const strictHostPort = 22348;
    const strictSrv = http.createServer((req, res) => {
      const pathname = (req.url || '').split('?')[0];
      const hit = strictPrefixes.find((r) => plugin4.__internal.matchesPrefix(pathname, r.p));
      if (hit) return hit.fn(req, res);
      res.writeHead(404); res.end('host: not found');
    });
    await new Promise((r) => strictSrv.listen(strictHostPort, '127.0.0.1', r));
    const strictPanel = await request(
      strictHostPort,
      '/api/ds2api/',
      { host: `127.0.0.1:${strictHostPort}`, origin: `http://127.0.0.1:${strictHostPort}`, 'content-type': 'application/json' },
      'POST',
      JSON.stringify({ action: 'status' })
    );
    const strictPanelData = (() => { try { return JSON.parse(strictPanel.body); } catch { return null; } })();
    assert(strictPanel.status === 200 && strictPanelData && strictPanelData.ok === true && strictPanelData.service.ok === true, '严格 cordis 宿主：面板 API 经宿主反代可用');
    assert(strictPanelData.key && strictPanelData.key.configured === true, '严格 cordis 宿主：面板状态读到已配置 key');
    await plugin4.deactivate();
    let stopped4 = false;
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      try { await request(22347, '/healthz'); } catch { stopped4 = true; break; }
    }
    assert(stopped4, '严格 cordis 宿主：deactivate 已停止');
    strictSrv.close();
    fs.rmSync(DATA_STRICT, { recursive: true, force: true });
  }

  console.log('\n全部端到端断言通过 ✅');
  process.exit(0);
})().catch((err) => { console.error('❌ E2E 失败:', err.message); process.exit(1); });
