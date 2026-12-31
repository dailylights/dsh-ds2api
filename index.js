/**
 * DS2API 插件主入口：随 DSH 引擎启动后台服务，并在侧边栏注册管理面板入口
 *
 * 生命周期：
 *  - activate(context)：定位二进制 → 拉起 ds2api 子进程 → 健康检查 → 注册侧边栏视图
 *  - deactivate()：SIGTERM 优雅停止（5s 宽限期后 SIGKILL）
 */
const path = require('node:path');
const fs = require('node:fs');
const { Ds2apiService } = require('./lib/service');
const { resolveBinaryPath } = require('./lib/binary');

module.exports = {
  name: 'dsh-ds2api',
  version: '1.0.0',

  async activate(context) {
    console.log('[dsh-ds2api] 初始化：准备随引擎拉起 DS2API 后台服务...');
    const pluginDir = __dirname;
    const dataDir = (context && context.dataDir) || path.join(pluginDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    this.dataDir = dataDir;

    const config = (context && context.config) || {};
    const port = Number(config.port || process.env.DS2API_PORT || 22218);

    let service;
    try {
      const binaryPath = resolveBinaryPath(pluginDir, config);
      service = new Ds2apiService({ binaryPath, dataDir, port, adminKey: config.adminKey });
      this.baseUrl = await service.start();
    } catch (err) {
      console.error(`[dsh-ds2api] 启动失败: ${err.message}`);
      // 启动失败不应拖垮引擎——注册一个提示视图后返回
      this.service = service;
      this.registerViews(context, true);
      return;
    }

    this.service = service;
    this.registerViews(context, false, port);
  },

  registerViews(context, failed, port) {
    try {
      const adminUrl = `http://127.0.0.1:${port}/admin`;
      const html = failed
        ? `<div style="padding:12px;font-size:12px;color:#b91c1c;">
             <h4>⚠️ DS2API 启动失败</h4>
             <p>请查看 DSH 日志中的 [dsh-ds2api] 输出。</p>
             <p>常见原因：缺少平台二进制（运行 <code>scripts/build-binaries.sh</code>）、端口被占用。</p>
           </div>`
        : `<div style="display:flex;flex-direction:column;height:100%;">
             <div style="padding:8px 12px;font-size:12px;color:#64748b;border-bottom:1px solid #e2e8f0;">
               DS2API 后台服务运行中 ·
               <a href="${adminUrl}" target="_blank" style="color:#0ea5e9;">新窗口打开管理面板</a>
             </div>
             <iframe src="${adminUrl}" style="flex:1;border:0;width:100%;"></iframe>
           </div>`;
      if (context && context.sidebar && typeof context.sidebar.registerView === 'function') {
        context.sidebar.registerView('ds2api-admin', {
          title: 'DS2API 服务',
          icon: 'server',
          render: () => ({ type: 'webview', html }),
        });
        console.log('[dsh-ds2api] 已注册侧边栏管理面板视图');
      } else {
        console.log('[dsh-ds2api] 当前宿主不支持侧边栏视图注册，跳过（服务不受影响）');
      }
    } catch (err) {
      console.warn(`[dsh-ds2api] 注册视图失败（不影响服务）: ${err.message}`);
    }
  },

  async deactivate() {
    console.log('[dsh-ds2api] 引擎即将退出，正在停止 DS2API 服务...');
    if (this.service) {
      await this.service.stop();
    }
    console.log('[dsh-ds2api] 服务已停止');
  },
};
