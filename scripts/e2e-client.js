/**
 * SPDX-License-Identifier: MITNC-1.0
 * Copyright (c) 2026 dailylights — original dsh-ds2api contribution (MIT + NO CLAUDE).
 *
 * 原生面板客户端（lib/client.js）单元测试：
 *  - 以宿主 web 端相同的 window.__ModuleLoader__.load 形态加载模块
 *  - 校验 package.json 的 client 声明（exports ./client + dsh.client）
 *  - 校验三个 slot 注册（sidebar.panellist / main / plugins.bundle.config）与 effect 归属
 *  - 用最小假 React 渲染主面板与各页签组件，确认不抛错且关键文案就位
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

function assert(cond, msg) {
  if (!cond) throw new Error('断言失败: ' + msg);
  console.log('✅', msg);
}

function collectText(node, out = []) {
  if (node === null || node === undefined || node === false || node === true) return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, out);
    return out;
  }
  if (typeof node === 'object') {
    if (node.props && node.props.children !== undefined) collectText(node.props.children, out);
    if (node.children) collectText(node.children, out);
  }
  return out;
}

function findInTree(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findInTree(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props && node.props.children !== undefined) findInTree(node.props.children, predicate, out);
  if (node.children) findInTree(node.children, predicate, out);
  return out;
}

(async () => {
  // ---- 0) package.json 的 client 声明 ----
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'));
  assert(/^\d+\.\d+\.\d+$/.test(pkg.version), `package.json 版本 v${pkg.version}`);
  assert(pkg.exports && pkg.exports['./client'] === './lib/client.js', 'exports 暴露 ./client → lib/client.js');
  assert(pkg.dsh && pkg.dsh.client && pkg.dsh.client.platform === 'web' && pkg.dsh.client.immediately === true, 'dsh.client 声明 platform=web, immediately=true');
  assert(Array.isArray(pkg.dsh.client.inject) && pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-slots'), 'dsh.client.inject 声明 ui-slots');
  const pluginJson = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../plugin.json'), 'utf8'));
  assert(pluginJson.version === pkg.version, 'plugin.json 版本与 package.json 一致');

  // ---- 1) 最小假 React / window / document ----
  let created = 0;
  // Tab 选择靠 Panel 的第 3 个 useState（index 2），通过覆盖计数模拟切换页签
  let hookCount = 0;
  let hookOverride = null;
  const noop = () => {};
  const React = {
    createElement(type, props, ...children) {
      created += 1;
      const flat = [];
      const push = (child) => {
        if (Array.isArray(child)) child.forEach(push);
        else if (child !== null && child !== undefined && child !== false && child !== true) flat.push(child);
      };
      children.forEach(push);
      return { type, props: { ...(props || {}), children: flat } };
    },
    useState(init) {
      const index = hookCount++;
      const base = typeof init === 'function' ? init() : init;
      if (hookOverride && hookOverride.index === index) return [hookOverride.value, noop];
      return [base, noop];
    },
    useEffect() {},
    useMemo(fn) {
      return fn();
    },
    useCallback(fn) {
      return fn;
    },
    useRef(value) {
      return { current: value };
    },
  };

  const styleEls = [];
  global.document = {
    head: {
      appendChild(el) {
        el.parentNode = this;
        styleEls.push(el);
      },
    },
    createElement(tag) {
      return { tag, dataset: {}, textContent: '', parentNode: null, remove() { this.parentNode = null; } };
    },
    querySelector() {
      return null;
    },
    body: { hasAttribute: () => false },
    documentElement: { hasAttribute: () => false, classList: { contains: () => false } },
  };
  let captured = null;
  global.window = {
    __ModuleLoader__: {
      load(spec) {
        captured = spec;
      },
    },
    matchMedia: () => ({ matches: false }),
  };

  // ---- 2) 加载模块 ----
  const clientFile = path.resolve(__dirname, '../lib/client.js');
  const src = fs.readFileSync(clientFile, 'utf8');
  assert(/window\.__ModuleLoader__\.load\(/.test(src), 'client.js 使用宿主模块加载器形态（window.__ModuleLoader__.load）');
  assert(/ctx\.slots\.inject\('main'/.test(src), 'client.js 通过 ctx.slots.inject 注册 main 面板');
  assert(/--dsw-alias-/.test(src), 'client.js 使用宿主主题 token（--dsw-alias-*）');
  assert(!/http:\/\/127\.0\.0\.1:22218/.test(src), 'client.js 不硬编码服务端口（数据全部经宿主面板 API）');
  delete require.cache[require.resolve(clientFile)];
  require(clientFile);
  assert(captured && captured.id === 'dsh-ds2api' && typeof captured.factory === 'function', '模块以 id=dsh-ds2api 注册成功');

  let requiredNames = [];
  const mod = captured.factory((name) => {
    requiredNames.push(name);
    if (name === 'react') return React;
    throw new Error(`unexpected require(${name})`);
  });
  assert(Array.isArray(mod.inject) && mod.inject.includes('slots'), '模块 inject 声明包含 slots');
  assert(typeof mod.apply === 'function', '模块导出 apply(ctx)');
  assert(requiredNames.includes('react'), 'factory 依赖宿主提供的 react');

  // ---- 3) 模拟宿主客户端上下文 ----
  const registered = [];
  const effects = [];
  const localeRegs = [];
  const disposers = [];
  const fakeLocale = {
    register(ns, lang, dict) {
      localeRegs.push({ ns, lang, keys: Object.keys(dict) });
      return () => {};
    },
    getSnapshot: () => ({ active: 'zh' }),
    subscribe: () => () => {},
  };
  const ctx = {
    effect(fn, label) {
      effects.push(label);
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    slots: {
      inject(name, factory) {
        return factory();
      },
      register(spec, render) {
        registered.push({ spec, render });
        return () => {
          const idx = registered.findIndex((r) => r.spec === spec);
          if (idx !== -1) registered.splice(idx, 1);
        };
      },
    },
    get(name) {
      if (name === 'locale') return fakeLocale;
      return undefined;
    },
  };
  mod.apply(ctx);

  const names = registered.map((r) => r.spec.name);
  assert(registered.length === 3, `注册了 3 个 slot（实际 ${registered.length}）`);
  assert(names.includes('sidebar.panellist'), '注册 sidebar.panellist 侧边栏入口');
  assert(names.includes('main'), '注册 main 主面板');
  assert(names.includes('plugins.bundle.config'), '注册 plugins.bundle.config 插件页卡片');
  const sidebarSpec = registered.find((r) => r.spec.name === 'sidebar.panellist').spec;
  assert(sidebarSpec.id === 'dsh-ds2api' && typeof sidebarSpec.label === 'function' && sidebarSpec.label() === 'DS2API', '侧边栏入口 id 与 label 正确');
  assert(registered.find((r) => r.spec.name === 'main').spec.key === 'dsh-ds2api', 'main 面板 key 与 sidebar id 对齐');
  assert(effects.some((l) => l.includes('main panel')) && effects.some((l) => l.includes('sidebar entry')), '全部 slot 注册挂在 ctx.effect 生命周期下');
  assert(effects.some((l) => l.includes('styles')), '样式注入挂在 ctx.effect 生命周期下');
  assert(localeRegs.length === 2 && localeRegs.some((r) => r.lang === 'zh') && localeRegs.some((r) => r.lang === 'en'), '中英文 locale 已注册');
  assert(localeRegs[0].keys.length >= 50 && localeRegs[0].keys.length === localeRegs[1].keys.length, '中英文词典键数量一致且覆盖完整');
  assert(styleEls.length === 1 && styleEls[0].textContent.includes('.ds2-root') && styleEls[0].dataset.plugin === 'dsh-ds2api', '样式表已注入（带插件标识）');

  // ---- 4) 渲染各视图（假 React hooks 不执行 effect，不会发网络请求）----
  const sidebarRender = registered.find((r) => r.spec.name === 'sidebar.panellist').render;
  const iconEl = sidebarRender({ size: 18 });
  assert(iconEl && typeof iconEl.type === 'function', '侧边栏渲染函数返回图标组件');
  const iconTree = iconEl.type({ size: 18 });
  assert(iconTree.type === 'svg' && JSON.stringify(iconTree).includes('currentColor'), '侧边栏图标使用 currentColor 跟随主题');

  const mainRender = registered.find((r) => r.spec.name === 'main').render;
  const panelEl = mainRender();
  assert(panelEl && typeof panelEl.type === 'function' && panelEl.props.locale === fakeLocale, 'main 渲染函数返回 Panel 组件并传入 locale');
  const renderPanel = (tab) => {
    hookCount = 0;
    hookOverride = tab && tab !== 'status' ? { index: 2, value: tab } : null;
    const tree = panelEl.type(panelEl.props);
    hookOverride = null;
    hookCount = 0;
    return tree;
  };
  const renderComponent = (node, props) => {
    hookCount = 0;
    hookOverride = null;
    const tree = node.type(props);
    hookCount = 0;
    return tree;
  };
  // 文本收集：顺带展开无状态子组件（Row / Stat 等），便于断言行内文案
  const textOf = (node, depth = 0) => {
    if (node === null || node === undefined || node === false || node === true) return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map((child) => textOf(child, depth)).filter(Boolean).join(' | ');
    if (typeof node !== 'object') return '';
    if (typeof node.type === 'function' && depth < 8) {
      hookCount = 0;
      hookOverride = null;
      return textOf(node.type(node.props), depth + 1);
    }
    const parts = [];
    if (node.props && node.props.children !== undefined) {
      const inner = textOf(node.props.children, depth);
      if (inner) parts.push(inner);
    }
    if (node.children) {
      const inner = textOf(node.children, depth);
      if (inner) parts.push(inner);
    }
    return parts.join(' | ');
  };
  const panelTree = renderPanel('status');
  assert(panelTree.type === 'div' && panelTree.props.className === 'ds2-root', '主面板根节点为 .ds2-root');
  const panelText = collectText(panelTree).join(' | ');
  for (const needle of ['DS2API 服务', '状态', '模型', '账号', '设置', '完整管理台', '刷新', '重启服务']) {
    assert(panelText.includes(needle), `主面板渲染包含「${needle}」`);
  }

  // 各页签组件（从 Panel 树中捕获组件节点，逐一渲染，确认空数据下不抛错）
  const statusNode = findInTree(panelTree, (n) => typeof n.type === 'function' && n.type.name === 'StatusTab')[0];
  assert(statusNode, '状态页签组件被渲染');
  const sampleData = {
    service: { ok: true, pid: 4321, port: 22218, baseURL: 'http://127.0.0.1:22218', mounted: true, mountPath: '/ds2api', adminPath: '/admin' },
    key: { configured: true, source: 'plugin-key', credentialName: 'DS2API_API_KEY', masked: 'sk-ds2…abcd', autoInjected: true },
    settings: { defaultMaxTokens: 8192, requestTimeoutMs: 300000 },
    admin: { ok: true },
    stats: { total: 12, errors: 1, avg_ms: 345, uptime_sec: 190 },
    accounts: { items: [{ identifier: 'a@example.com', name: 'A', disabled: false }], total: 1 },
    models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', contextWindow: 131072, inputModalities: ['text'] }, { id: 'deepseek-v4-vision', name: 'DeepSeek V4 Vision', contextWindow: 131072, inputModalities: ['text', 'image'] }],
  };
  const statusText = textOf(renderComponent(statusNode, { t: statusNode.props.t, data: sampleData }));
  assert(statusText.includes('运行中') && statusText.includes('已配置') && statusText.includes('22218'), '状态页签渲染服务与密钥信息');
  assert(statusText.includes('12') && statusText.includes('345 ms'), '状态页签渲染用量统计');
  const emptyStatus = textOf(renderComponent(statusNode, { t: statusNode.props.t, data: {} }));
  assert(emptyStatus.includes('未运行') && emptyStatus.includes('未配置'), '状态页签在无数据时优雅降级');

  const modelsNode = findInTree(renderPanel('models'), (n) => typeof n.type === 'function' && n.type.name === 'ModelsTab')[0];
  assert(modelsNode, '模型页签组件被渲染');
  const modelsText = textOf(renderComponent(modelsNode, { t: modelsNode.props.t, data: sampleData }));
  assert(modelsText.includes('deepseek-v4-flash') && modelsText.includes('128K'), '模型页签渲染模型清单与上下文窗口');
  const modelsEmpty = textOf(renderComponent(modelsNode, { t: modelsNode.props.t, data: {} }));
  assert(modelsEmpty.includes('未读取到模型目录'), '模型页签空状态提示');

  const accountsNode = findInTree(renderPanel('accounts'), (n) => typeof n.type === 'function' && n.type.name === 'AccountsTab')[0];
  assert(accountsNode, '账号页签组件被渲染');
  const accountsText = textOf(renderComponent(accountsNode, { t: accountsNode.props.t, data: sampleData, act: async () => ({ ok: true }), pending: '' }));
  assert(accountsText.includes('a@example.com') && accountsText.includes('已启用'), '账号页签渲染账号与状态');
  assert(accountsText.includes('网页登录'), '账号页签提供网页登录（自动抓取）入口');
  assert(accountsText.includes('检测登录态') && accountsText.includes('出口诊断'), '账号页签提供登录态检测与出口诊断入口');
  const accountsDiag = textOf(renderComponent(accountsNode, { t: accountsNode.props.t, data: { ...sampleData, diagnose: { active_proxy: '127.0.0.1:7890', reason: 'ok' }, tokensCheck: { expired_count: 2 } }, act: async () => ({ ok: true }), pending: '' }));
  assert(accountsDiag.includes('检测到 2 个账号登录态已过期') && accountsDiag.includes('出口：127.0.0.1:7890'), '账号页签展示过期提醒与出口诊断结果');
  const accountsEmpty = textOf(renderComponent(accountsNode, { t: accountsNode.props.t, data: { accounts: { items: [], total: 0 } }, act: async () => ({ ok: true }), pending: '' }));
  assert(accountsEmpty.includes('还没有 DeepSeek 账号'), '账号页签空状态引导去管理台');
  assert(accountsEmpty.includes('网页登录'), '账号页签空状态也可直接网页登录');

  const settingsNode = findInTree(renderPanel('settings'), (n) => typeof n.type === 'function' && n.type.name === 'SettingsTab')[0];
  assert(settingsNode, '设置页签组件被渲染');
  const settingsEl = renderComponent(settingsNode, { t: settingsNode.props.t, data: sampleData, act: async () => ({ ok: true }), pending: '' });
  const settingsText = textOf(settingsEl);
  assert(settingsText.includes('单次输出上限') && settingsText.includes('请求超时'), '设置页签渲染两项设置');

  const consoleNode = findInTree(renderPanel('console'), (n) => typeof n.type === 'function' && n.type.name === 'ConsoleTab')[0];
  assert(consoleNode, '管理台页签组件被渲染');
  const consoleEl = renderComponent(consoleNode, { t: consoleNode.props.t, data: sampleData, scheme: 'light' });
  const consoleFrames = findInTree(consoleEl, (n) => n.type === 'iframe');
  assert(consoleFrames.length === 1 && consoleFrames[0].props.src === '/admin', '管理台 iframe 走宿主同源 /admin 直通路径');
  const consoleNoSvc = renderComponent(consoleNode, { t: consoleNode.props.t, data: {}, scheme: 'light' });
  assert(textOf(consoleNoSvc).includes('管理台地址不可用'), '管理台页签在地址缺失时给出提示');

  const bundleRender = registered.find((r) => r.spec.name === 'plugins.bundle.config').render;
  const bundleSummary = bundleRender({ view: 'summary' });
  const bundleSummaryText = textOf(renderComponent(bundleSummary, bundleSummary.props));
  assert(bundleSummaryText.includes('未就绪'), '插件页摘要视图在未取到状态时给出未就绪文案');
  const bundleFull = bundleRender({ view: 'full' });
  const bundleFullText = textOf(renderComponent(bundleFull, bundleFull.props));
  assert(bundleFullText.includes('DS2API 服务'), '插件页卡片视图渲染标题');

  // 面板核心数据函数不出现在源码测试之外（由 e2e-cordis 真实覆盖）：这里只验证组件打包完整
  assert(created > 50, `组件树创建元素数量合理（${created}）`);

  console.log('\n客户端面板断言全部通过 ✅');
  process.exit(0);
})().catch((err) => {
  console.error('❌ 客户端面板测试失败:', err.message);
  process.exit(1);
});
