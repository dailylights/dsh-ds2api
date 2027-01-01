/*
 * SPDX-License-Identifier: MITNC-1.0
 * Copyright (c) 2026 dailylights — original dsh-ds2api contribution (MIT + NO CLAUDE).
 */

/**
 * 插件自举 API Key：保证 ds2api 启动后 /v1 端点有一个确定可用的调用凭据，
 * 模型供应商通道零配置即可工作。
 *
 * 做法：
 *  - 明文 key 保存在插件数据目录的 plugin-key.json（0600，仅本机）；
 *  - config.json 里只写入 sha256 哈希条目（与 ds2api 自身的哈希存储约定一致），
 *    名称标记为 dsh-ds2api-plugin，重启/升级后可识别并复用同一个 key；
 *  - 绝不覆盖 config.json 的其它字段（账号、模型别名、设置等原样保留）。
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PLUGIN_KEY_NAME = 'dsh-ds2api-plugin';
const KEY_FILE = 'plugin-key.json';
const HASH_PREFIX = 'sha256:';

function hashKey(plain) {
  return HASH_PREFIX + crypto.createHash('sha256').update(String(plain).trim()).digest('hex');
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeFileAtomic(file, content, mode) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, typeof mode === 'number' ? { mode } : undefined);
  fs.renameSync(tmp, file);
}

/**
 * 确保插件专用 API key 存在并写入 config.json。
 * @param {string} dataDir 插件数据目录（config.json 所在目录）
 * @returns {string} 明文 API key（供适配器作为 Bearer 凭据使用）
 */
function ensurePluginKey(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const keyFile = path.join(dataDir, KEY_FILE);

  // 1) 读取或生成明文 key（记录旧哈希，便于清理遗留条目）
  let plain = '';
  let staleHash = '';
  const saved = readJson(keyFile);
  if (saved && typeof saved.key === 'string' && saved.key.trim() !== '') {
    plain = saved.key.trim();
    if (typeof saved.hash === 'string' && saved.hash.startsWith(HASH_PREFIX)) staleHash = saved.hash;
  } else {
    plain = 'sk-ds2-' + crypto.randomBytes(24).toString('hex');
  }
  const hash = hashKey(plain);
  if (staleHash === hash) staleHash = '';
  writeFileAtomic(
    keyFile,
    JSON.stringify({ key: plain, hash, createdAt: (saved && saved.createdAt) || new Date().toISOString() }, null, 2) + '\n',
    0o600
  );

  // 2) 同步到 config.json（缺失则创建最小配置；损坏则不覆盖，交由管理台处理）
  const configPath = path.join(dataDir, 'config.json');
  let hadConfig = fs.existsSync(configPath);
  let cfg;
  if (hadConfig) {
    cfg = readJson(configPath);
    if (cfg === null || typeof cfg !== 'object' || Array.isArray(cfg)) {
      throw new Error(`config.json exists but is not valid JSON: ${configPath}`);
    }
  } else {
    cfg = {};
  }

  // 3) 维护 api_keys：保留所有非插件条目，插件条目固定为当前 hash
  const apiKeys = Array.isArray(cfg.api_keys) ? cfg.api_keys.slice() : [];
  const isPluginEntry = (item) => item && typeof item === 'object' && item.name === PLUGIN_KEY_NAME;
  const cleaned = apiKeys.filter((item) => !isPluginEntry(item));
  if (!cleaned.some((item) => item && item.key === hash)) {
    cleaned.push({ key: hash, name: PLUGIN_KEY_NAME, remark: 'auto-minted by dsh-ds2api plugin' });
  }
  cfg.api_keys = cleaned;

  // 4) 同步旧版 keys 数组：仅清理记录过的插件旧哈希，保留用户自己的条目
  const legacy = Array.isArray(cfg.keys) ? cfg.keys.filter((k) => typeof k === 'string' && k.trim() !== '') : [];
  const filteredLegacy = legacy.filter((k) => k.trim() !== hash && (staleHash === '' || k.trim() !== staleHash));
  filteredLegacy.push(hash);
  cfg.keys = filteredLegacy;

  const next = JSON.stringify(cfg, null, 2) + '\n';
  const prev = hadConfig ? fs.readFileSync(configPath, 'utf8') : null;
  if (prev !== next) {
    writeFileAtomic(configPath, next);
  }
  return plain;
}

module.exports = { ensurePluginKey, PLUGIN_KEY_NAME };
