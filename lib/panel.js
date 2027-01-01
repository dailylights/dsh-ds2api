/*
 * SPDX-License-Identifier: MITNC-1.0
 * Copyright (c) 2026 dailylights — original dsh-ds2api contribution (MIT + NO CLAUDE).
 */

/**
 * 原生面板的宿主端 API（挂在宿主 WebServer 的 /api/ds2api/ 前缀下，同源）。
 *
 * 浏览器的 React 面板（lib/client.js）只与本接口对话；本接口再用插件自己的 adminKey
 * 去访问本机 ds2api 的管理端（/admin/*）与模型目录，所以浏览器永远看不到 adminKey，
 * 也不需要直接触碰管理端。
 *
 * 安全约束：
 *  - 只接受 POST JSON；
 *  - 所有动作先过 sameOrigin（桌面应用 dsh-app:// 与 loopback 直连场景已兼容；
 *    缺 Origin 时要求 Host 是 loopback，见 sameOrigin 注释）；
 *  - 请求体限制 64KB；admin 调用 5~8 秒超时。
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PLUGIN_NAME = 'dsh-ds2api';
const PANEL_PREFIX = '/api/ds2api/';
const MAX_BODY = 64 * 1024;
const ADMIN_TIMEOUT_MS = 8000;
const HEALTH_TIMEOUT_MS = 1500;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
/** 桌面应用渲染进程自带协议（dsh-app://app / dsh-app://shell），见 sameOrigin。 */
const APP_SCHEME = 'dsh-app://';

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

function hostName(host) {
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end === -1 ? host : host.slice(0, end + 1);
  }
  const colon = host.lastIndexOf(':');
  return colon === -1 ? host : host.slice(0, colon);
}

/**
 * 同源校验（与 dsh-freellmapi 相同的宿主兼容语义）：
 *  - Origin 与 Host 相同 → 放行
 *  - 桌面应用 dsh-app:// 且 Host 为 loopback → 放行
 *  - Origin 缺失/null 且 Host 为 loopback → 放行（桌面转发层会剥离 Origin）
 *  - 其他一律拒绝
 */
function sameOrigin(req) {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (typeof host !== 'string' || host === '') return false;
  const onLoopback = LOOPBACK_HOSTS.has(hostName(host));
  if (typeof origin !== 'string' || origin === 'null') return onLoopback;
  if (origin.startsWith(APP_SCHEME)) return onLoopback;
  return origin === `http://${host}` || origin === `https://${host}`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return reject(new Error('request body too large'));
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim() === '') return resolve({});
      try {
        const parsed = JSON.parse(text);
        resolve(parsed !== null && typeof parsed === 'object' ? parsed : {});
      } catch {
        reject(new Error('request body must be JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function maskSecret(value) {
  const text = String(value || '');
  if (text === '') return '';
  if (text.length <= 12) return '••••••';
  return `${text.slice(0, 6)}…${text.slice(-4)}`;
}

/** 访问本机 ds2api 管理端 API（带 adminKey）。 */
function adminRequest(service, method, apiPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const headers = { authorization: `Bearer ${service.adminKey}` };
    if (payload !== '') {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port: service.port,
        path: apiPath,
        method,
        headers,
        timeout: ADMIN_TIMEOUT_MS,
      },
      (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => {
          let data = null;
          try {
            data = text === '' ? null : JSON.parse(text);
          } catch {
            data = { raw: text };
          }
          if (res.statusCode >= 200 && res.statusCode < 300) return resolve(data);
          const detail = data && (data.detail || data.error || data.message);
          const err = new Error(`admin API ${method} ${apiPath} → HTTP ${res.statusCode}${detail ? `: ${detail}` : ''}`);
          err.statusCode = res.statusCode;
          reject(err);
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`admin API timeout: ${apiPath}`)));
    req.on('error', reject);
    if (payload !== '') req.write(payload);
    req.end();
  });
}

/** 探活：/healthz 是否可达。 */
function pingHealth(service) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: service.port, path: '/healthz', timeout: HEALTH_TIMEOUT_MS }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

function isAdminAuthError(message) {
  return /HTTP 401|authentication required|invalid credentials/i.test(String(message || ''));
}

/**
 * 汇总宿主端状态（面板 status 动作）。
 */
async function collectStatus(deps) {
  const { service, getAdapter, settings, credential, getMountPath, isHostMounted, getLoginPath } = deps;
  const adapter = getAdapter ? getAdapter() : undefined;
  const keyInfo = credential.get();
  const mounted = typeof isHostMounted === 'function' ? isHostMounted() === true : false;
  const mountPath = typeof getMountPath === 'function' ? getMountPath() : '/ds2api';

  const reachable = await pingHealth(service);
  const [statsRes, accountsRes, queueRes, modelsRes] = await Promise.allSettled([
    adminRequest(service, 'GET', '/admin/stats'),
    adminRequest(service, 'GET', '/admin/accounts?page=1&page_size=500'),
    adminRequest(service, 'GET', '/admin/queue/status'),
    adapter ? adapter.listModels('ds2api') : Promise.resolve([]),
  ]);
  const unwrap = (result) => {
    if (result.status === 'fulfilled') return { ok: true, value: result.value };
    return { ok: false, error: describe(result.reason) };
  };
  const stats = unwrap(statsRes);
  const accounts = unwrap(accountsRes);
  const queue = unwrap(queueRes);
  const models = unwrap(modelsRes);

  const adminOk = stats.ok || accounts.ok || queue.ok;
  let adminError;
  if (!adminOk) {
    const firstError = stats.error || accounts.error || queue.error || '';
    adminError = isAdminAuthError(firstError)
      ? '管理端密钥校验失败：config.json 里可能设置了 admin_password_hash（与插件 adminKey 不同）。请在「完整管理台」内登录，或移除该字段后重启。'
      : `管理端不可用：${firstError}`;
  }

  let uptimeSec = 0;
  if (stats.ok && stats.value && Number.isFinite(Number(stats.value.uptime_sec))) uptimeSec = Number(stats.value.uptime_sec);

  return {
    service: {
      ok: reachable,
      pid: service.child && typeof service.child.pid === 'number' ? service.child.pid : null,
      port: service.port,
      baseURL: service.baseUrl,
      uptimeSec,
      mounted,
      mountPath,
      adminPath: mounted ? '/admin' : null,
      adminAlias: `${mountPath}/admin`,
      loginPath: typeof getLoginPath === 'function' ? getLoginPath() : (mounted ? '/login' : null),
      adminUrl: `${service.baseUrl}/admin`,
    },
    plugin: {
      name: PLUGIN_NAME,
      version: deps.version || '',
      route: 'ds2api',
    },
    // 老旧宿主缓存旧版 supervisor 时，磁盘 package.json 已是新版本；
    // 明确提示用户重启 DSH 宿主，避免「版本不一致 / 新路由未生效」的困惑。
    upgrade: (() => {
      let disk = '';
      try {
        disk = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8')).version || '';
      } catch {}
      const running = deps.version || '';
      return { running, disk, pending: Boolean(disk && running && disk !== running) };
    })(),
    key: {
      configured: typeof keyInfo.key === 'string' && keyInfo.key !== '',
      source: keyInfo.source || 'plugin-key',
      credentialName: credential.name,
      masked: maskSecret(keyInfo.key),
      autoInjected: keyInfo.injected === true,
    },
    settings: settings.get(),
    admin: { ok: adminOk, error: adminError },
    stats: stats.ok ? stats.value : null,
    statsError: stats.ok ? undefined : stats.error,
    accounts: accounts.ok ? accounts.value : null,
    accountsError: accounts.ok ? undefined : accounts.error,
    queue: queue.ok ? queue.value : null,
    queueError: queue.ok ? undefined : queue.error,
    models: models.ok && Array.isArray(models.value)
      ? models.value.map((m) => ({
          id: m.id,
          name: m.name || m.id,
          description: m.description || '',
          contextWindow: m.context && m.context.contextWindow ? m.context.contextWindow : 131072,
          maxTokens: m.defaultMaxTokens ?? 8192,
          inputModalities: Array.isArray(m.inputModalities) ? m.inputModalities : ['text'],
        }))
      : [],
    modelsError: models.ok ? undefined : models.error,
  };
}

async function applyKeyChange(deps) {
  const { service, credential, getAdapter } = deps;
  const before = credential.get().key;
  const next = await credential.refresh({ autoInject: false });
  const changed = next.key !== before;
  let restarted = false;
  if (changed) {
    const adapter = getAdapter ? getAdapter() : undefined;
    if (adapter && typeof adapter.invalidateCatalog === 'function') adapter.invalidateCatalog();
    // ds2api 只在启动时加载 config.json，换了 key 必须重启子进程才会生效
    await service.restart();
    restarted = true;
  }
  return { keyChanged: changed, restarted, ...(await collectStatus(deps)) };
}

async function run(action, body, deps) {
  const { ctx, service, settings, credential } = deps;
  switch (action) {
    case 'status':
    case undefined:
    case '':
      return collectStatus(deps);
    case 'models': {
      const status = await collectStatus(deps);
      return { models: status.models, modelsError: status.modelsError };
    }
    case 'restart': {
      await service.restart();
      return { restarted: true, ...(await collectStatus(deps)) };
    }
    case 'save-settings': {
      const saved = settings.save(body.patch || {});
      return { settings: saved, ...(await collectStatus(deps)) };
    }
    case 'set-key': {
      const seam = ctx && typeof ctx.get === 'function' ? ctx.get('credentials') : undefined;
      if (!seam || typeof seam.set !== 'function') {
        throw new Error('当前宿主未提供凭据服务（credentials）；可改用环境变量 DS2API_API_KEY 指定 key');
      }
      const value = typeof body.key === 'string' ? body.key.trim() : '';
      if (value === '') throw new Error('key 不能为空');
      await seam.set(credential.name, value);
      return applyKeyChange(deps);
    }
    case 'clear-key': {
      const seam = ctx && typeof ctx.get === 'function' ? ctx.get('credentials') : undefined;
      if (!seam || typeof seam.unset !== 'function') {
        throw new Error('当前宿主未提供凭据服务（credentials）');
      }
      await seam.unset(credential.name);
      return applyKeyChange(deps);
    }
    case 'toggle-account': {
      const identifier = typeof body.identifier === 'string' ? body.identifier.trim() : '';
      if (identifier === '') throw new Error('缺少账号标识（identifier）');
      const disabled = body.disabled === true;
      const result = await adminRequest(service, 'PUT', `/admin/accounts/${encodeURIComponent(identifier)}`, { disabled });
      return { toggled: { identifier, disabled }, result, ...(await collectStatus(deps)) };
    }
    case 'login-diagnose': {
      const diagnose = await adminRequest(service, 'GET', '/login/diagnose');
      return { diagnose, ...(await collectStatus(deps)) };
    }
    case 'login-capture-state': {
      // 直接签发一次性 state 并生成 javascript: 书签，供面板在出口受限时展示；
      // 回传地址必须是 ds2api 本机端口（直连），因为宿主 connection 层会 403 跨站请求。
      const raw = await adminRequest(service, 'GET', '/login/capture-state');
      const port = service && service.port;
      const directBase = port ? `http://127.0.0.1:${port}` : '';
      const endpoint = directBase && raw && raw.state
        ? `${directBase}/login/capture?state=${encodeURIComponent(raw.state)}`
        : '';
      const bookmarkletUrl = endpoint && raw && raw.bookmarklet
        ? 'javascript:' + encodeURIComponent(raw.bookmarklet.replace('__DS2_ENDPOINT__', endpoint))
        : '';
      return {
        captureState: {
          ...raw,
          directBase,
          endpoint,
          bookmarkletUrl,
        },
      };
    }
    case 'tokens-check': {
      const tokensCheck = await adminRequest(service, 'GET', '/login/tokens/check');
      return { tokensCheck, ...(await collectStatus(deps)) };
    }
    default:
      throw new Error(`unknown action: ${action}`);
  }
}

/**
 * 创建面板 API 请求处理函数（(req, res) => void）。
 */
function createPanelHandler(deps) {
  return function panelHandler(req, res) {
    void (async () => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }
      // 宿主 API 形态不同：prefix handler 可能收到完整 `/api/ds2api/`，也可能被剥离成 `/`。
      const urlPath = (req.url || '').split('?')[0].replace(/\/+$/, '');
      if (!(urlPath === PANEL_PREFIX.replace(/\/$/, '') || urlPath === '')) {
        sendJson(res, 404, { ok: false, error: 'not found' });
        return;
      }
      if (!sameOrigin(req)) {
        sendJson(res, 403, { ok: false, error: 'origin rejected' });
        return;
      }
      let body;
      try {
        body = await readBody(req);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: describe(err) });
        return;
      }
      const action = typeof body.action === 'string' ? body.action : 'status';
      try {
        const payload = await run(action, body, deps);
        sendJson(res, 200, { ok: true, ...payload });
      } catch (err) {
        sendJson(res, action === 'toggle-account' && /HTTP 404/.test(describe(err)) ? 404 : 400, {
          ok: false,
          error: describe(err),
        });
      }
    })().catch((err) => {
      try {
        if (!res.headersSent && !res.writableEnded) sendJson(res, 500, { ok: false, error: describe(err) });
      } catch {
        // socket 已断开，无需再回应
      }
    });
  };
}

module.exports = {
  createPanelHandler,
  collectStatus,
  sameOrigin,
  maskSecret,
  adminRequest,
  PANEL_PREFIX,
  PLUGIN_NAME,
};
