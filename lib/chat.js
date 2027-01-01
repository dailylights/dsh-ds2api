/*
 * SPDX-License-Identifier: MITNC-1.0
 * Copyright (c) 2026 dailylights — original dsh-ds2api contribution (MIT + NO CLAUDE).
 */

/**
 * 宿主消息词汇 → OpenAI Chat Completions 线格式。
 *
 * 宿主把工具调用放在 assistant 消息的 content blocks 里、工具结果作为独立
 * tool 消息，而 Chat 线格式要求 tool_calls 挂在 assistant 消息上、每个结果
 * 一条 role=tool 消息。还存在两种会话代际的形态（V4 的 role:tool 消息与旧版
 * user 消息包裹 tool-result blocks），两者都要兼容。
 */
'use strict';

/** 归一化 content 为 block 数组。 */
function blocksOf(content) {
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [];
  return content
    .map((part) => {
      if (typeof part === 'string') return { type: 'text', text: part };
      if (part?.type === 'text' || part?.type === 'input_text' || part?.type === 'output_text') {
        return { type: 'text', text: String(part.text ?? '') };
      }
      return part;
    })
    .filter((block) => block !== null && typeof block === 'object');
}

function textOf(blocks) {
  const parts = [];
  for (const block of blocks ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function callIdOf(message) {
  const id = String(message?.toolCallId ?? message?.source?.callId ?? '');
  return id === '' ? null : id;
}

function imageUrl(block, resolveImage) {
  if (block?.offloaded === true) return undefined;
  return resolveImage?.(block.attachment) ?? (typeof block.attachment?.url === 'string' ? block.attachment.url : undefined);
}

/** 从一条消息提取所有工具结果（兼容 V4 与旧版两种形态）。 */
function toolResultsOf(message) {
  if (message?.role === 'tool') {
    const blocks = blocksOf(message.content);
    const nested = blocks.find((block) => block?.type === 'tool-result');
    const id = callIdOf(message) ?? callIdOf(nested);
    if (id === null) return [];
    return [{ callId: id, content: nested === undefined ? blocks : blocksOf(nested.content) }];
  }
  const out = [];
  for (const block of blocksOf(message?.content)) {
    if (block?.type !== 'tool-result') continue;
    const id = String(block.toolCallId ?? message?.source?.callId ?? '');
    if (id === '') continue;
    out.push({ callId: id, content: blocksOf(block.content) });
  }
  return out;
}

/**
 * 修复被中断回合留下的不配对工具调用/结果。
 * Chat 对“有结果没有调用”或“有调用没有结果”的历史直接 400 拒绝，且会连坐
 * 之后同一会话的全部轮次，所以在投影前必须清理。
 */
function repairToolPairing(messages) {
  const list = messages ?? [];
  const answered = new Set();
  for (const message of list) {
    for (const result of toolResultsOf(message)) answered.add(result.callId);
  }

  const kept = new Set();
  const out = [];
  for (const message of list) {
    const results = toolResultsOf(message);
    if (results.length > 0) {
      if (message.role === 'tool') {
        if (kept.has(results[0].callId)) out.push(message);
        continue;
      }
      const blocks = blocksOf(message.content);
      const rest = blocks.filter(
        (block) =>
          block?.type !== 'tool-result' ||
          kept.has(String(block.toolCallId ?? message.source?.callId ?? ''))
      );
      if (rest.length === blocks.length) out.push(message);
      else if (rest.length > 0) out.push({ ...message, content: rest });
      continue;
    }
    if (message?.role === 'tool') continue;
    if (message?.role !== 'assistant') {
      out.push(message);
      continue;
    }
    const blocks = blocksOf(message.content);
    const toolBlocks = blocks.filter((block) => block?.type === 'tool-call');
    const calls = toolBlocks.filter(
      (block) => answered.has(String(block.id ?? '')) && String(block.name ?? '') !== ''
    );
    for (const call of calls) kept.add(String(call.id));
    if (calls.length === toolBlocks.length) {
      if (calls.length > 0 || blocks.some((block) => block?.type === 'text' && block.text)) out.push(message);
      continue;
    }
    const surviving = blocks.filter((block) => block?.type !== 'tool-call' || calls.includes(block));
    if (surviving.length > 0) out.push({ ...message, content: surviving });
  }
  return out;
}

/** 宿主消息列表 → OpenAI Chat messages。 */
function toChatMessages(messages, resolveImage, warnings = []) {
  const out = [];
  const followUp = [];
  const flushFollowUp = () => {
    if (followUp.length > 0) out.push({ role: 'user', content: followUp.splice(0) });
  };

  for (const message of messages ?? []) {
    const results = toolResultsOf(message);
    if (results.length === 0) flushFollowUp();
    let blocks = blocksOf(message.content);

    if (results.length > 0) {
      for (const result of results) {
        const images = [];
        for (const block of result.content) {
          if (block?.type !== 'image') continue;
          const url = imageUrl(block, resolveImage);
          if (url !== undefined) images.push({ type: 'image_url', image_url: { url } });
          else warnings.push('image-dropped');
        }
        const text = textOf(result.content);
        out.push({
          role: 'tool',
          tool_call_id: result.callId,
          content: text || (images.length > 0 ? '(see attached image)' : '(no output)'),
        });
        if (images.length > 0) {
          followUp.push(
            { type: 'text', text: `The result of tool call ${result.callId} is ${images.length} image(s), attached below.` },
            ...images
          );
        }
      }
      blocks = blocks.filter((block) => block?.type !== 'tool-result');
    }

    switch (message.role) {
      case 'system':
      case 'developer': {
        const text = textOf(blocks);
        if (text) out.push({ role: 'system', content: text });
        break;
      }
      case 'user': {
        const parts = [];
        for (const block of blocks) {
          if (block?.type === 'text' && block.text) parts.push({ type: 'text', text: block.text });
          else if (block?.type === 'image') {
            const url = imageUrl(block, resolveImage);
            if (url !== undefined) parts.push({ type: 'image_url', image_url: { url } });
            else warnings.push('image-dropped');
          }
        }
        if (parts.length === 0) {
          const fallback = textOf(blocks);
          if (fallback) out.push({ role: 'user', content: fallback });
          break;
        }
        if (results.length > 0) followUp.push(...parts);
        else out.push({ role: 'user', content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts });
        break;
      }
      case 'assistant': {
        const text = textOf(blocks);
        const calls = [];
        for (const block of blocks) {
          if (block?.type !== 'tool-call') continue;
          calls.push({
            id: String(block.id ?? ''),
            type: 'function',
            function: {
              name: String(block.name ?? ''),
              arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
            },
          });
        }
        if (!text && calls.length === 0) break;
        const entry = { role: 'assistant', content: text || null };
        if (calls.length > 0) entry.tool_calls = calls;
        out.push(entry);
        break;
      }
      default:
        break;
    }
  }

  flushFollowUp();
  return out;
}

/** 宿主工具定义 → Chat `tools`。无名定义直接丢弃，绝不发送空名。 */
function toToolDefs(tools) {
  const list = [];
  for (const tool of tools ?? []) {
    const source = tool && typeof tool.function === 'object' && tool.function !== null ? tool.function : tool;
    const name = String(source?.name ?? '').trim();
    if (!name) continue;
    const parameters = source?.parameters && typeof source.parameters === 'object'
      ? source.parameters
      : { type: 'object', properties: {} };
    list.push({
      type: 'function',
      function: {
        name,
        description: typeof source?.description === 'string' ? source.description : '',
        parameters,
      },
    });
  }
  return list;
}

module.exports = { repairToolPairing, toChatMessages, toToolDefs };
