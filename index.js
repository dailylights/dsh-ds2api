/*
 * SPDX-License-Identifier: MITNC-1.0
 * Copyright (c) 2026 dailylights — original dsh-ds2api contribution (MIT + NO CLAUDE).
 */

/**
 * DS2API 插件主入口（cordis 双模式）
 *
 * 模式 1（cordis 宿主）：宿主调用 apply(ctx, config)
 *  - 启动阶段先自举插件 API Key（写入 data/config.json，哈希存储）
 *  - 拉起 ds2api 子进程（绑定 127.0.0.1）
 *  - 注册 DSH 模型供应商路由（ctx.llm.registerAdapter）：模型直接出现在
 *    DSH 模型选择器里，开箱即可对话；并注册实时模型目录发现回调
 *  - ctx.inject(['webServer']) 把 /ds2api/* 前缀反代挂进宿主 WebServer
 *    （兼容两种宿主 HTTP API 形态：server.register({kind:'prefix'}) 与 server.use）
 *
 * 模式 2（兼容生命周期）：宿主调用 activate(context) / deactivate()
 *  - 服务独立端口运行，并注册侧边栏 iframe 视图（同时也会尝试注册模型供应商）
 *
 * 两种模式共用同一套进程监督（崩溃自动重启、优雅退出）与供应商注册逻辑。
 */
const path = require('node:path');
const fs = require('node:fs');
const { Ds2apiService } = require('./lib/service');
const { resolveBinaryPath } = require('./lib/binary');
const { createPrefixProxy, matchesPrefix } = require('./lib/proxy');
const { Ds2apiAdapter, ROUTE: DS2API_ROUTE } = require('./lib/adapter');
const { ensurePluginKey } = require('./lib/key');

const PLUGIN_NAME = 'dsh-ds2api';
const PLUGIN_VERSION = '1.2.0';

/** 计算并准备数据目录，随后自举插件 API Key（须在子进程启动前完成，config 才会被加载）。 */
function prepareDataDir(pluginDir, config) {
  const dataDir = (config && config.dataDir) || path.join(pluginDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const apiKey = ensurePluginKey(dataDir);
  return { dataDir, apiKey };
}

/** 共享启动流程：定位二进制 → 拉起子进程 → 健康检查 */
async function startService(pluginDir, config, dataDir, log) {
  const binaryPath = resolveBinaryPath(pluginDir, config);
  const service = new Ds2apiService({
    binaryPath,
    dataDir,
    port: Number((config && config.port) || process.env.DS2API_PORT || 22218),
    host: (config && config.host) || '',
    adminKey: (config && config.adminKey) || undefined,
    log,
  });
  await service.start();
  return service;
}

/** 构造模型供应商适配器（settings 按请求时读取，端口/key 变更即时生效）。 */
function createAdapter(service, apiKey, config) {
  const defaultMaxTokens = Number((config && config.defaultMaxTokens) || 8192);
  const requestTimeoutMs = Number((config && config.requestTimeoutMs) || 300000);
  return new Ds2apiAdapter({
    settings: () => ({ baseURL: service.baseUrl, apiKey, defaultMaxTokens, requestTimeoutMs }),
  });
}

/** 模型发现回调返回的条目形状（与宿主 llm 目录发现约定一致）。 */
function discoveryItems(models) {
  return models.map((m) => ({
    id: m.id,
    name: m.name,
    contextWindow: m.context?.contextWindow ?? 131072,
    maxTokens: m.defaultMaxTokens ?? 8192,
    inputModalities: m.inputModalities ?? ['text'],
  }));
}

/**
 * 向宿主 llm 内核注册模型供应商路由。
 * 支持两种时序：apply 时 ctx.llm 已就绪（直接注册），或经 ctx.inject(['llm']) 延迟取得。
 */
function registerModelProvider(ctx, adapter) {
  let bound = false;
  const bind = (llm) => {
    if (bound || !llm || typeof llm.registerAdapter !== 'function') return false;
    const ns = ctx?.fiber?.entry?.options?.id ?? DS2API_ROUTE;
    const registration = llm.registerAdapter([DS2API_ROUTE], adapter);
    if (ctx && typeof ctx.effect === 'function') {
      ctx.effect(
        () => () => {
          try {
            registration?.dispose?.();
          } catch {}
        },
        `${PLUGIN_NAME}: llm provider route`
      );
    }
    llm.registerConfigurableProviders?.([
      {
        provider: DS2API_ROUTE,
        displayName: 'DS2API Next',
        settingsNs: ns,
        settingsPath: [],
        defaultBaseURL: adapter.deps.settings?.()?.baseURL ?? '',
        baseURLEnv: 'DS2API_BASE_URL',
      },
    ]);
    llm.registerModelDiscovery?.(ns, async () => {
      try {
        return discoveryItems(await adapter.listModels(DS2API_ROUTE));
      } catch (err) {
        console.warn(`[${PLUGIN_NAME}] model discovery failed: ${err.message}`);
        return [];
      }
    });
    llm.emitAdaptersUpdated?.();
    bound = true;
    console.log(`[${PLUGIN_NAME}] ✅ 已注册 DSH 模型供应商路由: ${DS2API_ROUTE}（模型选择器可直接选用）`);
    return true;
  };

  if (bind(ctx?.llm)) return true;
  if (ctx && typeof ctx.inject === 'function') {
    try {
      ctx.inject(['llm'], (lc) => {
        bind(lc?.llm);
      });
    } catch (err) {
      console.warn(`[${PLUGIN_NAME}] llm 服务注入失败: ${err.message}`);
    }
  }
  return false;
}

/** 把前缀反代挂到宿主 WebServer（兼容 register({kind:'prefix'}) 与 use(path, fn) 两种 API）。 */
function mountWebServer(serverCtx, mountPath, handler) {
  const server = serverCtx && serverCtx.webServer;
  if (!server) return false;
  if (typeof server.register === 'function') {
    const doRegister = () => server.register({ kind: 'prefix', path: mountPath, handler });
    if (serverCtx && typeof serverCtx.effect === 'function') {
      serverCtx.effect(() => doRegister(), `${PLUGIN_NAME}: panel proxy`);
    } else {
      doRegister();
    }
    return true;
  }
  if (typeof server.use === 'function') {
    server.use(mountPath, handler);
    return true;
  }
  return false;
}

const plugin = {
  name: PLUGIN_NAME,
  version: PLUGIN_VERSION,

  // ===== 模式 1：cordis 宿主入口 =====
  /**
   * @param {object} ctx 宿主 cordis context
   * @param {object} [config] cordis.yml 中的插件配置
   *   - port: 本机服务端口（默认 22218）
   *   - host: 绑定地址（默认 127.0.0.1，仅宿主反代可达）
   *   - mountPath: 宿主 WebServer 挂载前缀（默认 /ds2api）
   *   - adminKey / binaryPath / dataDir / defaultMaxTokens / requestTimeoutMs
   */
  async apply(ctx, config = {}) {
    console.log(`[${PLUGIN_NAME}] cordis apply：准备拉起 DS2API 服务并注册模型供应商...`);
    const pluginDir = __dirname;
    const cfg = {
      host: '127.0.0.1',
      mountPath: '/ds2api',
      ...config,
    };

    let service;
    let apiKey = '';
    let dataDir = (cfg && cfg.dataDir) || path.join(pluginDir, 'data');
    try {
      ({ dataDir, apiKey } = prepareDataDir(pluginDir, cfg));
      service = await startService(pluginDir, cfg, dataDir);
    } catch (err) {
      console.error(`[${PLUGIN_NAME}] 启动失败: ${err.message}`);
      this.registerSidebar(ctx, null, cfg);
      return;
    }
    this.service = service;

    // 1) 模型供应商路由（DSH 模型选择器可直接选用 ds2api 模型）
    try {
      const adapter = createAdapter(service, apiKey, cfg);
      this.adapter = adapter;
      registerModelProvider(ctx, adapter);
    } catch (err) {
      console.warn(`[${PLUGIN_NAME}] 模型供应商注册失败（独立端口仍可用）: ${err.message}`);
    }

    // 2) 宿主 webServer 前缀反代（对外只经宿主端口）
    let mounted = false;
    try {
      if (ctx && typeof ctx.inject === 'function') {
        ctx.inject(['webServer'], (serverCtx) => {
          const mountPath = cfg.mountPath || '/ds2api';
          if (mountWebServer(serverCtx, mountPath, createPrefixProxy({ prefix: mountPath, port: service.port }))) {
            mounted = true;
            console.log(
              `[${PLUGIN_NAME}] ✅ 已挂载至宿主 WebServer: ${mountPath}/（API: ${mountPath}/v1/... · 管理台: ${mountPath}/admin）`
            );
          }
        });
      }
    } catch (err) {
      console.warn(`[${PLUGIN_NAME}] webServer 挂载失败（保留独立端口）: ${err.message}`);
    }

    // 3) 尝试向设置面板注册入口
    try {
      if (ctx && typeof ctx.inject === 'function') {
        ctx.inject(['settings'], (sCtx) => {
          if (sCtx && sCtx.settings && typeof sCtx.settings.register === 'function') {
            sCtx.settings.register('ds2api', {
              title: 'DS2API 服务',
              description: 'DeepSeek → OpenAI/Claude/Gemini 兼容 API · 模型供应商 ds2api',
              schema: {},
            });
          }
        });
      }
    } catch {}

    this.registerSidebar(ctx, service, cfg, mounted);

    console.log(
      `[${PLUGIN_NAME}] 服务就绪: 本机 http://127.0.0.1:${service.port}` +
        (mounted ? `（对外经宿主 ${cfg.mountPath}/ 反代）` : '（宿主未提供 webServer，直接使用本机端口）')
    );
  },

  // ===== 模式 2：兼容生命周期入口 =====
  async activate(context) {
    console.log(`[${PLUGIN_NAME}] activate：准备随引擎拉起 DS2API 后台服务...`);
    const pluginDir = __dirname;
    const config = (context && context.config) || {};
    let service;
    let apiKey = '';
    try {
      const prepared = prepareDataDir(pluginDir, config);
      apiKey = prepared.apiKey;
      service = await startService(pluginDir, config, prepared.dataDir);
    } catch (err) {
      console.error(`[${PLUGIN_NAME}] 启动失败: ${err.message}`);
      this.service = service;
      this.registerSidebar(context, null, { mountPath: '/ds2api' });
      return;
    }
    this.service = service;
    try {
      const adapter = createAdapter(service, apiKey, config);
      this.adapter = adapter;
      registerModelProvider(context, adapter);
    } catch (err) {
      console.warn(`[${PLUGIN_NAME}] 模型供应商注册失败: ${err.message}`);
    }
    this.registerSidebar(context, service, { mountPath: '/ds2api' });
  },

  registerSidebar(ctx, service, cfg, mounted = false) {
    try {
      const adminUrl = service ? `http://127.0.0.1:${service.port}/admin` : null;
      const html = !service
        ? `<div style="padding:12px;font-size:12px;color:#b91c1c;">
             <h4>⚠️ DS2API 启动失败</h4>
             <p>请查看 DSH 日志中的 [${PLUGIN_NAME}] 输出。</p>
             <p>常见原因：缺少平台二进制（运行 <code>scripts/build-binaries.sh</code> 或 <code>scripts/fetch-binaries.sh</code>）。</p>
           </div>`
        : `<div style="display:flex;flex-direction:column;height:100%;">
             <div style="padding:8px 12px;font-size:12px;color:#64748b;border-bottom:1px solid #e2e8f0;">
               DS2API 后台服务运行中 ·
               <a href="${adminUrl}" target="_blank" style="color:#0ea5e9;">新窗口打开管理面板</a>
               ${mounted ? ` · 也可经宿主访问 <code>${cfg.mountPath}/admin</code>` : ''}
             </div>
             <iframe src="${adminUrl}" style="flex:1;border:0;width:100%;"></iframe>
           </div>`;
      if (ctx && ctx.sidebar && typeof ctx.sidebar.registerView === 'function') {
        ctx.sidebar.registerView('ds2api-admin', {
          title: 'DS2API 服务',
          icon: 'server',
          render: () => ({ type: 'webview', html }),
        });
        console.log(`[${PLUGIN_NAME}] 已注册侧边栏管理面板视图`);
      } else {
        console.log(`[${PLUGIN_NAME}] 当前宿主不支持侧边栏视图注册，跳过（服务不受影响）`);
      }
    } catch (err) {
      console.warn(`[${PLUGIN_NAME}] 注册视图失败（不影响服务）: ${err.message}`);
    }
  },

  /** 兼容 cordis 作用域释放与旧生命周期两种停止方式 */
  async deactivate() {
    console.log(`[${PLUGIN_NAME}] 正在停止 DS2API 服务...`);
    if (this.service) {
      await this.service.stop();
    }
    console.log(`[${PLUGIN_NAME}] 服务已停止`);
  },

  // 暴露给宿主/测试的内部工具
  __internal: { createPrefixProxy, matchesPrefix, Ds2apiService, Ds2apiAdapter, ensurePluginKey },
};

module.exports = plugin;
