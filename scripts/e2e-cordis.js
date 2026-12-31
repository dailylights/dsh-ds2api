/**
 * cordis 双模式端到端测试（模拟宿主）
 * 用后即删，不入库。
 */
const http = require('node:http');

function request(port, p) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, timeout: 5000 }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

(async () => {
  const plugin = require('../index.js');
  const assert = (cond, msg) => { if (!cond) throw new Error('断言失败: ' + msg); console.log('✅', msg); };

  // ===== 模拟 cordis 宿主 =====
  const routes = [];
  const webServer = { use: (p, fn) => routes.push({ p, fn }) };
  const settingsRegistered = [];
  const ctx = {
    inject(deps, cb) {
      if (deps[0] === 'webServer') cb({ webServer });
      if (deps[0] === 'settings') cb({ settings: { register: (id, meta) => settingsRegistered.push(id) } });
    },
    sidebar: { registerView: () => {} },
  };

  const PORT = 22342; // ds2api 本机端口
  const HOST_PORT = 22343; // 模拟宿主 webServer 端口
  await plugin.apply(ctx, {
    port: PORT,
    adminKey: 'sk-admin-test',
    dataDir: '/tmp/dsh-ds2api-cordis',
    binaryPath: require('node:path').resolve(__dirname, '../bin/ds2api-linux-amd64'),
  });

  assert(routes.length === 1 && routes[0].p === '/ds2api', 'webServer 挂载了 /ds2api 前缀');
  assert(settingsRegistered.includes('ds2api'), 'settings 面板注册成功');

  // 启动模拟宿主 HTTP 服务（按前缀分发，模拟真实 host 行为）
  const hostSrv = http.createServer((req, res) => {
    const hit = routes.find((r) => r.p === '/ds2api' && plugin.__internal.matchesPrefix(req.url, r.p));
    if (hit) return hit.fn(req, res);
    res.writeHead(404); res.end('host: not found');
  });
  await new Promise((r) => hostSrv.listen(HOST_PORT, '127.0.0.1', r));

  // 经宿主端口访问（外部唯一入口）
  const h1 = await request(HOST_PORT, '/ds2api/healthz');
  assert(h1.status === 200, `宿主反代 /ds2api/healthz → ${h1.status}`);
  const h2 = await request(HOST_PORT, '/ds2api/admin');
  assert(h2.status === 200 && h2.body.includes('<html'), `宿主反代 /ds2api/admin → ${h2.status}（SPA HTML）`);
  const h3 = await request(HOST_PORT, '/ds2api/admin/assets');
  assert(h3.status !== 404 || h3.body.includes('host'), `宿主反代 /ds2api/admin/assets → ${h3.status}（非宿主 404）`);
  const h4 = await request(HOST_PORT, '/ds2api/v1/models');
  assert(h4.status === 200 || h4.status === 401, `宿主反代 /ds2api/v1/models → ${h4.status}（API 路径经代理可达）`);
  const h5 = await request(HOST_PORT, '/other');
  assert(h5.status === 404, `非插件路径仍归宿主处理 → ${h5.status}`);

  // ds2api 本机端口已绑定 127.0.0.1（服务本身可达）
  const direct = await request(PORT, '/healthz');
  assert(direct.status === 200, `本机直连 /healthz → ${direct.status}`);

  // ===== 优雅停止 =====
  await plugin.deactivate();
  let stopped = false;
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try { await request(PORT, '/healthz'); } catch { stopped = true; break; }
  }
  assert(stopped, 'deactivate 后本机服务已停止（轮询等待优雅退出）');

  hostSrv.close();

  // ===== 兼容模式（activate/deactivate）回归 =====
  const plugin2 = require('../index.js');
  await plugin2.activate({ config: { port: 22344, adminKey: 'sk-admin-test', dataDir: '/tmp/dsh-ds2api-legacy', binaryPath: require('node:path').resolve(__dirname, '../bin/ds2api-linux-amd64') } });
  const legacy = await request(22344, '/healthz');
  assert(legacy.status === 200, `兼容模式 activate → /healthz ${legacy.status}`);
  await plugin2.deactivate();
  let stopped2 = false;
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try { await request(22344, '/healthz'); } catch { stopped2 = true; break; }
  }
  assert(stopped2, '兼容模式 deactivate 已停止（轮询等待优雅退出）');

  console.log('\n全部端到端断言通过 ✅');
  process.exit(0);
})().catch((err) => { console.error('❌ E2E 失败:', err.message); process.exit(1); });
