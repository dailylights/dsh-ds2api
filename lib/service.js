/**
 * DS2API 进程生命周期管理（随 DSH 引擎启动、崩溃自动重启、随插件卸载优雅退出）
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
   * @param {string} [opts.adminKey] 管理台密钥（缺省自动生成）
   * @param {(msg: string) => void} [opts.log]
   */
  constructor(opts) {
    this.binaryPath = opts.binaryPath;
    this.dataDir = opts.dataDir;
    this.port = opts.port || 22218;
    this.adminKey = opts.adminKey || this.generateAdminKey();
    this.log = opts.log || ((msg) => console.log(`[dsh-ds2api] ${msg}`));
    this.child = null;
    this.stopping = false;
    this.restartTimer = null;
    this.logFile = path.join(this.dataDir, 'ds2api.log');
  }

  generateAdminKey() {
    return 'sk-admin-' + require('node:crypto').randomBytes(16).toString('hex');
  }

  /** 启动服务（带健康检查与崩溃监督循环） */
  async start() {
    if (!fs.existsSync(this.binaryPath)) {
      throw new Error(`ds2api binary not found: ${this.binaryPath}（先运行 scripts/build-binaries.sh 或在配置中指定 binaryPath）`);
    }
    this.stopping = false;
    await this.spawnChild();
    await this.waitHealthy();
    this.log(`服务就绪: http://127.0.0.1:${this.port} （管理台 /admin，密钥 ${this.adminKey}）`);
    this.log(`配置文件: ${path.join(this.dataDir, 'config.json')}`);
    return `http://127.0.0.1:${this.port}`;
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
        },
        stdio: ['ignore', logFd, logFd],
        detached: false,
      });
      fs.closeSync(logFd);
      this.child = child;

      child.on('error', (err) => {
        this.log(`进程启动失败: ${err.message}`);
        reject(err);
      });

      // 崩溃监督：非主动停止时自动重启
      child.on('exit', (code, signal) => {
        this.child = null;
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

  /** 优雅停止：SIGTERM → 宽限期 → SIGKILL */
  async stop() {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    if (!child) return;
    return new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve();
      }, SIGTERM_GRACE_MS);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      try { child.kill('SIGTERM'); } catch { clearTimeout(killTimer); resolve(); }
    });
  }

  get baseUrl() {
    return `http://127.0.0.1:${this.port}`;
  }
}

module.exports = { Ds2apiService };
