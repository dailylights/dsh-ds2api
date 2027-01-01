/*
 * SPDX-License-Identifier: MITNC-1.0
 * Copyright (c) 2026 dailylights — original dsh-ds2api contribution (MIT + NO CLAUDE).
 */

/**
 * OpenAI Chat SSE → DSH llm StreamChunk 协议适配层。
 *
 * ds2api-next 暴露标准 OpenAI Chat Completions 线协议（/v1/chat/completions），
 * 这里负责把其 SSE 增量翻译为宿主 llm 内核消费的 StreamChunk 事件序列：
 *   block-start / text-delta / reasoning-delta / tool-call-delta / block-end /
 *   usage / finish。
 */
'use strict';

/** 宿主可路由的标准失败码（与 DSH llm 内核约定一致）。 */
const CODE = Object.freeze({
  transport: 'TRANSPORT',
  timeout: 'TIMEOUT',
  server: 'SERVER',
  rateLimit: 'RATE_LIMIT',
  credential: 'INVALID_CREDENTIAL',
  empty: 'EMPTY_RESPONSE',
  aborted: 'ABORTED',
  contextWindow: 'CONTEXT_WINDOW_EXCEEDED',
  unsupported: 'UNSUPPORTED',
  unavailable: 'SERVICE_UNAVAILABLE',
});

/** 带稳定错误码的失败（只携带可序列化字段，供宿主写入会话事件）。 */
class ApiError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    Object.assign(this, details);
  }
}

/**
 * 把按 key 独立的增量流（text / reasoning / tool_calls）整理成宿主需要的
 * block 序列：首次出现分配 index，结束时统一 close。
 */
class BlockWriter {
  constructor(emit) {
    this.emit = emit;
    this.blocks = new Map();
    this.next = 0;
    this.answered = false;
  }

  slot(key, kind) {
    let block = this.blocks.get(key);
    if (block === undefined) {
      block = { index: this.next, kind, text: '', name: '', id: '', args: '' };
      this.next += 1;
      this.blocks.set(key, block);
      this.emit({ type: 'block-start', index: block.index, blockType: kind });
    }
    return block;
  }

  text(chunk) {
    const block = this.slot('text', 'text');
    block.text += chunk;
    if (chunk.trim() !== '') this.answered = true;
    this.emit({ type: 'text-delta', index: block.index, text: chunk });
  }

  reasoning(chunk) {
    const block = this.slot('reasoning', 'reasoning');
    block.text += chunk;
    this.emit({ type: 'reasoning-delta', index: block.index, text: chunk });
  }

  toolStart(key, id, name) {
    const block = this.slot(`tool:${key}`, 'tool-call');
    this.answered = true;
    if (id !== '' && block.id === '') block.id = id;
    if (name !== '' && block.name === '') block.name = name;
    this.emit({
      type: 'tool-call-delta',
      index: block.index,
      id: block.id,
      ...(block.name === '' ? {} : { name: block.name }),
      argumentsDelta: '',
    });
  }

  toolArgs(key, delta) {
    const block = this.slot(`tool:${key}`, 'tool-call');
    this.answered = true;
    block.args += delta;
    this.emit({ type: 'tool-call-delta', index: block.index, id: block.id, argumentsDelta: delta });
  }

  closeAll() {
    for (const block of this.blocks.values()) {
      if (block.kind === 'tool-call') {
        this.emit({
          type: 'block-end',
          index: block.index,
          block: { type: 'tool-call', id: block.id, name: block.name, arguments: block.args },
        });
      } else if (block.kind === 'reasoning') {
        this.emit({ type: 'block-end', index: block.index, block: { type: 'reasoning', text: block.text } });
      } else {
        this.emit({ type: 'block-end', index: block.index, block: { type: 'text', text: block.text } });
      }
    }
    this.blocks.clear();
  }
}

/** OpenAI finish_reason → 宿主 finish reason。tool_calls 优先于内容形态。 */
function finishReason(token) {
  if (token === 'tool_calls' || token === 'tool_use' || token === 'function_call') return { kind: 'tool-calls' };
  if (token === 'length' || token === 'max_tokens' || token === 'max_output_tokens' || token === 'incomplete') {
    return { kind: 'max-tokens' };
  }
  return { kind: 'stop' };
}

/** OpenAI usage → 宿主 usage（inputTokens 排除缓存读取，避免重复计费）。 */
function mapUsage(usage) {
  if (usage === null || typeof usage !== 'object') return undefined;
  const prompt = Number(usage.prompt_tokens) || 0;
  const completion = Number(usage.completion_tokens) || 0;
  const cached = Number(usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens) || 0;
  const reasoning = Number(usage.completion_tokens_details?.reasoning_tokens) || 0;
  const out = {
    inputTokens: Math.max(0, prompt - cached),
    outputTokens: completion,
    totalTokens: prompt + completion,
  };
  if (cached > 0) out.cacheReadTokens = cached;
  if (reasoning > 0) out.reasoningTokens = reasoning;
  return out;
}

const CONTEXT_HINTS = /context length|context window|maximum context|too many tokens|reduce the length/i;

/** HTTP 失败分类为标准码。 */
function classifyStatus(status, bodyText) {
  if (status === 401 || status === 403) return CODE.credential;
  if (status === 429) return CODE.rateLimit;
  if (status === 503) return CODE.unavailable;
  if (status >= 500) return CODE.server;
  if (CONTEXT_HINTS.test(bodyText)) return CODE.contextWindow;
  return CODE.transport;
}

function messageOf(bodyText) {
  try {
    const parsed = JSON.parse(bodyText);
    const message = parsed?.error?.message ?? parsed?.message;
    if (typeof message === 'string' && message !== '') return message;
  } catch {
    // 非 JSON 时退回原始文本
  }
  return String(bodyText || '').slice(0, 500);
}

/** 把一次已接受的 SSE 响应读成宿主 StreamChunk 序列。 */
async function* readChatStream(response, signal) {
  const out = [];
  const writer = new BlockWriter((chunk) => out.push(chunk));
  const drain = function* () {
    while (out.length > 0) yield out.shift();
  };

  const body = response.body;
  if (body === null || body === undefined) {
    throw new ApiError('ds2api returned no response body', CODE.transport);
  }

  let usage;
  let terminal = null;
  let buffer = '';
  const reader = body.getReader();
  const decoder = new TextDecoder();

  const handle = (payload) => {
    let event;
    try {
      event = JSON.parse(payload);
    } catch {
      throw new ApiError(`malformed stream event: ${payload.slice(0, 200)}`, CODE.transport);
    }

    const eventUsage = mapUsage(event.usage);
    if (eventUsage !== undefined) usage = eventUsage;

    const choice = Array.isArray(event.choices) ? event.choices[0] : undefined;
    if (choice === undefined) return;

    const delta = choice.delta ?? {};
    const thinking = delta.reasoning_content ?? delta.reasoning;
    if (typeof thinking === 'string' && thinking !== '') writer.reasoning(thinking);
    if (typeof delta.content === 'string' && delta.content !== '') writer.text(delta.content);

    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const key = String(call?.index ?? 0);
        const id = typeof call?.id === 'string' ? call.id : '';
        const name = typeof call?.function?.name === 'string' ? call.function.name : '';
        if (id !== '' || name !== '') writer.toolStart(key, id, name);
        const args = call?.function?.arguments;
        if (typeof args === 'string' && args !== '') writer.toolArgs(key, args);
        else if (args !== null && typeof args === 'object') writer.toolArgs(key, JSON.stringify(args));
      }
    }

    if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
      terminal = choice.finish_reason;
    }
  };

  const handleLine = (raw) => {
    const line = raw.replace(/\r$/, '');
    if (!line.startsWith('data:')) return false;
    const payload = line.slice(5).trim();
    if (payload === '') return false;
    if (payload === '[DONE]') return true;
    handle(payload);
    return false;
  };

  let done = false;
  try {
    while (!done) {
      if (signal?.aborted === true) throw new ApiError('request aborted', CODE.aborted);
      const step = await reader.read();
      let ended = false;
      if (step.done) {
        buffer += decoder.decode();
        ended = true;
      } else {
        buffer += decoder.decode(step.value, { stream: true });
      }
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
        if (handleLine(line)) {
          done = true;
          break;
        }
        yield* drain();
      }
      if (ended) {
        if (buffer.trim() !== '') {
          handleLine(buffer);
          yield* drain();
        }
        done = true;
      }
    }
  } finally {
    reader.cancel?.().catch?.(() => {});
  }

  const answered = writer.answered;
  writer.closeAll();
  yield* drain();

  if (signal?.aborted === true) throw new ApiError('request aborted', CODE.aborted);
  if (terminal === null) throw new ApiError('the stream ended before a finish reason arrived', CODE.transport);

  const reason = finishReason(terminal);
  // 空完成（无内容、无工具调用）按可重试失败处理，避免宿主记录空回答后卡死。
  if (reason.kind === 'stop' && answered === false) {
    if (usage !== undefined) yield { type: 'usage', usage };
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { message: 'ds2api returned an empty completion', code: CODE.empty },
      },
    };
    return;
  }

  if (usage !== undefined) yield { type: 'usage', usage };
  yield { type: 'finish', reason };
}

/** 非 2xx 响应 → 分类 ApiError。 */
async function failFromResponse(response) {
  const text = await response.text().catch(() => '');
  throw new ApiError(
    messageOf(text) || `ds2api answered HTTP ${response.status}`,
    classifyStatus(response.status, text),
    { status: response.status }
  );
}

module.exports = {
  CODE,
  ApiError,
  BlockWriter,
  finishReason,
  mapUsage,
  classifyStatus,
  readChatStream,
  failFromResponse,
};
