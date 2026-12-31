/**
 * DS2API 插件主入口（cordis 双模式）
 *
 * 模式 1（进阶 · cordis 宿主）：宿主调用 apply(ctx, config)
 *  - 服务绑定 127.0.0.1（不对外暴露独立端口）
 *  - ctx.inject(['webServer']) 把 /ds2api/* 前缀反代挂进宿主 WebServer：
 *    外部只需宿主一个端口，API 与管理面板均经 /ds2api/... 访问
 *  - 兼容尝试 ctx.inject(['settings']) 与 ctx.sidebar 注册菜单入口
 *
 * 模式 2（兼容 · 生命周期）：宿主调用 activate(context) / deactivate()
 *  - 服务独立端口运行（可 LAN 访问），并注册侧边栏 iframe 视图
 *
 * 两种模式共用同一套进程监督（崩溃自动重启、优雅退出）。
 */
const path = require('node:path');
const fs = require('node:fs');
const { Ds2apiService } = require('./lib/service');
const { resolveBinaryPath } = require('./lib/binary');
const { createPrefixProxy, matchesPrefix } = require('./lib/proxy');

const PLUGIN_NAME = 'dsh-ds2api';
const PLUGIN_VERSION = '1.1.0';

/** 共享启动流程：定位二进制 → 拉起子进程 → 健康检查 */
async function startService(pluginDir, config, log) {
  const dataDir = (config && config.dataDir) || path.join(pluginDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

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
   *   - adminKey / binaryPath / dataDir 同旧模式
   */
  async apply(ctx, config = {}) {
    console.log(`[${PLUGIN_NAME}] cordis apply：准备拉起 DS2API 服务...`);
    const pluginDir = __dirname;
    const cfg = {
      host: '127.0.0.1',
      mountPath: '/ds2api',
      ...config,
    };

    let service;
    try {
      service = await startService(pluginDir, cfg);
    } catch (err) {
      console.error(`[${PLUGIN_NAME}] 启动失败: ${err.message}`);
      this.registerSidebar(ctx, null, cfg);
      return;
    }
    this.service = service;

    // 1) 宿主提供 webServer 容器时，挂载前缀反代（对外只经宿主端口）
    let mounted = false;
    try {
      if (ctx && typeof ctx.inject === 'function') {
        ctx.inject(['webServer'], (serverCtx) => {
          const server = serverCtx && serverCtx.webServer;
          if (server && typeof server.use === 'function') {
            const mountPath = cfg.mountPath || '/ds2api';
            server.use(mountPath, createPrefixProxy({ prefix: mountPath, port: service.port }));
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

    // 2) 尝试向设置面板注册入口
    try {
      if (ctx && typeof ctx.inject === 'function') {
        ctx.inject(['settings'], (sCtx) => {
          if (sCtx && sCtx.settings && typeof sCtx.settings.register === 'function') {
            sCtx.settings.register('ds2api', {
              title: 'DS2API 服务',
              description: 'DeepSeek → OpenAI/Claude/Gemini 兼容 API 后台服务',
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
    try {
      service = await startService(pluginDir, config);
    } catch (err) {
      console.error(`[${PLUGIN_NAME}] 启动失败: ${err.message}`);
      this.service = service;
      this.registerSidebar(context, null, { mountPath: '/ds2api' });
      return;
    }
    this.service = service;
    this.registerSidebar(context, service, { mountPath: '/ds2api' });
  },

  registerSidebar(ctx, service, cfg, mounted = false) {
    try {
      const adminUrl = service
        ? `http://127.0.0.1:${service.port}/admin`
        : null;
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
  __internal: { createPrefixProxy, matchesPrefix, Ds2apiService },
};

module.exports = plugin;
