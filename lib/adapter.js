/*
 * SPDX-License-Identifier: MITNC-1.0
 * Copyright (c) 2026 dailylights — original dsh-ds2api contribution (MIT + NO CLAUDE).
 */

/**
 * ds2api-next 的 DSH 模型供应商适配器。
 *
 * ds2api-next 暴露 OpenAI Chat 兼容线协议（/v1/models + /v1/chat/completions），
 * 本适配器把它注册成宿主 llm 内核的一等 provider：
 *   - listModels / resolveModel  → 从 /v1/models 读取实时“模型清单”
 *   - prepareCall / stream       → 把宿主对话投影为 Chat 请求，流式转为 StreamChunk
 *
 * 上下文窗口/推理档位属于模型元数据（DeepSeek v4 系列统一 128K、支持 thinking），
 * 模型清单里不含这些字段，这里按已知规格补齐。
 */
'use strict';

const { ApiError, CODE, readChatStream, failFromResponse } = require('./stream');
const { repairToolPairing, toChatMessages, toToolDefs } = require('./chat');

/** 宿主模型选择器里显示的供应商路由名。 */
const ROUTE = 'ds2api';

/** 默认上下文窗口（DeepSeek v4 系列 128K）。 */
const DEFAULT_CONTEXT_WINDOW = 131_072;

/** 单次请求最长空闲时间（DeepSeek 推理首 token 可能较慢）。 */
const IDLE_TIMEOUT_MS = 300_000;

/** 目录缓存时长：避免一次对话内反复拉 /v1/models。 */
const CATALOG_TTL_MS = 10_000;
const CATALOG_TIMEOUT_MS = 8_000;

/** 推理档位提示（宿主 UI 用来展示选择器；DeepSeek 侧自动思考，档位仅作意图提示）。 */
const REASONING_EFFORTS = Object.freeze([
  Object.freeze({ id: 'low', name: 'Low' }),
  Object.freeze({ id: 'medium', name: 'Medium' }),
  Object.freeze({ id: 'high', name: 'High' }),
]);

/** 不参与选择器的模型：-nothinking 变体属于调试用旁路。 */
function isOfferedModel(id) {
  return typeof id === 'string' && id !== '' && !id.endsWith('-nothinking');
}

function isVisionModel(id) {
  return /vision/i.test(String(id));
}

class Ds2apiAdapter {
  /**
   * @param {object} deps
   * @param {() => { baseURL: string, apiKey: string, defaultMaxTokens?: number, requestTimeoutMs?: number }} deps.settings
   * @param {{ debug?: Function, warn?: Function, info?: Function }} [deps.logger]
   */
  constructor(deps) {
    this.deps = deps;
    this.logger = deps.logger || {};
    this.catalogCache = { at: 0, stamp: '', rows: [] };
  }

  providerInfo(provider) {
    return { id: provider, name: 'DS2API Next' };
  }

  providerRetryPolicy() {
    return Object.freeze({
      mode: 'normal',
      maxRetries: 2,
      retryableCodes: Object.freeze([CODE.empty, CODE.server, CODE.timeout, CODE.transport, CODE.rateLimit]),
      initialDelayMs: 900,
      maxDelayMs: 8000,
      jitterRatio: 0.2,
    });
  }

  imageRequestPricing(_provider, _model) {
    return { inputTokens: 0, outputTokens: 0 };
  }

  async listModels(provider) {
    const rows = await this.fetchCatalog();
    return rows.filter((row) => isOfferedModel(row.id)).map((row) => this.metadataOf(provider, row));
  }

  metadataOf(provider, row) {
    const maxTokens = this.deps.settings().defaultMaxTokens ?? 8192;
    const contextWindow = row.contextWindow > 0 ? row.contextWindow : DEFAULT_CONTEXT_WINDOW;
    return {
      provider,
      id: row.id,
      name: row.name,
      description: row.description || '',
      inputModalities: isVisionModel(row.id) ? ['text', 'image'] : ['text'],
      context: { contextWindow },
      defaultMaxTokens: Math.min(maxTokens, contextWindow),
      reasoning: {
        efforts: REASONING_EFFORTS,
        defaultEffort: 'medium',
      },
    };
  }

  async rowOf(model) {
    const rows = await this.fetchCatalog();
    const row = rows.find((entry) => entry.id === model);
    if (row === undefined) {
      throw new ApiError(`ds2api does not offer a model named "${model}" right now`, 'UNKNOWN_MODEL');
    }
    return row;
  }

  async resolveModel(provider, model) {
    const row = await this.rowOf(model);
    return this.metadataOf(provider, row);
  }

  async prepareCall(provider, model) {
    const row = await this.rowOf(model);
    const snapshot = this.metadataOf(provider, row);
    return {
      model: snapshot,
      stream: (options) => this.stream(options, snapshot),
    };
  }

  /** 单次 HTTP 尝试（重试由宿主按 providerRetryPolicy 驱动）。 */
  async *stream(options, entry) {
    const { baseURL, apiKey, requestTimeoutMs } = this.deps.settings();
    if (typeof apiKey !== 'string' || apiKey === '') {
      throw new ApiError('no ds2api API key is configured for the plugin', CODE.credential);
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(1000, requestTimeoutMs ?? IDLE_TIMEOUT_MS));
    const forward = () => controller.abort();
    options.signal?.addEventListener('abort', forward, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', forward);
    };

    try {
      const warnings = [];
      const repaired = repairToolPairing(options.messages ?? []);
      const chat = toChatMessages(repaired, this.deps.resolveImage, warnings);
      if (warnings.length > 0) this.logger.debug?.(`ds2api: ${warnings.join(', ')}`);

      const payload = {
        model: entry.id,
        messages:
          typeof options.system === 'string' && options.system !== ''
            ? [{ role: 'system', content: options.system }, ...chat]
            : chat,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: Math.min(Number(options.maxTokens) || entry.defaultMaxTokens, entry.defaultMaxTokens),
      };
      if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
        payload.temperature = options.temperature;
      }
      if (Array.isArray(options.stop) && options.stop.length > 0) payload.stop = options.stop;
      if (options.stop !== undefined && !Array.isArray(options.stop)) {
        throw new ApiError('ds2api only supports an array of stop sequences', CODE.unsupported);
      }
      const tools = toToolDefs(options.tools);
      if (tools.length > 0) payload.tools = tools;

      let response;
      try {
        response = await fetch(`${trimSlash(baseURL)}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'text/event-stream',
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
      } catch (error) {
        if (timedOut) throw new ApiError('ds2api did not answer in time', CODE.timeout);
        if (controller.signal.aborted) throw new ApiError('request aborted', CODE.aborted);
        throw new ApiError(`cannot reach ds2api at ${baseURL}: ${message(error)}`, CODE.transport);
      }

      if (!response.ok) {
        try {
          await failFromResponse(response);
        } catch (error) {
          if (timedOut) throw new ApiError('ds2api did not answer in time', CODE.timeout);
          throw error;
        }
      }

      try {
        yield* readChatStream(response, controller.signal);
      } catch (error) {
        if (timedOut) throw new ApiError('ds2api stopped responding', CODE.timeout);
        throw error;
      }
    } finally {
      cleanup();
    }
  }

  /** 读取并缓存 /v1/models（10 秒 TTL，短到后台增加模型无需重启即可见）。 */
  async fetchCatalog() {
    const { baseURL, apiKey } = this.deps.settings();
    if (typeof apiKey !== 'string' || apiKey === '') {
      throw new ApiError('no ds2api API key is configured for the plugin', CODE.credential);
    }
    const stamp = `${baseURL}\u0000${apiKey}`;
    if (this.catalogCache.stamp === stamp && Date.now() - this.catalogCache.at < CATALOG_TTL_MS) {
      return this.catalogCache.rows;
    }
    const rows = await this.readCatalog(baseURL, apiKey);
    this.catalogCache = { at: Date.now(), stamp, rows };
    return rows;
  }

  invalidateCatalog() {
    this.catalogCache = { at: 0, stamp: '', rows: [] };
  }

  async readCatalog(baseURL, apiKey) {
    let response;
    try {
      response = await fetch(`${trimSlash(baseURL)}/models`, {
        headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
      });
    } catch (error) {
      throw new ApiError(`cannot reach ds2api at ${baseURL}: ${message(error)}`, CODE.transport);
    }
    if (!response.ok) await failFromResponse(response);
    const body = await response.json();
    const rows = Array.isArray(body?.data) ? body.data : [];
    return rows
      .filter((row) => typeof row?.id === 'string' && row.id !== '')
      .map((row) => ({
        id: row.id,
        name: typeof row.name === 'string' && row.name !== '' ? row.name : row.id,
        description: typeof row.description === 'string' ? row.description : '',
        contextWindow: Number(row.context_window ?? row.context_length) || 0,
      }));
  }
}

function trimSlash(value) {
  return String(value).replace(/\/+$/, '');
}

function message(error) {
  return error instanceof Error ? error.message : String(error);
}

module.exports = { Ds2apiAdapter, ROUTE, DEFAULT_CONTEXT_WINDOW, isOfferedModel };
