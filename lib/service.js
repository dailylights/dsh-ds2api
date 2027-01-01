/**
 * DS2API 进程生命周期管理（随 DSH 引擎启动、崩溃自动重启、随插件卸载优雅退出）
 *
 * 可靠性要点：
 *  - start() 先探活：端口已有健康 ds2api 实例（宿主崩溃遗留的子进程）时直接复用，
 *    不再因 assertPortFree() 抛错导致「重启永远失败」；
 *  - 子进程 detached（非 Windows）+ pidfile：父进程被 SIGKILL 后仍可按 pid 精确回收；
 *  - stop() 按进程组发送 SIGTERM/SIGKILL，并清理复用实例的 pidfile；
 *  - restart() 会先回收本插件的孤儿进程再拉起新实例。
 */
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const RESTART_BACKOFF_MS = 3000;
const HEALTH_CHECK_INTERVAL_MS = 1000;
const HEALTH_CHECK_MAX_TRIES = 30;
const SIGTERM_GRACE_MS = 5000;

class Ds2apiService {
  /**
   * @param {object} opts
   * @param {string} opts.binaryPath ds2api 可执行文件路径
   * @param {string} opts.dataDir    配置/日志持久化目录
   * @param {number} [opts.port]     服务端口（默认 22218）
   * @param {string} [opts.host]     绑定地址（默认 0.0.0.0；cordis 宿主反代场景传 127.0.0.1）
   * @param {string} [opts.adminKey] 管理台密钥（缺省自动生成）
   * @param {(msg: string) => void} [opts.log]
   */
  constructor(opts) {
    this.binaryPath = opts.binaryPath;
    this.dataDir = opts.dataDir;
    this.port = opts.port || 22218;
    this.host = opts.host || '';
    this.adminKey = opts.adminKey || this.generateAdminKey();
    this.log = opts.log || ((msg) => console.log(`[dsh-ds2api] ${msg}`));
    this.child = null;
    this.stopping = false;
    this.adopted = false;
    this.adoptedPid = null;
    this.restartTimer = null;
    this.logFile = path.join(this.dataDir, 'ds2api.log');
    this.pidFile = path.join(this.dataDir, 'ds2api.pid');
  }

  generateAdminKey() {
    return 'sk-admin-' + require('node:crypto').randomBytes(16).toString('hex');
  }

  /** 探测端口上是否已有健康的 ds2api 实例 */
  probeHealthy() {
    return new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port: this.port, path: '/healthz', timeout: 1500 }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
    });
  }

  readPidFile() {
    try {
      const pid = Number.parseInt(fs.readFileSync(this.pidFile, 'utf8').trim(), 10);
      return Number.isInteger(pid) && pid > 1 ? pid : null;
    } catch {
      return null;
    }
  }

  writePidFile(pid) {
    try {
      fs.writeFileSync(this.pidFile, String(pid), { mode: 0o600 });
    } catch (err) {
      this.log(`写入 pidfile 失败: ${err.message}`);
    }
  }

  clearPidFile(pid) {
    try {
      if (pid == null || this.readPidFile() === pid) fs.unlinkSync(this.pidFile);
    } catch {}
  }

  static isAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return Boolean(err && err.code === 'EPERM');
    }
  }

  /** 向 detached 子进程所在进程组发送信号，避免孙进程残留 */
  sendToPid(pid, signal) {
    try {
      if (process.platform !== 'win32') process.kill(-pid, signal);
      else process.kill(pid, signal);
    } catch {
      try { process.kill(pid, signal); } catch {}
    }
  }

  /** 终止指定 pid（进程组）并等待退出 */
  async terminatePid(pid) {
    if (!pid || pid === process.pid || !Ds2apiService.isAlive(pid)) return;
    this.sendToPid(pid, 'SIGTERM');
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && Ds2apiService.isAlive(pid)) {
      await new Promise((r) => setTimeout(r, 150));
    }
    if (Ds2apiService.isAlive(pid)) {
      if (process.platform === 'win32') {
        try { spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
      } else {
        this.sendToPid(pid, 'SIGKILL');
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    this.clearPidFile(pid);
  }

  /** 按 pidfile 精确回收上次宿主崩溃遗留的本插件子进程（不影响其它服务） */
  async reclaimOrphan() {
    const pid = this.readPidFile();
    if (!pid || pid === process.pid || !Ds2apiService.isAlive(pid)) {
      this.clearPidFile();
      return false;
    }
    this.log(`发现残留 ds2api 子进程 pid=${pid}，尝试回收...`);
    await this.terminatePid(pid);
    this.log(`残留子进程 pid=${pid} 已回收`);
    return true;
  }

  /** 启动服务（带健康实例复用、孤儿回收与崩溃监督循环） */
  async start() {
    if (!fs.existsSync(this.binaryPath)) {
      throw new Error(`ds2api binary not found: ${this.binaryPath}（先运行 scripts/build-binaries.sh 或在配置中指定 binaryPath）`);
    }
    // 宿主崩溃/重启后，detached 子进程可能仍健康运行：直接复用，避免端口占用死锁
    if (await this.probeHealthy()) {
      this.adopted = true;
      this.adoptedPid = this.readPidFile();
      this.stopping = false;
      this.log(`复用端口 ${this.port} 上已运行的健康 ds2api 实例（不重复拉起）`);
      this.log(`配置文件: ${path.join(this.dataDir, 'config.json')}`);
      return `http://127.0.0.1:${this.port}`;
    }
    await this.reclaimOrphan();
    await this.assertPortFree();
    this.adopted = false;
    this.adoptedPid = null;
    this.stopping = false;
    await this.spawnChild();
    await this.waitHealthy();
    this.log(`服务就绪: http://127.0.0.1:${this.port} （管理台 /admin，密钥 ${this.adminKey}）`);
    this.log(`配置文件: ${path.join(this.dataDir, 'config.json')}`);
    return `http://127.0.0.1:${this.port}`;
  }

  /** 端口占用预检：仅在确认无健康 ds2api 后调用，避免误杀其它服务 */
  assertPortFree() {
    return new Promise((resolve, reject) => {
      const probe = http.get({ host: '127.0.0.1', port: this.port, path: '/healthz', timeout: 1500 }, (res) => {
        res.resume();
        reject(new Error(`端口 ${this.port} 已被其它健康服务占用，请更换端口或停止该服务后重试`));
      });
      probe.on('error', () => resolve());
      probe.on('timeout', () => { probe.destroy(); resolve(); });
    });
  }

  spawnChild() {
    return new Promise((resolve, reject) => {
      const logFd = fs.openSync(this.logFile, 'a');
      // 二进制路径统一转绝对路径：子进程 cwd 会切到数据目录，相对路径会解析失败
      const binaryAbs = path.resolve(this.binaryPath);
      const child = spawn(binaryAbs, [], {
        cwd: this.dataDir,
        env: {
          ...process.env,
          PORT: String(this.port),
          DS2API_CONFIG_PATH: path.join(this.dataDir, 'config.json'),
          DS2API_ADMIN_KEY: this.adminKey,
          ...(this.host ? { DS2API_HOST: this.host } : {}),
        },
        stdio: ['ignore', logFd, logFd],
        // Unix 下脱离父进程组：宿主被 SIGKILL 时子进程不随之消失，但可通过 pidfile 精确回收
        detached: process.platform !== 'win32',
      });
      fs.closeSync(logFd);
      this.child = child;
      this.writePidFile(child.pid);

      child.on('error', (err) => {
        this.log(`进程启动失败: ${err.message}`);
        this.clearPidFile(child.pid);
        reject(err);
      });

      // 崩溃监督：非主动停止时自动重启
      child.on('exit', (code, signal) => {
        this.child = null;
        this.clearPidFile(child.pid);
        if (this.stopping) {
          this.log(`服务已停止 (code=${code}, signal=${signal})`);
          return;
        }
        this.log(`进程异常退出 (code=${code})，${RESTART_BACKOFF_MS}ms 后自动重启...`);
        this.restartTimer = setTimeout(async () => {
          try {
            await this.spawnChild();
            await this.waitHealthy();
            this.log('自动重启完成，服务恢复');
          } catch (err) {
            this.log(`自动重启失败: ${err.message}，继续重试`);
            this.spawnChild().catch(() => {});
          }
        }, RESTART_BACKOFF_MS);
      });

      resolve();
    });
  }

  /** 轮询 /healthz 直至就绪 */
  waitHealthy() {
    return new Promise((resolve, reject) => {
      let tries = 0;
      const timer = setInterval(() => {
        tries += 1;
        const req = http.get({ host: '127.0.0.1', port: this.port, path: '/healthz', timeout: 2000 }, (res) => {
          clearInterval(timer);
          res.resume();
          resolve();
        });
        req.on('error', () => {
          if (tries >= HEALTH_CHECK_MAX_TRIES || (this.child === null && this.stopping)) {
            clearInterval(timer);
            reject(new Error(`健康检查超时（${tries} 次）`));
          }
        });
        req.on('timeout', () => req.destroy());
      }, HEALTH_CHECK_INTERVAL_MS);
    });
  }

  /** 优雅停止：复用实例按 pidfile 清理；自管实例 SIGTERM → 宽限期 → SIGKILL */
  async stop() {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.adopted) {
      const pid = this.adoptedPid;
      this.adopted = false;
      this.adoptedPid = null;
      if (pid) await this.terminatePid(pid);
      return;
    }
    const child = this.child;
    if (!child) return;
    const pid = child.pid;
    return new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        if (process.platform === 'win32') {
          try { spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
        } else {
          this.sendToPid(pid, 'SIGKILL');
        }
        this.clearPidFile(pid);
        resolve();
      }, SIGTERM_GRACE_MS);
      child.once('exit', () => {
        clearTimeout(killTimer);
        this.clearPidFile(pid);
        resolve();
      });
      try {
        if (process.platform !== 'win32') this.sendToPid(pid, 'SIGTERM');
        else child.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        this.clearPidFile(pid);
        resolve();
      }
    });
  }

  /** 重启：回收孤儿/停止 → 等待端口释放 → 重新拉起（更换 API key 等需要重新加载配置的场景） */
  async restart() {
    await this.stop();
    await this.reclaimOrphan();
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        await this.assertPortFree();
        break;
      } catch (err) {
        if (Date.now() > deadline) throw err;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
    this.adopted = false;
    this.adoptedPid = null;
    this.stopping = false;
    return this.start();
  }

  get baseUrl() {
    return `http://127.0.0.1:${this.port}`;
  }
}

module.exports = { Ds2apiService };
