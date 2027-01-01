/*
 * SPDX-License-Identifier: MITNC-1.0
 * Copyright (c) 2026 dailylights — original dsh-ds2api contribution (MIT + NO CLAUDE).
 */

/**
 * DS2API 插件主入口（cordis 双模式）
 *
 * 模式 1（cordis 宿主）：宿主调用 apply(ctx, config)
 *  - 启动阶段自举插件 API Key，并接入宿主凭据体系（ctx.get('credentials')）：
 *      优先级 宿主凭据 DS2API_API_KEY → 环境变量 → 插件自举 key；首次自动把自举 key
 *      写入宿主凭据服务（装完即用），凭据变更事件会自动同步 config.json 并重启服务。
 *  - 拉起 ds2api 子进程（绑定 127.0.0.1）
 *  - 注册 DSH 模型供应商路由（ctx.llm.registerAdapter）：模型直接出现在
 *    DSH 模型选择器里，开箱即可对话；并注册实时模型目录发现回调
 *  - ctx.inject(['webServer']) 把 /ds2api/* 前缀反代挂进宿主 WebServer
 *    （兼容两种宿主 HTTP API 形态：server.register({kind:'prefix'}) 与 server.use），
 *    并挂载原生面板 API /api/ds2api/（同源、仅 POST）
 *  - 原生 React 面板（lib/client.js）通过 slots 提供侧边栏入口与主面板
 *
 * 模式 2（兼容生命周期）：宿主调用 activate(context) / deactivate()
 *  - 服务独立端口运行，并注册侧边栏 iframe 视图（同时也会尝试注册模型供应商）
 *
 * 两种模式共用同一套进程监督（崩溃自动重启、优雅退出）、凭据解析与供应商注册逻辑。
 */
const path = require('node:path');
const fs = require('node:fs');
const { Ds2apiService } = require('./lib/service');
const { resolveBinaryPath } = require('./lib/binary');
const { createPrefixProxy, matchesPrefix } = require('./lib/proxy');
const { Ds2apiAdapter, ROUTE: DS2API_ROUTE } = require('./lib/adapter');
const { ensurePluginKey } = require('./lib/key');
const { CREDENTIAL_NAME, resolveCredentialKey } = require('./lib/credential');
const { PluginSettings } = require('./lib/settings');
const { createPanelHandler, sameOrigin, PANEL_PREFIX } = require('./lib/panel');

const PLUGIN_NAME = 'dsh-ds2api';
const PLUGIN_VERSION = require('./package.json').version;
const PANEL_MOUNT = PANEL_PREFIX.replace(/\/+$/, '');
/** 管理台的同源挂载路径：ds2api 管理前端把 /admin/... 写死在资源/接口/路由中，必须挂在根上。 */
const ADMIN_MOUNT = '/admin';
/** 网页登录同源代理所需最小前缀：DeepSeek 登录页静态资源(/cd)与登录 API(/api/v0)必须与 /login 同源。 */
const LOGIN_MOUNT = '/login';
const CD_MOUNT = '/cd';
const UPSTREAM_API_MOUNT = '/api/v0';

/** 计算并准备数据目录，随后自举插件 API Key（须在子进程启动前完成，config 才会被加载）。 */
function prepareDataDir(pluginDir, config) {
  const dataDir = (config && config.dataDir) || path.join(pluginDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const bootstrapKey = ensurePluginKey(dataDir);
  return { dataDir, bootstrapKey };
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

/** 构造模型供应商适配器（settings 按请求时读取，端口/key/超时变更即时生效）。 */
function createAdapter(service, getKey, settings) {
  return new Ds2apiAdapter({
    settings: () => ({
      baseURL: service.baseUrl,
      apiKey: getKey(),
      defaultMaxTokens: settings.get().defaultMaxTokens,
      requestTimeoutMs: settings.get().requestTimeoutMs,
    }),
  });
}

/** 凭据状态：当前生效 key + 来源 + 是否已自动注入宿主凭据体系。 */
function createCredentialState({ ctx, dataDir, bootstrapKey }) {
  let currentKey = bootstrapKey;
  let source = 'plugin-key';
  let injected = false;
  return {
    name: CREDENTIAL_NAME,
    get: () => ({ key: currentKey, source, injected }),
    /**
     * 重新解析生效 key（宿主凭据 → 环境变量 → 自举 key）并同步 config.json。
     * @param {{ autoInject?: boolean }} [opts]
     */
    async refresh({ autoInject = false } = {}) {
      const next = await resolveCredentialKey({
        ctx,
        dataDir,
        bootstrapKey,
        autoInject,
        warn: (msg) => console.warn(`[${PLUGIN_NAME}] ${msg}`),
      });
      const changed = next.key !== currentKey;
      currentKey = next.key;
      source = next.source;
      if (next.injected) injected = true;
      return { ...next, changed };
    },
  };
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
 * 安全获取宿主服务。
 *
 * cordis 的上下文对未通过 inject 声明的服务做了访问保护：直接读 `ctx.llm` / `ctx.sidebar`
 * 会抛出 `cannot get property "llm" without inject`。因此统一走 `ctx.get(name)`（可选服务查询），
 * 拿不到再尝试属性访问（旧式普通对象 context），任何异常都吞掉。
 */
function getService(ctx, name) {
  if (!ctx) return undefined;
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(name);
      if (value !== undefined && value !== null) return value;
    }
  } catch {
    // 某些 cordis 版本 ctx.get 也可能要求声明；忽略，退回属性访问
  }
  try {
    const value = ctx[name];
    if (value !== undefined && value !== null) return value;
  } catch {
    // 未注入时 cordis 访问服务属性会抛错：视为没有该服务
  }
  return undefined;
}

/** 宿主 web 端/LLM 注册所需的服务名清单（也用于文档与测试）。 */
const OPTIONAL_SERVICES = Object.freeze(['llm', 'webServer', 'settings', 'credentials', 'sidebar']);

/**
 * 向宿主 llm 内核注册模型供应商路由。
 *
 * 时序与兼容：
 *  - 直接可取（ctx.get('llm') / 旧式 context.llm）→ 立即注册；
 *  - cordis 严格宿主：必须在 ctx.inject(['llm'], scoped => ...) 的注入作用域内访问服务，
 *    绝不能直接读未声明的 ctx.llm（会抛 "cannot get property llm without inject"）。
 */
function registerModelProvider(ctx, adapter) {
  let bound = false;
  const bind = (llm, scope) => {
    if (bound || !llm || typeof llm.registerAdapter !== 'function') return false;
    let ns = DS2API_ROUTE;
    try {
      const fromScope = scope && scope.fiber && scope.fiber.entry && scope.fiber.entry.options && scope.fiber.entry.options.id;
      const fromRoot = ctx && ctx.fiber && ctx.fiber.entry && ctx.fiber.entry.options && ctx.fiber.entry.options.id;
      const id = fromScope || fromRoot;
      if (typeof id === 'string' && id !== '') ns = id;
    } catch {
      // fiber 不可读时使用滚动路由名
    }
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

  // 1) 直接可取得服务（旧式 context / 未受保护的可选服务查询）
  const direct = getService(ctx, 'llm');
  if (bind(direct, ctx)) return true;

  // 2) cordis 严格宿主：经 inject 作用域取得 llm
  if (ctx && typeof ctx.inject === 'function') {
    try {
      ctx.inject(['llm'], (scoped) => {
        bind(getService(scoped, 'llm'), scoped);
      });
    } catch (err) {
      console.warn(`[${PLUGIN_NAME}] llm 服务注入失败（模型供应商未注册）: ${err.message}`);
    }
  }
  return false;
}

/** 把（前缀）处理器挂到宿主 WebServer（兼容 register({kind:'prefix'}) 与 use(path, fn) 两种 API）。 */
function mountWebServer(serverCtx, mountPath, handler, opts = {}) {
  const server = getService(serverCtx, 'webServer');
  if (!server) return false;
  if (typeof server.register === 'function') {
    const route = { kind: opts.kind || 'prefix', path: mountPath, handler };
    if (opts.auth) route.auth = opts.auth;
    const doRegister = () => server.register(route);
    if (serverCtx && typeof serverCtx.effect === 'function') {
      serverCtx.effect(() => doRegister(), `${PLUGIN_NAME}: ${mountPath} route`);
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
   *   - mountRootLogin: 是否在宿主根挂 /login /sign_in /cd /api/v0（默认 true；宿主命名空间冲突时可设 false）
   *   - adminKey / binaryPath / dataDir / defaultMaxTokens / requestTimeoutMs
   */
  async apply(ctx, config = {}) {
    console.log(`[${PLUGIN_NAME}] cordis apply：准备拉起 DS2API 服务并注册模型供应商...`);
    const pluginDir = __dirname;
    const cfg = {
      host: '127.0.0.1',
      mountPath: '/ds2api',
      mountRootLogin: true,
      ...config,
    };

    let dataDir = (cfg && cfg.dataDir) || path.join(pluginDir, 'data');
    let bootstrapKey = '';
    try {
      ({ dataDir, bootstrapKey } = prepareDataDir(pluginDir, cfg));
    } catch (err) {
      console.error(`[${PLUGIN_NAME}] 数据目录准备失败: ${err.message}`);
      plugin.registerSidebar(ctx, null, cfg);
      return;
    }

    const settings = new PluginSettings(dataDir, {
      defaultMaxTokens: cfg.defaultMaxTokens,
      requestTimeoutMs: cfg.requestTimeoutMs,
    });

    // 凭据解析 + 自动注入宿主凭据体系（必须在子进程启动前完成，config.json 才会包含生效 key 的哈希）
    const credential = createCredentialState({ ctx, dataDir, bootstrapKey });
    try {
      const resolved = await credential.refresh({ autoInject: true });
      if (resolved.injected) {
        console.log(`[${PLUGIN_NAME}] 已把插件自举 key 写入宿主凭据体系（${CREDENTIAL_NAME}），模型通道零配置可用`);
      }
    } catch (err) {
      console.warn(`[${PLUGIN_NAME}] 凭据解析失败，回退到自举 key: ${err.message}`);
    }

    let service;
    try {
      service = await startService(pluginDir, cfg, dataDir);
    } catch (err) {
      console.error(`[${PLUGIN_NAME}] 启动失败: ${err.message}`);
      plugin.registerSidebar(ctx, null, cfg);
      return;
    }
    plugin.service = service;
    // 生命周期清理：cordis 卸载/重载插件时停止子进程（不依赖调用方的 this 绑定）
    if (ctx && typeof ctx.effect === 'function') {
      try {
        ctx.effect(
          () => () => {
            try {
              const pending = plugin.service && typeof plugin.service.stop === 'function' ? plugin.service.stop() : null;
              if (pending && typeof pending.catch === 'function') pending.catch(() => {});
            } catch {}
          },
          `${PLUGIN_NAME}: stop service`
        );
      } catch {}
    }

    // 1) 模型供应商路由（DSH 模型选择器可直接选用 ds2api 模型）
    let adapter;
    try {
      adapter = createAdapter(service, () => credential.get().key, settings);
      plugin.adapter = adapter;
      registerModelProvider(ctx, adapter);
    } catch (err) {
      console.warn(`[${PLUGIN_NAME}] 模型供应商注册失败（独立端口仍可用）: ${err.message}`);
    }

    // 2) 宿主凭据变更（设置页保存 key / 环境变更）→ 同步 config.json；key 变了就重启服务
    if (ctx && typeof ctx.on === 'function') {
      try {
        let queue = Promise.resolve();
        ctx.on('credentials/reference-updated', () => {
          queue = queue
            .then(async () => {
              const next = await credential.refresh({ autoInject: false });
              if (!next.changed) return;
              if (plugin.adapter && typeof plugin.adapter.invalidateCatalog === 'function') plugin.adapter.invalidateCatalog();
              console.log(`[${PLUGIN_NAME}] 宿主凭据 ${CREDENTIAL_NAME} 已变更（来源: ${next.source}），重启服务使新 key 生效...`);
              await service.restart();
              console.log(`[${PLUGIN_NAME}] 服务已重启，新 key 生效`);
            })
            .catch((err) => console.warn(`[${PLUGIN_NAME}] 凭据变更处理失败: ${err.message}`));
        });
      } catch (err) {
        console.warn(`[${PLUGIN_NAME}] 监听宿主凭据变更失败: ${err.message}`);
      }
    }

    // 3) 宿主 webServer：/ds2api 前缀反代 + /api/ds2api 原生面板 API
    let mounted = false;
    try {
      if (ctx && typeof ctx.inject === 'function') {
        ctx.inject(['webServer'], (serverCtx) => {
          try {
            const mountPath = cfg.mountPath || '/ds2api';
            const mountRootLogin = cfg.mountRootLogin !== false;

            // 3a) 管理台直通：ds2api 管理前端把 /admin/... 绝对路径写死在静态资源引用、API 调用与
            // React Router basename 中——从子路径（/ds2api/admin）加载时浏览器会去请求宿主根的
            // /admin/assets/* 而 404 白屏。因此在宿主根上直接挂 /admin 原样透传到 ds2api 的 /admin，
            // 路径完全一致，零重写、零改写前端。
            if (
              mountWebServer(
                serverCtx,
                ADMIN_MOUNT,
                createPrefixProxy({ prefix: ADMIN_MOUNT, port: service.port, stripPrefix: false })
              )
            ) {
              console.log(`[${PLUGIN_NAME}] ✅ 管理台已挂载至宿主: ${ADMIN_MOUNT}/（同源直通，资源/接口/路由均按 /admin 自洽）`);
            }

            // 3a-2) 同源网页登录通道：只挂最小必需前缀 /login、/sign_in、/cd、/api/v0，
            // 避免抢注宿主根上 /static、/manifest.json、/favicon.ico 等通用命名空间。
            // 若宿主本身占用这些路径，可通过配置 mountRootLogin:false 关闭根挂载（独立端口仍可用）。
            if (mountRootLogin) {
              // 宿主 connection 层对任何跨站请求（sec-fetch-site: cross-site 或外部 Origin）
              // 在路由前直接 403，无法通过路由 auth 放行；因此书签回传必须直连 ds2api 自己的
              // 本机端口（同设备 loopback），由反代把直连地址告诉降级页生成书签。
              const directBase = `http://127.0.0.1:${service.port}`;
              const loginProxyHeaders = { 'x-ds2api-direct-base': directBase };

              const loginRoutes = [
                [LOGIN_MOUNT, '/login'],
                [`${LOGIN_MOUNT}/fallback`, '/login/fallback（书签一键回传引导）'],
                ['/sign_in', '/sign_in（登录页客户端路由刷新）'],
                [CD_MOUNT, '/cd（DeepSeek 前端静态资源）'],
                [UPSTREAM_API_MOUNT, '/api/v0（DeepSeek 登录 API）'],
              ];
              for (const [route, label] of loginRoutes) {
                try {
                  if (
                    mountWebServer(
                      serverCtx,
                      route,
                      createPrefixProxy({ prefix: route, port: service.port, stripPrefix: false, headers: loginProxyHeaders })
                    )
                  ) {
                    console.log(`[${PLUGIN_NAME}] ✅ 网页登录同源路由已挂载: ${label}`);
                  }
                } catch (err) {
                  // 个别前缀若被宿主自身占用不影响核心通道
                  console.warn(`[${PLUGIN_NAME}] 网页登录路由 ${route} 挂载跳过: ${err.message}`);
                }
              }
            } else {
              console.log(`[${PLUGIN_NAME}] 已按配置 mountRootLogin=false 跳过宿主根网页登录路由（独立端口 ${service.port} 仍可用）`);
            }

            // 3b) /ds2api 前缀反代（API 与健康检查）；旧地址 /ds2api/admin* 302 跳转到 /admin*
            const baseProxy = createPrefixProxy({ prefix: mountPath, port: service.port });
            const adminAlias = `${mountPath}/admin`;
            const handleMount = (req, res) => {
              const url = req.url || '/';
              let suffix = null;
              if (matchesPrefix(url, adminAlias)) suffix = url.slice(adminAlias.length);
              else if (matchesPrefix(url, ADMIN_MOUNT)) suffix = url.slice(ADMIN_MOUNT.length);
              if (suffix !== null) {
                res.writeHead(302, { Location: `${ADMIN_MOUNT}${suffix}` });
                res.end();
                return;
              }
              baseProxy(req, res);
            };
            if (mountWebServer(serverCtx, mountPath, handleMount)) {
              mounted = true;
              console.log(
                `[${PLUGIN_NAME}] ✅ 已挂载至宿主 WebServer: ${mountPath}/（API: ${mountPath}/v1/... · 管理台: ${ADMIN_MOUNT}）`
              );
            }
            const panelHandler = createPanelHandler({
              ctx,
              service,
              getAdapter: () => plugin.adapter || adapter,
              settings,
              credential,
              getMountPath: () => mountPath,
              isHostMounted: () => mounted,
              getLoginPath: () => (mounted && cfg.mountRootLogin !== false ? LOGIN_MOUNT : null),
              version: PLUGIN_VERSION,
            });
            if (mountWebServer(serverCtx, PANEL_MOUNT, panelHandler)) {
              console.log(`[${PLUGIN_NAME}] ✅ 原生面板 API 已挂载: ${PANEL_MOUNT}/`);
            }
            if (!mounted) {
              console.log(`[${PLUGIN_NAME}] 宿主 webServer 未能挂载反代，保留本机端口 ${service.port} 直接访问`);
            }
          } catch (err) {
            console.warn(`[${PLUGIN_NAME}] 宿主 webServer 路由挂载失败（保留独立端口）: ${err.message}`);
          }
        });
      } else {
        console.log(`[${PLUGIN_NAME}] 当前宿主不支持服务注入，未挂载 webServer 反代（保留本机端口 ${service.port}）`);
      }
    } catch (err) {
      console.warn(`[${PLUGIN_NAME}] webServer 挂载失败（保留独立端口）: ${err.message}`);
    }

    // 4) 尝试向设置面板注册入口
    try {
      if (ctx && typeof ctx.inject === 'function') {
        ctx.inject(['settings'], (sCtx) => {
          const settingsService = getService(sCtx, 'settings');
          if (settingsService && typeof settingsService.register === 'function') {
            settingsService.register('ds2api', {
              title: 'DS2API 服务',
              description: 'DeepSeek → OpenAI/Claude/Gemini 兼容 API · 模型供应商 ds2api',
              schema: {},
            });
          }
        });
      }
    } catch {}

    plugin.registerSidebar(ctx, service, cfg, mounted);
  },

  // ===== 模式 2：兼容生命周期入口 =====
  async activate(context) {
    console.log(`[${PLUGIN_NAME}] activate：准备随引擎拉起 DS2API 后台服务...`);
    const pluginDir = __dirname;
    const config = (context && context.config) || {};
    const cfg = { mountPath: '/ds2api', ...config };
    let dataDir = (cfg && cfg.dataDir) || path.join(pluginDir, 'data');
    let bootstrapKey = '';
    try {
      ({ dataDir, bootstrapKey } = prepareDataDir(pluginDir, cfg));
    } catch (err) {
      console.error(`[${PLUGIN_NAME}] 数据目录准备失败: ${err.message}`);
      plugin.service = null;
      plugin.registerSidebar(context, null, cfg);
      return;
    }
    const settings = new PluginSettings(dataDir, {
      defaultMaxTokens: cfg.defaultMaxTokens,
      requestTimeoutMs: cfg.requestTimeoutMs,
    });
    const compatCtx = context && typeof context.get === 'function' ? context : undefined;
    const credential = createCredentialState({ ctx: compatCtx, dataDir, bootstrapKey });
    try {
      await credential.refresh({ autoInject: true });
    } catch (err) {
      console.warn(`[${PLUGIN_NAME}] 凭据解析失败，回退到自举 key: ${err.message}`);
    }

    let service;
    try {
      service = await startService(pluginDir, cfg, dataDir);
    } catch (err) {
      console.error(`[${PLUGIN_NAME}] 启动失败: ${err.message}`);
      plugin.service = service;
      plugin.registerSidebar(context, null, cfg);
      return;
    }
    plugin.service = service;
    try {
      const adapter = createAdapter(service, () => credential.get().key, settings);
      plugin.adapter = adapter;
      registerModelProvider(context, adapter);
    } catch (err) {
      console.warn(`[${PLUGIN_NAME}] 模型供应商注册失败: ${err.message}`);
    }
    plugin.registerSidebar(context, service, cfg);
  },

  registerSidebar(ctx, service, cfg, mounted = false) {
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
               ${mounted ? ` · 也可经宿主访问 <code>${ADMIN_MOUNT}</code>` : ''}
             </div>
             <iframe src="${adminUrl}" style="flex:1;border:0;width:100%;"></iframe>
           </div>`;
    const doRegister = (sidebar) => {
      if (!sidebar || typeof sidebar.registerView !== 'function') return false;
      try {
        sidebar.registerView('ds2api-admin', {
          title: 'DS2API 服务',
          icon: 'server',
          render: () => ({ type: 'webview', html }),
        });
        console.log(`[${PLUGIN_NAME}] 已注册侧边栏管理面板视图（旧宿主 iframe 形态）`);
        return true;
      } catch (err) {
        console.warn(`[${PLUGIN_NAME}] sidebar.registerView 调用失败（不影响服务）: ${err.message}`);
        return false;
      }
    };
    try {
      // 先走安全服务获取：cordis 严格宿主直接读 ctx.sidebar 会抛 "cannot get property sidebar without inject"
      if (doRegister(getService(ctx, 'sidebar'))) return;
      // sidebar 可能是稍后才出现的服务：经注入作用域等待（没有该服务的宿主不会回调）
      if (ctx && typeof ctx.inject === 'function') {
        let attempted = false;
        try {
          ctx.inject(['sidebar'], (scoped) => {
            attempted = true;
            if (!doRegister(getService(scoped, 'sidebar'))) {
              console.log(`[${PLUGIN_NAME}] 宿主 sidebar 服务不支持 registerView，跳过（原生面板由 lib/client.js slots 提供）`);
            }
          });
        } catch {}
        if (attempted) return;
        // 现代宿主的侧边栏由客户端 slots 提供，没有 sidebar 服务属正常，无需报错
        return;
      }
      console.log(`[${PLUGIN_NAME}] 当前宿主不支持 sidebar.registerView，跳过（原生面板由 lib/client.js slots 提供）`);
    } catch (err) {
      console.warn(`[${PLUGIN_NAME}] 注册视图失败（不影响服务）: ${err.message}`);
    }
  },

  /** 兼容 cordis 作用域释放与旧生命周期两种停止方式 */
  async deactivate() {
    console.log(`[${PLUGIN_NAME}] 正在停止 DS2API 服务...`);
    if (plugin.service) {
      await plugin.service.stop();
    }
    console.log(`[${PLUGIN_NAME}] 服务已停止`);
  },

  // 暴露给宿主/测试的内部工具
  __internal: {
    createPrefixProxy,
    matchesPrefix,
    Ds2apiService,
    Ds2apiAdapter,
    ensurePluginKey,
    createPanelHandler,
    sameOrigin,
    resolveCredentialKey,
    PluginSettings,
    CREDENTIAL_NAME,
    PANEL_MOUNT,
    ADMIN_MOUNT,
  },
};

module.exports = plugin;
