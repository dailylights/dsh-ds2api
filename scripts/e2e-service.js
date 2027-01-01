/**
 * 进程监督回归：宿主崩溃后残留子进程堵端口 → 新实例复用 / 回收 / 重启
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Ds2apiService } = require('../lib/service');

const BIN = path.resolve(__dirname, '../bin/ds2api-linux-amd64');
const DATA = '/tmp/dsh-ds2api-service-e2e';
const PORT = 22361;

function makeService() {
  return new Ds2apiService({
    binaryPath: BIN,
    dataDir: DATA,
    port: PORT,
    host: '127.0.0.1',
    adminKey: 'sk-admin-service-test',
    log: () => {},
  });
}

async function waitFor(check, timeoutMs, label) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timeout: ${label}`);
}

(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });

  // 1) 首次启动：生成 pidfile 且健康
  const first = makeService();
  await first.start();
  const firstPid = first.child && first.child.pid;
  assert(firstPid && Ds2apiService.isAlive(firstPid), '首次启动拉起子进程');
  assert.equal(Number(fs.readFileSync(first.pidFile, 'utf8').trim()), firstPid, 'pidfile 记录子进程 pid');
  assert.equal(await first.probeHealthy(), true, '首次启动健康');
  console.log('✅ 首次启动健康并写入 pidfile');

  // 2) 模拟宿主被 SIGKILL：不调用 stop()，模拟新 supervisor 实例启动
  const second = makeService();
  await second.start();
  assert.equal(second.adopted, true, '新实例检测到健康残留实例并选择复用');
  assert.equal(second.child, null, '复用模式不重复 spawn');
  assert.equal(await second.probeHealthy(), true, '复用后服务仍健康');
  assert.equal(second.adoptedPid, firstPid, '复用实例记录 pidfile 归属');
  console.log('✅ 宿主崩溃后新实例复用健康子进程（不再报端口占用）');

  // 3) 复用实例 stop()：按 pidfile 终止孤儿并清理 pidfile
  await second.stop();
  assert.equal(Ds2apiService.isAlive(firstPid), false, '复用实例停止后孤儿进程已回收');
  assert.equal(fs.existsSync(second.pidFile), false, 'pidfile 已清理');
  await waitFor(async () => !(await second.probeHealthy()), 5000, 'port released');
  console.log('✅ 复用实例停止时精确回收孤儿进程');

  // 4) 端口释放后可重新拉起并正常 restart
  const third = makeService();
  await third.start();
  const thirdPid = third.child && third.child.pid;
  await third.restart();
  const restartedPid = third.child && third.child.pid;
  assert(restartedPid && restartedPid !== thirdPid, 'restart 拉起新 pid');
  assert.equal(await third.probeHealthy(), true, 'restart 后健康');
  await third.stop();
  assert.equal(await third.probeHealthy(), false, 'stop 后端口释放');
  console.log('✅ restart / stop 正常，无残留进程');

  fs.rmSync(DATA, { recursive: true, force: true });
  console.log('\n服务监督断言全部通过 ✅');
})().catch((err) => {
  console.error('❌ e2e-service 失败:', err.message);
  process.exit(1);
});
