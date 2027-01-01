/*
 * SPDX-License-Identifier: MITNC-1.0
 * Copyright (c) 2026 dailylights — original dsh-ds2api contribution (MIT + NO CLAUDE).
 */

/**
 * 宿主凭据体系集成（P1 余项）：让插件 API Key 进入 DSH 的 credentials 服务，
 * 实现「装完即用」——不要求用户手工复制粘贴任何 key。
 *
 * 解析优先级：
 *   1. 宿主凭据服务中的 DS2API_API_KEY（用户在设置/面板里保存或导出的 key）
 *   2. 进程环境变量 DS2API_API_KEY（桌面应用/环境变量注入）
 *   3. 插件自举 key（plugin-key.json，首次启动自动生成）
 *
 * 自动注入：当 1/2 都没有时，把自举 key 写入宿主的 credentials 服务（只做一次），
 * 这样凭据面板能看到它，其他工具/重启也能按标准凭据名解析到同一个 key。
 *
 * 任何一步拿到「当前生效 key」后都会调用 applyEffectiveKey 让 ds2api 的 config.json
 * 只接受这一个 key（被替换的旧 key 立即失效，重启后生效）。
 */
'use strict';

const { applyEffectiveKey } = require('./key');

/** DSH 凭据体系中的标准凭据名（与设置页/环境变量同名）。 */
const CREDENTIAL_NAME = 'DS2API_API_KEY';

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 可选地获取宿主 credentials 服务（组合里没有它时不能抛错）。 */
function credentialSeam(ctx) {
  try {
    const seam = ctx && typeof ctx.get === 'function' ? ctx.get('credentials') : undefined;
    if (seam && typeof seam === 'object') return seam;
  } catch {
    // 未注入该服务时 ctx.get 可能抛错；视为没有凭据服务
  }
  return undefined;
}

function valueOf(hit) {
  if (typeof hit === 'string') return cleanString(hit);
  if (hit && typeof hit === 'object' && typeof hit.value === 'string') return cleanString(hit.value);
  return '';
}

async function readStoredKey(seam) {
  if (!seam || typeof seam.resolve !== 'function') return '';
  try {
    return valueOf(await seam.resolve(CREDENTIAL_NAME));
  } catch {
    return '';
  }
}

/**
 * 解析当前生效的 API key 并同步 config.json。
 *
 * @param {object} opts
 * @param {object} opts.ctx          cordis 上下文（可为 undefined，兼容模式）
 * @param {string} opts.dataDir      插件数据目录（config.json 所在）
 * @param {string} opts.bootstrapKey 自举 key（明文）
 * @param {object} [opts.env]        环境变量表（默认 process.env，测试可注入）
 * @param {boolean} [opts.autoInject=true] 没有用户 key 时是否把自举 key 写入宿主凭据体系
 * @param {(msg: string) => void} [opts.warn]
 * @returns {Promise<{key: string, source: 'credentials'|'env'|'plugin-key', injected: boolean, credentialName: string}>}
 */
async function resolveCredentialKey(opts) {
  const { ctx, dataDir, bootstrapKey } = opts;
  const env = opts.env || process.env;
  const autoInject = opts.autoInject !== false;
  const warn = typeof opts.warn === 'function' ? opts.warn : () => {};
  if (typeof bootstrapKey !== 'string' || bootstrapKey.trim() === '') {
    throw new Error('resolveCredentialKey requires a bootstrapKey');
  }

  const seam = credentialSeam(ctx);
  const stored = await readStoredKey(seam);
  const envKey = cleanString(env[CREDENTIAL_NAME]);

  let key = '';
  let source = 'plugin-key';
  let injected = false;

  if (stored !== '') {
    key = stored;
    source = stored === bootstrapKey ? 'plugin-key' : 'credentials';
  } else if (envKey !== '') {
    key = envKey;
    source = envKey === bootstrapKey ? 'plugin-key' : 'env';
  } else {
    key = bootstrapKey;
    source = 'plugin-key';
    // 自动注入：把自举 key 写入宿主凭据体系（只发生在没有用户 key 时）
    if (autoInject && seam && typeof seam.set === 'function') {
      try {
        await seam.set(CREDENTIAL_NAME, bootstrapKey);
        injected = true;
      } catch (err) {
        warn(`写入宿主凭据服务失败（不影响使用自举 key）: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  applyEffectiveKey(dataDir, { bootstrapKey, effectiveKey: key });
  return { key, source, injected, credentialName: CREDENTIAL_NAME };
}

module.exports = { CREDENTIAL_NAME, resolveCredentialKey, credentialSeam };
