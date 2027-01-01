/*
 * SPDX-License-Identifier: MITNC-1.0
 * Copyright (c) 2026 dailylights — original dsh-ds2api contribution (MIT + NO CLAUDE).
 */

/**
 * DS2API 插件 —— DSH Web 客户端（原生面板，React slots，无 iframe 依赖）。
 *
 * 通过 window.__ModuleLoader__.load 注册为宿主前端模块：
 *  - sidebar.panellist  ：侧边栏入口图标
 *  - main               ：主面板（状态 / 模型 / 账号 / 设置 / 完整管理台）
 *  - plugins.bundle.config ：插件页卡片
 *
 * 面板所有数据来自宿主端 lib/panel.js 的 /api/ds2api/ 接口（同源 POST），
 * 浏览器拿不到 adminKey；配色全部走宿主主题 token（--dsw-alias-*），
 * 亮/暗色切换自动跟随宿主。完整管理台（ds2api 自带 SPA）作为最后一个页签同源嵌入，
 * 仅做 theme color-scheme 同步，默认入口始终是原生面板。
 */
window.__ModuleLoader__.load({
  id: 'dsh-ds2api',
  factory(require) {
    'use strict';

    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useMemo, useRef, useCallback } = React;

    const NS = 'dsh-ds2api';
    const PANEL_ID = 'dsh-ds2api';
    const ROUTE = '/api/ds2api/';

    // ------------------------------------------------------------------ i18n
    const zh = {
      title: 'DS2API 服务',
      subtitle: 'DeepSeek 网页端 → OpenAI 兼容 API · 模型供应商 ds2api',
      refresh: '刷新',
      restart: '重启服务',
      restarting: '重启中…',
      tabStatus: '状态',
      tabModels: '模型',
      tabAccounts: '账号',
      tabSettings: '设置',
      tabConsole: '完整管理台',
      service: '后台服务',
      running: '运行中',
      stopped: '未运行',
      port: '端口',
      pid: '进程 ID',
      address: '本机地址',
      hostProxy: '宿主反代',
      mounted: '已挂载',
      notMounted: '未挂载（未提供 webServer）',
      uptime: '运行时长',
      provider: '模型供应商',
      route: '路由',
      credential: '模型通道密钥',
      credOk: '已配置',
      credMissing: '未配置',
      credName: '凭据名',
      credSource: '来源',
      credMasked: '当前密钥',
      srcPlugin: '插件自举',
      srcCredentials: '宿主凭据',
      srcEnv: '环境变量',
      credAuto: '首次启动已自动写入宿主凭据体系（{name}），装完即用。',
      customKey: '自定义模型通道 key',
      keyHint: '保存自定义 key 会写入宿主凭据体系并重启服务；清除后回退到插件自举 key。',
      setKey: '保存自定义 key',
      clearKey: '清除自定义 key',
      keyPlaceholder: '粘贴新的 API key（sk-...）',
      keySaved: 'key 已更新并生效',
      keyCleared: '已清除自定义 key，恢复插件自举 key',
      keyEmpty: '请输入要保存的 key',
      usage: '用量统计',
      totalRequests: '请求总数',
      errors: '错误数',
      avgLatency: '平均延迟',
      uptimeLabel: '运行时长',
      adminUnavailable: '管理端不可用',
      noStats: '暂无统计数据（需要服务正常且管理端可访问）',
      models: '可用模型',
      modelsHint: '以下模型已注册进 DSH 模型选择器（供应商：DS2API Next）',
      modelId: '模型 ID',
      context: '上下文',
      capabilities: '能力',
      vision: '视觉',
      reasoning: '推理',
      noModels: '未读取到模型目录（服务可能尚未就绪）',
      modelsError: '模型目录读取失败',
      accounts: 'DeepSeek 账号',
      accountsHint: '开关即时生效；添加账号 / Cookie / 代理等操作请前往「完整管理台」',
      accountName: '账号',
      accountState: '状态',
      accountToggle: '启用',
      enabled: '已启用',
      disabled: '已禁用',
      noAccounts: '还没有 DeepSeek 账号——请到「完整管理台」添加账号后再回来。',
      accountsError: '账号列表读取失败',
      browserLogin: '网页登录',
      browserLoginTitle: '网页登录（自动抓取登录态）',
      browserLoginDesc: '在 DeepSeek 官方页面按正常流程登录（支持短信/图形二次验证），完成后自动抓取 Token 与 Cookies 加入账号池，无需复制。',
      browserLoginHint: '密码只在你与 DeepSeek 之间传输，不经过本插件；捕获成功后自动刷新账号列表。',
      browserLoginCaptured: '已从浏览器登录捕获账号',
      browserLoginBlocked: '当前服务出口被 DeepSeek 限制（{reason}），官方登录页会提示「网络异常」。请配置 DS2API_LOGIN_PROXY 更换出口，或按下方书签一键回传。',
      browserLoginRetryDiag: '重新检测出口',
      browserLoginOfficial: '仍打开官方登录页',
      browserLoginCopyBookmark: '复制一键回传书签',
      browserLoginBookmarkCopied: '✓ 已复制书签代码：先保存为书签，登录 DeepSeek 后再点它',
      browserLoginBookmarkSteps: '① 新建书签，网址粘贴上面代码（名称任意）；② 用本浏览器打开 chat.deepseek.com/sign_in 正常登录；③ 在已登录的 DeepSeek 页面点该书签即自动回传。一次性授权 10 分钟有效，过期请重新点「复制一键回传书签」。',
      browserLoginBookmarkFail: '自动复制失败，请长按下方代码全选复制',
      close: '关闭',
      checkTokens: '检测登录态',
      diagnoseEgress: '出口诊断',
      tokensExpired: '检测到 {count} 个账号登录态已过期，请重新网页登录抓取',
      egressSummary: '出口：{proxy} · {reason}',
      upgradePending: '检测到插件文件已更新至 v{disk}，当前运行 v{running}（旧 supervisor 缓存）。请重启 DSH 宿主以加载新版本与新增路由。',
      settings: '设置',
      maxTokens: '单次输出上限（tokens）',
      timeoutMs: '请求超时（毫秒）',
      save: '保存',
      saving: '保存中…',
      saved: '已保存',
      settingsHint: '即时生效，作用于后续经模型供应商发出的请求。',
      console: '完整管理台',
      consoleHint: '添加账号、配置 API Key / 代理 / 设置等完整功能由 DS2API 自带管理台提供（下方同源嵌入）。',
      openInNewTab: '新窗口打开',
      consoleUnavailable: '管理台地址不可用（服务可能尚未就绪）',
      errorPrefix: '出错',
      loading: '加载中…',
      empty: '暂无数据',
      bundleOn: 'DS2API 服务运行中（端口 {port}）',
      bundleOff: 'DS2API 服务未就绪',
      bundleHint: '模型供应商路由 ds2api 已注册；状态、账号与设置请在侧边栏「DS2API 服务」面板查看。',
      keyPlaceholderShort: '输入 API key',
    };
    const en = {
      title: 'DS2API Service',
      subtitle: 'DeepSeek web → OpenAI-compatible API · model provider ds2api',
      refresh: 'Refresh',
      restart: 'Restart service',
      restarting: 'Restarting…',
      tabStatus: 'Status',
      tabModels: 'Models',
      tabAccounts: 'Accounts',
      tabSettings: 'Settings',
      tabConsole: 'Admin console',
      service: 'Background service',
      running: 'Running',
      stopped: 'Stopped',
      port: 'Port',
      pid: 'PID',
      address: 'Local address',
      hostProxy: 'Host proxy',
      mounted: 'Mounted',
      notMounted: 'Not mounted (no webServer)',
      uptime: 'Uptime',
      provider: 'Model provider',
      route: 'Route',
      credential: 'Model-channel key',
      credOk: 'Configured',
      credMissing: 'Missing',
      credName: 'Credential name',
      credSource: 'Source',
      credMasked: 'Current key',
      srcPlugin: 'Plugin bootstrap',
      srcCredentials: 'Host credentials',
      srcEnv: 'Environment',
      credAuto: 'Auto-injected into host credentials ({name}) on first start — ready out of the box.',
      customKey: 'Custom model-channel key',
      keyHint: 'Saving a custom key writes it to host credentials and restarts the service; clearing falls back to the plugin bootstrap key.',
      setKey: 'Save custom key',
      clearKey: 'Clear custom key',
      keyPlaceholder: 'Paste a new API key (sk-...)',
      keySaved: 'Key updated and active',
      keyCleared: 'Custom key cleared; bootstrap key restored',
      keyEmpty: 'Enter a key first',
      usage: 'Usage',
      totalRequests: 'Requests',
      errors: 'Errors',
      avgLatency: 'Avg latency',
      uptimeLabel: 'Uptime',
      adminUnavailable: 'Admin API unavailable',
      noStats: 'No stats yet (service and admin API must be reachable)',
      models: 'Available models',
      modelsHint: 'These models are registered in the DSH model picker (provider: DS2API Next)',
      modelId: 'Model ID',
      context: 'Context',
      capabilities: 'Capabilities',
      vision: 'Vision',
      reasoning: 'Reasoning',
      noModels: 'No model catalogue (service may not be ready)',
      modelsError: 'Failed to load models',
      accounts: 'DeepSeek accounts',
      accountsHint: 'Toggles apply immediately; add accounts / cookies / proxies in the Admin console',
      accountName: 'Account',
      accountState: 'State',
      accountToggle: 'Enabled',
      enabled: 'Enabled',
      disabled: 'Disabled',
      noAccounts: 'No DeepSeek accounts yet — add one in the Admin console and come back.',
      accountsError: 'Failed to load accounts',
      browserLogin: 'Browser Login',
      browserLoginTitle: 'Browser Login (Auto Capture)',
      browserLoginDesc: 'Sign in on the official DeepSeek page as usual (SMS/captcha supported); token and cookies are captured automatically.',
      browserLoginHint: 'Your password only travels between you and DeepSeek; the account list refreshes automatically once captured.',
      browserLoginCaptured: 'Captured account from browser login',
      browserLoginBlocked: 'This service egress is blocked by DeepSeek ({reason}); the official sign-in page shows a generic "Network Error". Configure DS2API_LOGIN_PROXY or use the bookmarklet capture below.',
      browserLoginRetryDiag: 'Recheck egress',
      browserLoginOfficial: 'Open official page anyway',
      browserLoginCopyBookmark: 'Copy one-click capture bookmark',
      browserLoginBookmarkCopied: '✓ Bookmark code copied: save it as a bookmark, then click it after signing in',
      browserLoginBookmarkSteps: '1) Create a bookmark and paste the code above as its URL; 2) Open chat.deepseek.com/sign_in in this browser and sign in; 3) Click the bookmark on the signed-in DeepSeek page to import automatically. The one-time token expires in 10 minutes — click Copy again if needed.',
      browserLoginBookmarkFail: 'Auto-copy failed — long-press the code below to select and copy',
      close: 'Close',
      checkTokens: 'Check sessions',
      diagnoseEgress: 'Diagnose egress',
      tokensExpired: '{count} account session(s) expired — sign in again via Browser Login',
      egressSummary: 'Egress: {proxy} · {reason}',
      upgradePending: 'Plugin files are v{disk} but the running supervisor is v{running}. Restart the DSH host to load the new version and routes.',
      settings: 'Settings',
      maxTokens: 'Max output tokens',
      timeoutMs: 'Request timeout (ms)',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved',
      settingsHint: 'Applies immediately to subsequent requests made through the model provider.',
      console: 'Admin console',
      consoleHint: 'Account management, API keys, proxies and settings live in the bundled DS2API console (embedded below, same-origin).',
      openInNewTab: 'Open in new tab',
      consoleUnavailable: 'Console address unavailable (service may not be ready)',
      errorPrefix: 'Error',
      loading: 'Loading…',
      empty: 'Nothing here yet',
      bundleOn: 'DS2API service is running (port {port})',
      bundleOff: 'DS2API service is not ready',
      bundleHint: 'Model provider route ds2api is registered; open the DS2API panel in the sidebar for status, accounts and settings.',
      keyPlaceholderShort: 'Enter API key',
    };

    const CSS = `
.ds2-root {
  --ds2-bg: var(--dsw-alias-bg-layer-1, #ffffff);
  --ds2-bg2: var(--dsw-alias-bg-layer-2, #f7f8fa);
  --ds2-bg3: var(--dsw-alias-bg-layer-3, #eef0f3);
  --ds2-line: var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.10));
  --ds2-line-soft: var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.05));
  --ds2-text: var(--dsw-alias-label-primary, #0f1115);
  --ds2-text-2: var(--dsw-alias-label-secondary, #61666b);
  --ds2-text-3: var(--dsw-alias-label-tertiary, #81858c);
  --ds2-hover: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, 0.06));
  --ds2-invert-bg: var(--dsw-alias-label-primary, #0f1115);
  --ds2-invert-fg: var(--dsw-alias-label-primary-foreground, #ffffff);
  --ds2-ok: #22c55e;
  --ds2-warn: #f59e0b;
  --ds2-err: #f43f5e;
  --ds2-info: #3b82f6;
  --ds2-radius: 12px;
  --ds2-radius-sm: 8px;
  --ds2-font: var(--dsw-font-family, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  --ds2-mono: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  box-sizing: border-box;
  padding: 20px 24px;
  min-height: 100%;
  background: var(--ds2-bg);
  color: var(--ds2-text);
  font-family: var(--ds2-font);
  font-size: 13px;
  line-height: 1.45;
}
.ds2-root *, .ds2-root *::before, .ds2-root *::after { box-sizing: border-box; }
.ds2-root--bundle { padding: 0; background: transparent; }

.ds2-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 14px; }
.ds2-head-left { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.ds2-title { margin: 0; font-size: 18px; font-weight: 600; letter-spacing: -0.01em; }
.ds2-sub { font-size: 12px; color: var(--ds2-text-2); }
.ds2-head-actions { display: flex; gap: 8px; flex: 0 0 auto; }

.ds2-dot { display: inline-block; width: 8px; height: 8px; border-radius: 999px; background: var(--ds2-text-3); flex: 0 0 8px; align-self: center; }
.ds2-dot.is-on { background: var(--ds2-ok); }
.ds2-dot.is-warn { background: var(--ds2-warn); }

.ds2-tabs { display: flex; gap: 20px; border-bottom: 1px solid var(--ds2-line); margin-bottom: 16px; }
.ds2-tab { position: relative; padding: 8px 0 10px; border: 0; background: transparent; color: var(--ds2-text-2); font: inherit; font-size: 13px; cursor: pointer; }
.ds2-tab:hover { color: var(--ds2-text); }
.ds2-tab.is-active { color: var(--ds2-text); font-weight: 600; }
.ds2-tab.is-active::after { content: ""; position: absolute; left: 0; right: 0; bottom: -1px; height: 2px; border-radius: 2px 2px 0 0; background: var(--ds2-text); }

.ds2-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; margin-bottom: 12px; }
.ds2-card { border: 1px solid var(--ds2-line); border-radius: var(--ds2-radius); background: var(--ds2-bg); padding: 14px 16px; margin-bottom: 12px; }
.ds2-grid .ds2-card { margin-bottom: 0; }
.ds2-card--flush { padding: 0; overflow: hidden; }
.ds2-card-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; }
.ds2-card--flush .ds2-card-head { padding: 12px 16px 0; margin-bottom: 6px; }
.ds2-card-title { margin: 0; font-size: 13px; font-weight: 600; }

.ds2-row { display: flex; justify-content: space-between; gap: 14px; padding: 6px 0; border-bottom: 1px solid var(--ds2-line-soft); }
.ds2-row:last-of-type { border-bottom: 0; }
.ds2-row-label { color: var(--ds2-text-2); flex: 0 0 auto; }
.ds2-row-value { color: var(--ds2-text); text-align: right; word-break: break-all; }
.ds2-mono { font-family: var(--ds2-mono); font-size: 12px; }
.ds2-num { font-family: var(--ds2-mono); font-variant-numeric: tabular-nums; }

.ds2-chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; background: var(--ds2-bg3); color: var(--ds2-text-2); font-size: 11px; line-height: 1.6; white-space: nowrap; }
.ds2-chip.is-on { background: color-mix(in srgb, var(--ds2-ok) 16%, transparent); color: #15803d; }
.ds2-chip.is-warn { background: color-mix(in srgb, var(--ds2-warn) 16%, transparent); color: #b45309; }
.ds2-chip.is-info { background: color-mix(in srgb, var(--ds2-info) 14%, transparent); color: #1d4ed8; }
[data-ds-dark-theme] .ds2-chip.is-on { color: #86efac; }
[data-ds-dark-theme] .ds2-chip.is-warn { color: #fcd34d; }
[data-ds-dark-theme] .ds2-chip.is-info { color: #93c5fd; }

.ds2-note { margin-top: 8px; font-size: 11px; line-height: 1.55; color: var(--ds2-text-3); }
.ds2-hint { font-size: 12px; color: var(--ds2-text-2); }

.ds2-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 6px 12px; border: 1px solid var(--ds2-line); border-radius: var(--ds2-radius-sm); background: transparent; color: var(--ds2-text); font: inherit; font-size: 12px; line-height: 1.5; text-decoration: none; cursor: pointer; transition: background 0.15s; white-space: nowrap; }
.ds2-btn:hover { background: var(--ds2-hover); }
.ds2-btn:disabled { opacity: 0.45; cursor: default; background: transparent; }
.ds2-btn--primary { border-color: transparent; background: var(--ds2-invert-bg); color: var(--ds2-invert-fg); font-weight: 500; }
.ds2-btn--primary:hover { background: var(--ds2-invert-bg); opacity: 0.9; }
.ds2-btn--danger { color: var(--ds2-err); }

.ds2-banner { border: 1px solid color-mix(in srgb, var(--ds2-err) 35%, transparent); background: color-mix(in srgb, var(--ds2-err) 10%, transparent); color: var(--ds2-err); border-radius: var(--ds2-radius-sm); padding: 8px 12px; font-size: 12px; margin-bottom: 12px; }

.ds2-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 10px; }
.ds2-stat { padding: 10px 12px; border-radius: var(--ds2-radius-sm); background: var(--ds2-bg2); }
.ds2-stat-value { font-size: 18px; font-weight: 600; font-variant-numeric: tabular-nums; }
.ds2-stat-label { margin-top: 2px; font-size: 11px; color: var(--ds2-text-2); }

.ds2-table-wrap { overflow-x: auto; }
.ds2-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.ds2-table th { padding: 8px 16px; text-align: left; font-size: 11px; font-weight: 500; color: var(--ds2-text-2); border-bottom: 1px solid var(--ds2-line); white-space: nowrap; }
.ds2-table td { padding: 9px 16px; vertical-align: middle; border-bottom: 1px solid var(--ds2-line-soft); }
.ds2-table tr:last-child td { border-bottom: 0; }
.ds2-table tbody tr:hover { background: var(--ds2-hover); }

.ds2-switch { position: relative; width: 34px; height: 20px; flex: 0 0 34px; padding: 0; border: 0; border-radius: 999px; background: color-mix(in srgb, var(--ds2-text-3) 30%, transparent); cursor: pointer; transition: background 0.15s; }
.ds2-switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #ffffff; transition: transform 0.15s; box-shadow: 0 1px 2px rgba(0,0,0,0.25); }
.ds2-switch[aria-checked="true"] { background: var(--ds2-ok); }
.ds2-switch[aria-checked="true"]::after { transform: translateX(14px); }
.ds2-switch:disabled { opacity: 0.45; cursor: default; }

.ds2-empty { padding: 28px 16px; text-align: center; font-size: 12px; color: var(--ds2-text-2); }
.ds2-empty.is-error { color: var(--ds2-err); }

.ds2-form { display: flex; flex-direction: column; gap: 12px; max-width: 440px; }
.ds2-field { display: flex; flex-direction: column; gap: 4px; }
.ds2-label { font-size: 12px; color: var(--ds2-text-2); }
.ds2-input { width: 100%; padding: 7px 10px; border: 1px solid var(--ds2-line); border-radius: var(--ds2-radius-sm); background: var(--ds2-bg); color: var(--ds2-text); font: inherit; font-size: 12px; outline: none; }
.ds2-input:focus { border-color: var(--ds2-info); }
.ds2-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

.ds2-keyrow { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 10px; }
.ds2-keyrow .ds2-input { flex: 1 1 220px; }

.ds2-console { display: flex; flex-direction: column; gap: 10px; }
.ds2-console-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.ds2-frame { width: 100%; height: calc(100vh - 260px); min-height: 460px; border: 1px solid var(--ds2-line); border-radius: var(--ds2-radius); background: var(--ds2-bg); }
@media (max-width: 640px) {
  .ds2-root { padding: 14px; }
  .ds2-head { flex-direction: column; }
  .ds2-frame { height: calc(100vh - 320px); }
}
`;

    function injectStyles() {
      if (typeof document === 'undefined' || !document.head) return () => {};
      const existing = document.querySelector(`style[data-plugin="${PANEL_ID}"]`);
      if (existing) return () => {};
      const el = document.createElement('style');
      el.dataset.plugin = PANEL_ID;
      el.textContent = CSS;
      document.head.appendChild(el);
      return () => {
        try {
          if (el.parentNode) el.parentNode.removeChild(el);
        } catch {}
      };
    }

    // ------------------------------------------------------------------ hooks
    function useTranslate(locale) {
      const [active, setActive] = useState(() => (locale && locale.getSnapshot ? locale.getSnapshot().active : 'zh'));
      useEffect(() => {
        if (!locale || typeof locale.subscribe !== 'function') return undefined;
        const read = () => setActive(locale.getSnapshot().active);
        read();
        return locale.subscribe(read);
      }, [locale]);
      return useMemo(() => {
        const dict = active === 'en' ? en : zh;
        return (key, vars) => {
          const raw = dict[key];
          let text = typeof raw === 'string' ? raw : key;
          if (vars) for (const name of Object.keys(vars)) text = text.split(`{${name}}`).join(String(vars[name]));
          return text;
        };
      }, [active]);
    }

    function useColorScheme() {
      const read = () => {
        if (typeof document === 'undefined') return 'light';
        const body = document.body;
        const root = document.documentElement;
        const flag =
          (body && body.hasAttribute && body.hasAttribute('data-ds-dark-theme')) ||
          (root && root.hasAttribute && root.hasAttribute('data-ds-dark-theme')) ||
          (root && root.classList && root.classList.contains('dark'));
        if (flag) return 'dark';
        if (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
          return 'dark';
        }
        return 'light';
      };
      const [scheme, setScheme] = useState(read);
      useEffect(() => {
        if (typeof MutationObserver === 'undefined' || typeof document === 'undefined' || !document.body) return undefined;
        const obs = new MutationObserver(() => setScheme(read()));
        obs.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-mode', 'data-ds-dark-theme', 'class'] });
        return () => obs.disconnect();
      }, []);
      return scheme;
    }

    // ------------------------------------------------------------------ data
    const CALL_TIMEOUT_MS = 12000;
    const ACTION_TIMEOUT_MS = 40000;

    async function call(action, payload) {
      const slow = action === 'restart' || action === 'set-key' || action === 'clear-key';
      const timeout = slow ? ACTION_TIMEOUT_MS : CALL_TIMEOUT_MS;
      let res;
      try {
        res = await fetch(ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(Object.assign({ action }, payload || {})),
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeout) : undefined,
        });
      } catch (err) {
        if (err && err.name === 'TimeoutError') {
          throw new Error(`no answer from host within ${Math.round(timeout / 1000)}s`);
        }
        throw err;
      }
      let data = null;
      try {
        data = await res.json();
      } catch {
        throw new Error(`HTTP ${res.status}`);
      }
      if (!res.ok || !data || data.ok !== true) {
        throw new Error((data && data.error) || `HTTP ${res.status}`);
      }
      return data;
    }

    function fmtUptime(sec) {
      const s = Math.max(0, Number(sec) || 0);
      if (s < 60) return `${s}s`;
      const m = Math.floor(s / 60);
      if (m < 60) return `${m}m ${s % 60}s`;
      const hrs = Math.floor(m / 60);
      if (hrs < 24) return `${hrs}h ${m % 60}m`;
      return `${Math.floor(hrs / 24)}d ${hrs % 24}h`;
    }

    function sourceLabel(t, key) {
      if (key.source === 'credentials') return t('srcCredentials');
      if (key.source === 'env') return t('srcEnv');
      return t('srcPlugin');
    }

    // ------------------------------------------------------------------ components
    function Row({ label, value }) {
      return h('div', { className: 'ds2-row' }, h('span', { className: 'ds2-row-label' }, label), h('span', { className: 'ds2-row-value' }, value));
    }

    function Stat({ label, value }) {
      return h('div', { className: 'ds2-stat' }, h('div', { className: 'ds2-stat-value' }, value), h('div', { className: 'ds2-stat-label' }, label));
    }

    function StatusTab({ t, data }) {
      const svc = data.service || {};
      const key = data.key || {};
      const stats = data.stats || null;
      const admin = data.admin || {};
      const running = svc.ok === true;
      const adminError = admin.ok === false ? admin.error || t('adminUnavailable') : '';
      return h(
        'div',
        null,
        h(
          'div',
          { className: 'ds2-grid' },
          h(
            'section',
            { className: 'ds2-card' },
            h(
              'div',
              { className: 'ds2-card-head' },
              h('h2', { className: 'ds2-card-title' }, t('service')),
              h('span', { className: `ds2-chip ${running ? 'is-on' : 'is-warn'}` }, running ? t('running') : t('stopped'))
            ),
            h(Row, { label: t('port'), value: String(svc.port != null ? svc.port : '—') }),
            h(Row, { label: t('pid'), value: svc.pid != null ? String(svc.pid) : '—' }),
            h(Row, { label: t('address'), value: svc.baseURL || '—' }),
            h(Row, { label: t('hostProxy'), value: svc.mounted ? `${svc.mountPath}/admin` : t('notMounted') }),
            h(Row, { label: t('uptime'), value: stats ? fmtUptime(stats.uptime_sec) : '—' })
          ),
          h(
            'section',
            { className: 'ds2-card' },
            h(
              'div',
              { className: 'ds2-card-head' },
              h('h2', { className: 'ds2-card-title' }, t('credential')),
              h('span', { className: `ds2-chip ${key.configured ? 'is-on' : 'is-warn'}` }, key.configured ? t('credOk') : t('credMissing'))
            ),
            h(Row, { label: t('route'), value: 'ds2api' }),
            h(Row, { label: t('credName'), value: key.credentialName || 'DS2API_API_KEY' }),
            h(Row, { label: t('credSource'), value: sourceLabel(t, key) }),
            h(Row, { label: t('credMasked'), value: key.masked || '—' }),
            key.autoInjected ? h('div', { className: 'ds2-note' }, t('credAuto', { name: key.credentialName || 'DS2API_API_KEY' })) : null,
            h('div', { className: 'ds2-note' }, t('keyHint'))
          )
        ),
        h(
          'section',
          { className: 'ds2-card' },
          h('div', { className: 'ds2-card-head' }, h('h2', { className: 'ds2-card-title' }, t('usage'))),
          stats
            ? h(
                'div',
                { className: 'ds2-stats' },
                h(Stat, { label: t('totalRequests'), value: String(stats.total != null ? stats.total : 0) }),
                h(Stat, { label: t('errors'), value: String(stats.errors != null ? stats.errors : 0) }),
                h(Stat, { label: t('avgLatency'), value: `${stats.avg_ms != null ? stats.avg_ms : 0} ms` }),
                h(Stat, { label: t('uptimeLabel'), value: fmtUptime(stats.uptime_sec) })
              )
            : h('div', { className: `ds2-empty${adminError ? ' is-error' : ''}` }, adminError || t('noStats'))
        )
      );
    }

    function ModelsTab({ t, data }) {
      const models = Array.isArray(data.models) ? data.models : [];
      if (models.length === 0) {
        return h(
          'div',
          { className: `ds2-empty${data.modelsError ? ' is-error' : ''}` },
          data.modelsError ? `${t('modelsError')}: ${data.modelsError}` : t('noModels')
        );
      }
      return h(
        'section',
        { className: 'ds2-card ds2-card--flush' },
        h(
          'div',
          { className: 'ds2-card-head' },
          h('h2', { className: 'ds2-card-title' }, `${t('models')} · ${models.length}`),
          h('span', { className: 'ds2-hint' }, t('modelsHint'))
        ),
        h(
          'div',
          { className: 'ds2-table-wrap' },
          h(
            'table',
            { className: 'ds2-table' },
            h('thead', null, h('tr', null, h('th', null, t('modelId')), h('th', null, t('context')), h('th', null, t('capabilities')))),
            h(
              'tbody',
              null,
              models.map((m) => {
                const hasVision = Array.isArray(m.inputModalities) && m.inputModalities.indexOf('image') !== -1;
                return h(
                  'tr',
                  { key: m.id },
                  h('td', null, h('div', { className: 'ds2-mono' }, m.id), m.name && m.name !== m.id ? h('div', { className: 'ds2-note' }, m.name) : null),
                  h('td', { className: 'ds2-num' }, `${Math.round((m.contextWindow || 131072) / 1024)}K`),
                  h(
                    'td',
                    null,
                    h('span', { className: 'ds2-chip is-info' }, t('reasoning')),
                    hasVision ? h('span', { className: 'ds2-chip', style: { marginLeft: 6 } }, t('vision')) : null
                  )
                );
              })
            )
          )
        )
      );
    }

    function AccountsTab({ t, data, act, pending, onOpenBrowserLogin }) {
      const accounts = data.accounts;
      if (!accounts) {
        const message = data.accountsError || (data.admin && data.admin.error) || t('accountsError');
        return h('div', { className: 'ds2-empty is-error' }, `${t('accountsError')}: ${message}`);
      }
      const items = Array.isArray(accounts.items) ? accounts.items : [];
      if (items.length === 0) {
        return h(
          'div',
          { className: 'ds2-empty' },
          h('div', null, t('noAccounts')),
          h('button', { className: 'ds2-btn', style: { marginTop: 12 }, onClick: onOpenBrowserLogin }, t('browserLogin'))
        );
      }
      return h(
        'section',
        { className: 'ds2-card ds2-card--flush' },
        h(
          'div',
          { className: 'ds2-card-head' },
          h('h2', { className: 'ds2-card-title' }, `${t('accounts')} · ${accounts.total != null ? accounts.total : items.length}`),
          h('div', { className: 'ds2-head-actions' },
            h('span', { className: 'ds2-hint' }, t('accountsHint')),
            h('button', { className: 'ds2-btn', disabled: !!pending, onClick: () => act('tokens-check') }, t('checkTokens')),
            h('button', { className: 'ds2-btn', disabled: !!pending, onClick: () => act('login-diagnose') }, t('diagnoseEgress')),
            h('button', { className: 'ds2-btn', onClick: onOpenBrowserLogin }, t('browserLogin'))
          )
        ),
        data.tokensCheck && data.tokensCheck.expired_count > 0
          ? h('div', { className: 'ds2-banner', style: { borderColor: '#d97706' } },
              t('tokensExpired', { count: data.tokensCheck.expired_count }),
              h('button', { className: 'ds2-btn', style: { marginLeft: 8 }, onClick: onOpenBrowserLogin }, t('browserLogin'))
            )
          : null,
        data.diagnose
          ? h('div', { className: 'ds2-note', style: { padding: '6px 14px' } },
              t('egressSummary', { proxy: data.diagnose.active_proxy || 'direct', reason: data.diagnose.reason || '' })
            )
          : null,
        h(
          'div',
          { className: 'ds2-table-wrap' },
          h(
            'table',
            { className: 'ds2-table' },
            h('thead', null, h('tr', null, h('th', null, t('accountName')), h('th', null, t('accountState')), h('th', null, t('accountToggle')))),
            h(
              'tbody',
              null,
              items.map((acc) => {
                const name = acc.name || acc.email || acc.mobile || acc.identifier;
                const identifier = acc.identifier || acc.email || acc.mobile || name;
                const disabled = acc.disabled === true;
                return h(
                  'tr',
                  { key: identifier },
                  h('td', null, h('div', null, name), name !== identifier ? h('div', { className: 'ds2-note' }, identifier) : null),
                  h(
                    'td',
                    null,
                    h('span', { className: `ds2-chip ${disabled ? 'is-warn' : 'is-on'}` }, disabled ? t('disabled') : t('enabled'))
                  ),
                  h(
                    'td',
                    null,
                    h('button', {
                      className: 'ds2-switch',
                      role: 'switch',
                      'aria-checked': !disabled,
                      'aria-label': name,
                      disabled: pending !== '',
                      onClick: () => void act('toggle-account', { identifier, disabled: !disabled }),
                    })
                  )
                );
              })
            )
          )
        )
      );
    }

    function SettingsTab({ t, data, act, pending }) {
      const server = data.settings || {};
      const serverMax = String(server.defaultMaxTokens != null ? server.defaultMaxTokens : '');
      const serverTimeout = String(server.requestTimeoutMs != null ? server.requestTimeoutMs : '');
      const [maxTokens, setMaxTokens] = useState(serverMax);
      const [timeoutMs, setTimeoutMs] = useState(serverTimeout);
      const [dirty, setDirty] = useState(false);
      const [saved, setSaved] = useState(false);
      useEffect(() => {
        if (!dirty) {
          setMaxTokens(serverMax);
          setTimeoutMs(serverTimeout);
        }
      }, [serverMax, serverTimeout, dirty]);
      const onSave = async () => {
        const result = await act('save-settings', {
          patch: { defaultMaxTokens: Number(maxTokens), requestTimeoutMs: Number(timeoutMs) },
        });
        if (result && result.ok) {
          setDirty(false);
          setSaved(true);
        }
      };
      return h(
        'section',
        { className: 'ds2-card' },
        h('div', { className: 'ds2-card-head' }, h('h2', { className: 'ds2-card-title' }, t('settings'))),
        h(
          'div',
          { className: 'ds2-form' },
          h(
            'label',
            { className: 'ds2-field' },
            h('span', { className: 'ds2-label' }, t('maxTokens')),
            h('input', {
              className: 'ds2-input',
              type: 'number',
              min: 1,
              value: maxTokens,
              onChange: (e) => {
                setMaxTokens(e.target.value);
                setDirty(true);
                setSaved(false);
              },
            })
          ),
          h(
            'label',
            { className: 'ds2-field' },
            h('span', { className: 'ds2-label' }, t('timeoutMs')),
            h('input', {
              className: 'ds2-input',
              type: 'number',
              min: 1000,
              step: 1000,
              value: timeoutMs,
              onChange: (e) => {
                setTimeoutMs(e.target.value);
                setDirty(true);
                setSaved(false);
              },
            })
          ),
          h('div', { className: 'ds2-note', style: { marginTop: 0 } }, t('settingsHint')),
          h(
            'div',
            { className: 'ds2-actions' },
            h('button', { className: 'ds2-btn ds2-btn--primary', disabled: pending !== '' || !dirty, onClick: () => void onSave() }, pending === 'save-settings' ? t('saving') : t('save')),
            saved && !dirty ? h('span', { className: 'ds2-hint' }, t('saved')) : null
          )
        )
      );
    }

    function ConsoleTab({ t, data, scheme }) {
      const svc = data.service || {};
      const src = svc.adminPath || svc.adminUrl || '';
      const ref = useRef(null);
      useEffect(() => {
        const frame = ref.current;
        if (!frame) return undefined;
        const sync = () => {
          try {
            const doc = frame.contentDocument;
            if (doc && doc.documentElement) doc.documentElement.style.colorScheme = scheme === 'dark' ? 'dark' : 'light';
          } catch {
            // 跨源（未挂宿主反代时的直连端口）无法注入，忽略
          }
        };
        frame.addEventListener('load', sync);
        sync();
        return () => frame.removeEventListener('load', sync);
      }, [scheme, src]);
      if (!src) return h('div', { className: 'ds2-empty' }, t('consoleUnavailable'));
      return h(
        'div',
        { className: 'ds2-console' },
        h(
          'div',
          { className: 'ds2-console-bar' },
          h('span', { className: 'ds2-hint' }, t('consoleHint')),
          h('a', { className: 'ds2-btn', href: src, target: '_blank', rel: 'noreferrer' }, t('openInNewTab'))
        ),
        h('iframe', { ref, className: 'ds2-frame', src, title: t('console') })
      );
    }

    function KeyPanel({ t, key, pending, act }) {
      const [value, setValue] = useState('');
      const [message, setMessage] = useState('');
      const onSave = async () => {
        if (value.trim() === '') {
          setMessage(t('keyEmpty'));
          return;
        }
        const result = await act('set-key', { key: value.trim() });
        if (result && result.ok) {
          setValue('');
          setMessage(t('keySaved'));
        } else {
          setMessage((result && result.error) || t('errorPrefix'));
        }
      };
      const onClear = async () => {
        const result = await act('clear-key');
        setMessage(result && result.ok ? t('keyCleared') : (result && result.error) || t('errorPrefix'));
      };
      const custom = key.source === 'credentials' || key.source === 'env';
      return h(
        'div',
        null,
        h(
          'div',
          { className: 'ds2-keyrow' },
          h('input', {
            className: 'ds2-input',
            type: 'password',
            autoComplete: 'off',
            placeholder: t('keyPlaceholder'),
            value,
            onChange: (e) => setValue(e.target.value),
          }),
          h('button', { className: 'ds2-btn ds2-btn--primary', disabled: pending !== '' || value.trim() === '', onClick: () => void onSave() }, t('setKey')),
          h('button', { className: 'ds2-btn ds2-btn--danger', disabled: pending !== '' || !custom, onClick: () => void onClear() }, t('clearKey'))
        ),
        message ? h('div', { className: 'ds2-note' }, message) : null
      );
    }

    function Panel({ locale }) {
      const t = useTranslate(locale);
      const scheme = useColorScheme();
      const [tab, setTab] = useState('status');
      const [state, setState] = useState({ loading: true, data: null, error: '' });
      const [pending, setPending] = useState('');
      const [browserLoginOpen, setBrowserLoginOpen] = useState(false);
      const [forceOfficialLogin, setForceOfficialLogin] = useState(false);
      const [bookmarkCode, setBookmarkCode] = useState('');
      const [bookmarkMsg, setBookmarkMsg] = useState('');

      const load = useCallback(async (action, payload) => {
        try {
          const data = await call(action || 'status', payload);
          // 合并保留按需触发的诊断/登录态检测/书签签发结果，避免轮询或后续 action 冲掉它们
          setState((prev) => ({
            loading: false,
            error: '',
            data: prev.data ? { ...prev.data, ...data } : data,
          }));
          return { ok: true, data };
        } catch (err) {
          const message = String((err && err.message) || err);
          setState((prev) => ({ loading: false, data: prev.data, error: message }));
          return { ok: false, error: message };
        }
      }, []);

      const act = useCallback(
        async (action, payload) => {
          setPending(action);
          try {
            return await load(action, payload);
          } finally {
            setPending('');
          }
        },
        [load]
      );

      const getBookmark = useCallback(async () => {
        const res = await act('login-capture-state');
        const url = res && res.data && res.data.captureState && res.data.captureState.bookmarkletUrl;
        if (!url) {
          setBookmarkMsg(t('browserLoginBookmarkFail'));
          return;
        }
        setBookmarkCode(url);
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(url);
            setBookmarkMsg(t('browserLoginBookmarkCopied'));
          } else {
            setBookmarkMsg(t('browserLoginBookmarkFail'));
          }
        } catch (err) {
          setBookmarkMsg(t('browserLoginBookmarkFail'));
        }
      }, [act, t]);

      useEffect(() => {
        let alive = true;
        void load('status');
        const timer = setInterval(() => {
          if (alive) void load('status');
        }, 5000);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, [load]);

      useEffect(() => {
        if (!browserLoginOpen) return undefined;
        // 打开弹窗即检测 HTML/API 出口：若登录 API 被 WAF 限流（官方页显示「网络异常」），
        // 直接切到书签回传引导页，避免用户误以为是自己手机网络有问题。
        void act('login-diagnose');
        const onMessage = (event) => {
          if (event.origin !== window.location.origin) return;
          if (event.data && event.data.type === 'ds2api-login-captured') {
            setBrowserLoginOpen(false);
            void load('status');
          }
        };
        window.addEventListener('message', onMessage);
        return () => window.removeEventListener('message', onMessage);
      }, [browserLoginOpen, load, act]);

      const data = state.data || {};
      const loginBlocked = !!(data.diagnose && data.diagnose.ok === false);
      const loginSrc = ((data.service && data.service.loginPath) || '/login');
      const svc = data.service || {};
      const key = data.key || {};
      const running = svc.ok === true;
      const tabs = [
        ['status', t('tabStatus')],
        ['models', t('tabModels')],
        ['accounts', t('tabAccounts')],
        ['settings', t('tabSettings')],
        ['console', t('tabConsole')],
      ];

      return h(
        'div',
        { className: 'ds2-root', style: { colorScheme: scheme } },
        h(
          'div',
          { className: 'ds2-head' },
          h(
            'div',
            { className: 'ds2-head-left' },
            h('span', { className: `ds2-dot ${running ? 'is-on' : 'is-warn'}` }),
            h('h1', { className: 'ds2-title' }, t('title')),
            h('span', { className: 'ds2-sub' }, t('subtitle'))
          ),
          h(
            'div',
            { className: 'ds2-head-actions' },
            h('button', { className: 'ds2-btn', disabled: pending !== '', onClick: () => void load('status') }, t('refresh')),
            h('button', { className: 'ds2-btn', disabled: pending !== '', onClick: () => void act('restart') }, pending === 'restart' ? t('restarting') : t('restart'))
          )
        ),
        h(
          'div',
          { className: 'ds2-tabs' },
          tabs.map(([key_, label]) =>
            h(
              'button',
              {
                key: key_,
                className: `ds2-tab${tab === key_ ? ' is-active' : ''}`,
                'aria-selected': tab === key_,
                onClick: () => setTab(key_),
              },
              label
            )
          )
        ),
        state.error ? h('div', { className: 'ds2-banner' }, `${t('errorPrefix')}: ${state.error}`) : null,
        data.upgrade && data.upgrade.pending
          ? h('div', { className: 'ds2-banner', style: { borderColor: '#d97706' } }, t('upgradePending', { disk: data.upgrade.disk, running: data.upgrade.running }))
          : null,
        tab === 'status' ? h(StatusTab, { t, data }) : null,
        tab === 'status'
          ? h(
              'section',
              { className: 'ds2-card' },
              h('div', { className: 'ds2-card-head' }, h('h2', { className: 'ds2-card-title' }, t('customKey'))),
              h(KeyPanel, { t, key, pending, act })
            )
          : null,
        tab === 'models' ? h(ModelsTab, { t, data }) : null,
        tab === 'accounts' ? h(AccountsTab, { t, data, act, pending, onOpenBrowserLogin: () => { setForceOfficialLogin(false); setBrowserLoginOpen(true); } }) : null,
        tab === 'settings' ? h(SettingsTab, { t, data, act, pending }) : null,
        tab === 'console' ? h(ConsoleTab, { t, data, scheme }) : null,
        browserLoginOpen
          ? h(
              'div',
              { className: 'ds2-modal', style: { position: 'fixed', inset: 0, zIndex: 100, background: 'rgba(0,0,0,.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 } },
              h(
                'div',
                { className: 'ds2-card', style: { width: '100%', maxWidth: 760, height: '85vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' } },
                h(
                  'div',
                  { className: 'ds2-card-head' },
                  h('h2', { className: 'ds2-card-title' }, t('browserLoginTitle')),
                  h('button', { className: 'ds2-btn ds2-btn--primary', disabled: !!pending, onClick: () => void getBookmark() }, t('browserLoginCopyBookmark')),
                  h('button', { className: 'ds2-btn', onClick: () => { setBrowserLoginOpen(false); setForceOfficialLogin(false); } }, t('close') || '关闭')
                ),
                loginBlocked && !forceOfficialLogin
                  ? h(
                      'div',
                      { className: 'ds2-banner', style: { borderColor: '#d97706', padding: '8px 12px', fontSize: 12 } },
                      t('browserLoginBlocked', { reason: data.diagnose.reason || 'HTTP 429' }),
                      h('button', { className: 'ds2-btn', style: { marginLeft: 8 }, disabled: !!pending, onClick: () => void getBookmark() }, t('browserLoginCopyBookmark')),
                      h('button', { className: 'ds2-btn', style: { marginLeft: 8 }, disabled: !!pending, onClick: () => { setForceOfficialLogin(false); void act('login-diagnose'); } }, t('browserLoginRetryDiag')),
                      h('button', { className: 'ds2-btn', style: { marginLeft: 8 }, onClick: () => setForceOfficialLogin(true) }, t('browserLoginOfficial'))
                    )
                  : null,
                bookmarkCode
                  ? h(
                      'div',
                      { className: 'ds2-note', style: { padding: '8px 12px', fontSize: 12 } },
                      h('div', null, bookmarkMsg),
                      h('div', { style: { marginTop: 6 } }, t('browserLoginBookmarkSteps')),
                      h('textarea', {
                        className: 'ds2-input',
                        readOnly: true,
                        rows: 3,
                        value: bookmarkCode,
                        style: { marginTop: 6, fontFamily: 'ui-monospace, monospace', fontSize: 11, width: '100%', boxSizing: 'border-box' },
                        onFocus: (e) => e.target.select(),
                      })
                    )
                  : null,
                h('div', { className: 'ds2-hint', style: { padding: '8px 12px' } }, t('browserLoginDesc')),
                h('div', { className: 'ds2-hint', style: { padding: '0 12px 8px' } }, t('browserLoginHint')),
                h('iframe', {
                  src: loginBlocked && !forceOfficialLogin ? loginSrc + '/fallback' : loginSrc,
                  title: t('browserLoginTitle'),
                  style: { flex: 1, border: 0, width: '100%', background: '#fff' },
                })
              )
            )
          : null
      );
    }

    function PanelIcon({ size }) {
      const s = size || 20;
      return h(
        'svg',
        { width: s, height: s, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h(
          'g',
          { stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' },
          h('rect', { x: 3.5, y: 4.5, width: 17, height: 6, rx: 1.8 }),
          h('rect', { x: 3.5, y: 13.5, width: 17, height: 6, rx: 1.8 }),
          h('path', { d: 'M7 7.5h.01' }),
          h('path', { d: 'M7 16.5h.01' }),
          h('path', { d: 'M11 7.5h5' }),
          h('path', { d: 'M11 16.5h5' })
        )
      );
    }

    function BundleConfig({ locale, view }) {
      const t = useTranslate(locale);
      const [data, setData] = useState(null);
      const [error, setError] = useState('');
      const reload = useCallback(async () => {
        try {
          const next = await call('status');
          setData(next);
          setError('');
        } catch (err) {
          setError(String((err && err.message) || err));
        }
      }, []);
      useEffect(() => {
        void reload();
      }, [reload]);
      const svc = (data && data.service) || {};
      const running = svc.ok === true;
      if (view === 'summary') {
        return h('span', null, running ? t('bundleOn', { port: svc.port }) : t('bundleOff'));
      }
      return h(
        'div',
        { className: 'ds2-root ds2-root--bundle' },
        h(
          'section',
          { className: 'ds2-card' },
          h(
            'div',
            { className: 'ds2-card-head' },
            h('h2', { className: 'ds2-card-title' }, t('title')),
            h('span', { className: `ds2-chip ${running ? 'is-on' : 'is-warn'}` }, running ? t('running') : t('stopped'))
          ),
          h(Row, { label: t('port'), value: String(svc.port != null ? svc.port : '—') }),
          h(Row, { label: t('route'), value: 'ds2api' }),
          error ? h('div', { className: 'ds2-note', style: { color: 'var(--ds2-err)' } }, error) : null,
          h('div', { className: 'ds2-note' }, t('bundleHint')),
          h(
            'div',
            { className: 'ds2-actions', style: { marginTop: 10 } },
            h('button', { className: 'ds2-btn', onClick: () => void reload() }, t('refresh'))
          )
        )
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        try {
          // 可选服务安全获取：cordis 未注入的服务属性访问可能抛错，locale 缺失时退回内置中文
          let locale;
          try {
            if (ctx && typeof ctx.get === 'function') {
              const value = ctx.get('locale');
              if (value !== undefined && value !== null) locale = value;
            }
          } catch {}
          if (locale === undefined) {
            try {
              if (ctx && ctx.locale) locale = ctx.locale;
            } catch {}
          }
          if (locale && typeof locale.register === 'function') {
            ctx.effect(() => locale.register(NS, 'zh', zh), 'dsh-ds2api: locale zh');
            ctx.effect(() => locale.register(NS, 'en', en), 'dsh-ds2api: locale en');
          }
          ctx.effect(() => injectStyles(), 'dsh-ds2api: styles');
          ctx.effect(
            () =>
              ctx.slots.inject('sidebar.panellist', () =>
                ctx.slots.register(
                  { name: 'sidebar.panellist', id: PANEL_ID, order: 55, label: () => 'DS2API' },
                  (props) => h(PanelIcon, { size: props && props.size })
                )
              ),
            'dsh-ds2api: sidebar entry'
          );
          ctx.effect(
            () =>
              ctx.slots.inject('main', () =>
                ctx.slots.register({ name: 'main', key: PANEL_ID }, () => h(Panel, { locale }))
              ),
            'dsh-ds2api: main panel'
          );
          ctx.effect(
            () =>
              ctx.slots.inject('plugins.bundle.config', () =>
                ctx.slots.register({ name: 'plugins.bundle.config', key: PANEL_ID }, (props) => h(BundleConfig, { locale, view: props && props.view }))
              ),
            'dsh-ds2api: plugin page'
          );
        } catch (err) {
          // 面板故障不能拖垮宿主前端：吞掉并记录（模型通道不受影响）
          console.error('[dsh-ds2api] client failed to activate', err);
        }
      },
    };
  },
});
