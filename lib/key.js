/*
 * SPDX-License-Identifier: MITNC-1.0
 * Copyright (c) 2026 dailylights — original dsh-ds2api contribution (MIT + NO CLAUDE).
 */

/**
 * 插件 API Key 管理：
 *
 * 1. 自举 key（ensurePluginKey）：保证 ds2api 启动后 /v1 端点有一个确定可用的调用凭据，
 *    模型供应商通道零配置即可工作。明文保存在插件数据目录的 plugin-key.json（0600），
 *    config.json 里只写入 sha256 哈希条目（与 ds2api 自身的哈希存储约定一致）。
 *
 * 2. 生效 key（applyEffectiveKey）：由 lib/credential.js 依据“宿主凭据体系 → 环境变量 →
 *    自举 key”的优先级解析后调用，把 config.json 中的插件管理条目精确对齐到当前生效 key：
 *      - 生效 key == 自举 key → 条目名 dsh-ds2api-plugin
 *      - 生效 key 为外部（凭据/环境变量）→ 条目名 dsh-ds2api-credential（自举条目移除，
 *        旧 key 不被接受，直到用户清除自定义 key 回退到自举 key）
 *  - 两个函数都只碰插件自己管理的条目，用户手工添加的 API Key 原样保留。
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PLUGIN_KEY_NAME = 'dsh-ds2api-plugin';
const CREDENTIAL_KEY_NAME = 'dsh-ds2api-credential';
const KEY_FILE = 'plugin-key.json';
const HASH_PREFIX = 'sha256:';
const MANAGED_NAMES = new Set([PLUGIN_KEY_NAME, CREDENTIAL_KEY_NAME]);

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

/** 读取（必要时创建）config.json 并原地修改后写回；内容未变则不写盘。 */
function withConfig(dataDir, mutate) {
  const configPath = path.join(dataDir, 'config.json');
  const hadConfig = fs.existsSync(configPath);
  let cfg;
  if (hadConfig) {
    cfg = readJson(configPath);
    if (cfg === null || typeof cfg !== 'object' || Array.isArray(cfg)) {
      throw new Error(`config.json exists but is not valid JSON: ${configPath}`);
    }
  } else {
    cfg = {};
  }
  mutate(cfg);
  const next = JSON.stringify(cfg, null, 2) + '\n';
  const prev = hadConfig ? fs.readFileSync(configPath, 'utf8') : null;
  if (prev !== next) writeFileAtomic(configPath, next);
  return cfg;
}

/**
 * 确保插件自举 API key 存在并写入 config.json。
 * @param {string} dataDir 插件数据目录（config.json 所在目录）
 * @returns {string} 明文自举 API key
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

  // 2) 同步到 config.json：插件名下的条目固定为当前自举 hash
  withConfig(dataDir, (cfg) => {
    const apiKeys = Array.isArray(cfg.api_keys) ? cfg.api_keys.slice() : [];
    const cleaned = apiKeys.filter((item) => !(item && typeof item === 'object' && MANAGED_NAMES.has(item.name)));
    if (!cleaned.some((item) => item && item.key === hash)) {
      cleaned.push({ key: hash, name: PLUGIN_KEY_NAME, remark: 'auto-minted by dsh-ds2api plugin' });
    }
    cfg.api_keys = cleaned;

    // 3) 同步旧版 keys 数组：仅清理记录过的插件旧哈希，保留用户自己的条目
    const legacy = Array.isArray(cfg.keys) ? cfg.keys.filter((k) => typeof k === 'string' && k.trim() !== '') : [];
    const filteredLegacy = legacy.filter((k) => k.trim() !== hash && (staleHash === '' || k.trim() !== staleHash));
    filteredLegacy.push(hash);
    cfg.keys = filteredLegacy;
  });
  return plain;
}

/**
 * 把 config.json 中插件管理的 API key 条目精确对齐到「当前生效 key」。
 * 生效 key 与自举 key 相同 → 使用 dsh-ds2api-plugin 条目；否则使用 dsh-ds2api-credential 条目，
 * 且移除自举条目（确保被替换的旧 key 不再被服务接受）。
 *
 * @param {string} dataDir
 * @param {{ bootstrapKey: string, effectiveKey: string }} keys
 */
function applyEffectiveKey(dataDir, keys) {
  const bootstrapKey = String(keys && keys.bootstrapKey ? keys.bootstrapKey : '').trim();
  const effectiveKey = String(keys && keys.effectiveKey ? keys.effectiveKey : '').trim();
  if (bootstrapKey === '') throw new Error('applyEffectiveKey requires bootstrapKey');
  const activeKey = effectiveKey === '' ? bootstrapKey : effectiveKey;
  const bootstrapHash = hashKey(bootstrapKey);
  const activeHash = hashKey(activeKey);
  const external = activeHash !== bootstrapHash;
  const activeName = external ? CREDENTIAL_KEY_NAME : PLUGIN_KEY_NAME;
  const remark = external
    ? 'active credential managed by dsh-ds2api plugin (from host credentials/env)'
    : 'auto-minted by dsh-ds2api plugin';

  return withConfig(dataDir, (cfg) => {
    const apiKeys = Array.isArray(cfg.api_keys) ? cfg.api_keys.slice() : [];
    // 收集插件管理的旧 hash（用于清理 legacy keys 数组），并移除插件管理的条目
    const stale = new Set();
    for (const item of apiKeys) {
      if (item && typeof item === 'object' && MANAGED_NAMES.has(item.name) && typeof item.key === 'string' && item.key !== activeHash) {
        stale.add(item.key.trim());
      }
    }
    const cleaned = apiKeys.filter((item) => !(item && typeof item === 'object' && MANAGED_NAMES.has(item.name)));
    if (!cleaned.some((item) => item && item.key === activeHash)) {
      cleaned.push({ key: activeHash, name: activeName, remark });
    }
    cfg.api_keys = cleaned;

    const legacy = Array.isArray(cfg.keys) ? cfg.keys.filter((k) => typeof k === 'string' && k.trim() !== '') : [];
    const legacyNext = legacy.filter((k) => {
      const value = k.trim();
      return value !== activeHash && !stale.has(value);
    });
    legacyNext.push(activeHash);
    cfg.keys = legacyNext;
  });
}

module.exports = {
  ensurePluginKey,
  applyEffectiveKey,
  hashKey,
  PLUGIN_KEY_NAME,
  CREDENTIAL_KEY_NAME,
};
