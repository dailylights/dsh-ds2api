/**
 * 按平台定位 ds2api 可执行文件；缺失时给出可操作的错误提示
 */
const fs = require('node:fs');
const path = require('node:path');

function platformKey() {
  const os = process.platform; // darwin | linux | win32
  const arch = process.arch === 'x64' ? 'amd64' : process.arch; // amd64 | arm64
  const ext = os === 'win32' ? '.exe' : '';
  return { os, arch, binaryName: `ds2api-${os}-${arch}${ext}` };
}

/**
 * 解析最终使用的可执行文件路径。
 * 优先级：显式配置 binaryPath > 插件 bin/ 内预编译二进制 > 插件 bin/ 下的通用名
 * @param {string} pluginDir 插件根目录
 * @param {object} [config]  插件配置（来自 DSH 设置）
 */
function resolveBinaryPath(pluginDir, config = {}) {
  const explicit = (config.binaryPath || process.env.DS2API_BINARY_PATH || '').trim();
  if (explicit && fs.existsSync(explicit)) {
    return explicit;
  }
  const { binaryName } = platformKey();
  const candidates = [
    path.join(pluginDir, 'bin', binaryName),
    path.join(pluginDir, 'bin', 'ds2api' + (process.platform === 'win32' ? '.exe' : '')),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      try { fs.chmodSync(candidate, 0o755); } catch {}
      return candidate;
    }
  }
  throw new Error(
    `未找到 ds2api 可执行文件（尝试: ${candidates.join(', ')}）。` +
    `请运行 scripts/build-binaries.sh 交叉编译，或用 config.binaryPath / DS2API_BINARY_PATH 指定已有二进制。`
  );
}

module.exports = { resolveBinaryPath, platformKey };
