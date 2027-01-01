/*
 * SPDX-License-Identifier: MITNC-1.0
 * Copyright (c) 2026 dailylights — original dsh-ds2api contribution (MIT + NO CLAUDE).
 */

/**
 * 插件可调设置（面板「设置」页签读写）。
 *
 * 存储策略：cordis 配置（cordis.yml / context.config）作为初始值，
 * 面板保存过的值写入 data/settings.json（0600），优先级高于 cordis 配置。
 * 只暴露安全、无需重启即可生效的字段——端口/密钥等由各自的机制管理。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = Object.freeze({ defaultMaxTokens: 8192, requestTimeoutMs: 300000 });

function coerce(patch, fallback) {
  const source = patch !== null && typeof patch === 'object' ? patch : {};
  const out = { ...fallback };
  const maxTokens = Number(source.defaultMaxTokens);
  if (Number.isFinite(maxTokens) && maxTokens > 0) out.defaultMaxTokens = Math.trunc(maxTokens);
  const timeout = Number(source.requestTimeoutMs);
  if (Number.isFinite(timeout) && timeout >= 1000) out.requestTimeoutMs = Math.trunc(timeout);
  return out;
}

class PluginSettings {
  /**
   * @param {string} dataDir 插件数据目录
   * @param {{ defaultMaxTokens?: number, requestTimeoutMs?: number }} [initial] cordis 配置里的初始值
   */
  constructor(dataDir, initial = {}) {
    this.dir = dataDir;
    this.file = path.join(dataDir, 'settings.json');
    this.value = coerce(initial, DEFAULTS);
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (saved !== null && typeof saved === 'object') this.value = coerce(saved, this.value);
    } catch {
      // 首次运行/文件损坏：沿用初始值（不覆盖损坏的文件，用户保存时会重写）
    }
  }

  get() {
    return { ...this.value };
  }

  /** 合并保存（只接受白名单字段），返回最新完整值。 */
  save(patch) {
    const next = coerce(patch, this.value);
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.value = next;
    return this.get();
  }
}

module.exports = { PluginSettings, DEFAULTS };
