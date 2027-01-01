/*
 * SPDX-License-Identifier: MITNC-1.0
 * Copyright (c) 2026 dailylights — original dsh-ds2api contribution (MIT + NO CLAUDE).
 */

/**
 * Ds2apiAdapter 协议层端到端测试（不依赖宿主，不需要真实 DeepSeek 账号）：
 *  - listModels / resolveModel 元数据形状
 *  - 流式文本 / reasoning / tool_calls / usage / finish 事件序列
 *  - 空完成 → EMPTY_RESPONSE；401 → INVALID_CREDENTIAL
 *  - 工具配对修复与消息投影
 */
'use strict';

const http = require('node:http');
const { Ds2apiAdapter, ROUTE } = require('../lib/adapter');
const { repairToolPairing, toChatMessages, toToolDefs } = require('../lib/chat');
const { CODE } = require('../lib/stream');

function assert(cond, msg) {
  if (!cond) throw new Error('断言失败: ' + msg);
  console.log('✅', msg);
}

function startMockServer() {
  const state = { lastBody: null, lastAuth: null, mode: 'normal' };
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'deepseek-v4-flash', object: 'model' },
          { id: 'deepseek-v4-pro', object: 'model' },
          { id: 'deepseek-v4-vision', object: 'model' },
          { id: 'deepseek-v4-flash-search', object: 'model' },
          { id: 'deepseek-v4-pro-nothinking', object: 'model' },
        ],
      }));
      return;
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        state.lastBody = JSON.parse(raw);
        state.lastAuth = req.headers.authorization;
        if (state.mode === 'unauthorized') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
        if (state.mode === 'empty') {
          send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 0 } });
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        // 文本 + reasoning + 工具调用 + usage 混合流
        send({ choices: [{ index: 0, delta: { reasoning_content: '先想一下…' } }] });
        send({ choices: [{ index: 0, delta: { content: '你好，' } }] });
        send({ choices: [{ index: 0, delta: { content: '世界' } }] });
        send({
          choices: [{
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: 'call_1', function: { name: 'get_weather', arguments: '{"city":' } },
                { index: 0, function: { arguments: '"上海"}' } },
              ],
            },
          }],
        });
        send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 120, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 20 }, completion_tokens_details: { reasoning_tokens: 10 } } });
        res.write('data: [DONE]\n\n');
        res.end();
      });
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port })));
}

function collect(iter) {
  return (async () => {
    const events = [];
    for await (const e of iter) events.push(e);
    return events;
  })();
}

(async () => {
  const { server, state, port } = await startMockServer();
  const baseURL = `http://127.0.0.1:${port}/v1`;
  const adapter = new Ds2apiAdapter({
    settings: () => ({ baseURL, apiKey: 'sk-test-123', defaultMaxTokens: 4096, requestTimeoutMs: 15000 }),
  });

  // ---- 元数据 ----
  const models = await adapter.listModels(ROUTE);
  assert(models.length === 4, `listModels 过滤 -nothinking 变体后 4 个模型: ${models.map((m) => m.id).join(', ')}`);
  const flash = await adapter.resolveModel(ROUTE, 'deepseek-v4-flash');
  assert(flash.provider === ROUTE && flash.id === 'deepseek-v4-flash', 'resolveModel 形状正确');
  assert(flash.context.contextWindow === 131072 && Array.isArray(flash.reasoning.efforts), 'contextWindow 131072 + reasoning efforts');
  const vision = await adapter.resolveModel(ROUTE, 'deepseek-v4-vision');
  assert(vision.inputModalities.includes('image'), 'vision 模型声明 image 模态');
  const pi = adapter.providerInfo(ROUTE);
  assert(pi.id === ROUTE && pi.name === 'DS2API Next', 'providerInfo 正确');

  // ---- 流式：完整事件序列 ----
  const call = await adapter.prepareCall(ROUTE, 'deepseek-v4-flash');
  const events = await collect(call.stream({
    system: '你是助手',
    messages: [{ role: 'user', content: [{ type: 'text', text: '查天气' }] }],
    maxTokens: 2048,
    temperature: 0.3,
    tools: [{ name: 'get_weather', description: '查询天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
  }));
  const types = events.map((e) => e.type);
  assert(state.lastBody.model === 'deepseek-v4-flash' && state.lastBody.stream === true, '请求体 model/stream 正确');
  assert(state.lastBody.messages[0].role === 'system' && state.lastBody.messages[1].content === '查天气', 'system 前置 + user 文本投影');
  assert(state.lastBody.tools?.[0]?.function?.name === 'get_weather', '工具定义转换正确');
  assert(state.lastAuth === 'Bearer sk-test-123', 'Bearer 鉴权头正确');
  assert(types.includes('reasoning-delta'), '收到 reasoning-delta');
  const textDeltas = events.filter((e) => e.type === 'text-delta').map((e) => e.text).join('');
  assert(textDeltas === '你好，世界', 'text-delta 拼接完整');
  const toolDeltas = events.filter((e) => e.type === 'tool-call-delta');
  assert(toolDeltas.some((e) => e.id === 'call_1') && toolDeltas.map((e) => e.argumentsDelta).join('') === '{"city":"上海"}', 'tool-call-delta 聚合完整');
  const ends = events.filter((e) => e.type === 'block-end');
  assert(ends.some((e) => e.block.type === 'reasoning') && ends.some((e) => e.block.type === 'text') && ends.some((e) => e.block.type === 'tool-call' && e.block.arguments === '{"city":"上海"}'), 'block-end 三类齐备');
  const usageEv = events.find((e) => e.type === 'usage');
  assert(usageEv.usage.inputTokens === 100 && usageEv.usage.cacheReadTokens === 20 && usageEv.usage.outputTokens === 40, 'usage 换算正确（排除缓存）');
  const finish = events.find((e) => e.type === 'finish');
  assert(finish.reason.kind === 'tool-calls', 'finish kind = tool-calls');
  const firstBlockStart = events.find((e) => e.type === 'block-start');
  assert(firstBlockStart.blockType === 'reasoning', 'block 分配按首次出现顺序');

  // ---- 空完成 ----
  state.mode = 'empty';
  const emptyEvents = await collect(call.stream({ messages: [{ role: 'user', content: 'hi' }] }));
  const emptyFinish = emptyEvents.find((e) => e.type === 'finish');
  assert(emptyFinish.reason.kind === 'error' && emptyFinish.reason.failure.code === CODE.empty, '空完成 → EMPTY_RESPONSE 失败');

  // ---- 401 ----
  state.mode = 'unauthorized';
  let authErr = null;
  try {
    await collect(call.stream({ messages: [{ role: 'user', content: 'hi' }] }));
  } catch (err) {
    authErr = err;
  }
  assert(authErr && authErr.code === CODE.credential, `401 → INVALID_CREDENTIAL（实际 ${authErr && authErr.code}）`);

  // ---- 消息投影与工具配对修复 ----
  const repaired = repairToolPairing([
    { role: 'user', content: [{ type: 'text', text: 'q' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'f', arguments: '{}' }, { type: 'tool-call', id: 'c2', name: 'g', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'result-1' }] },
  ]);
  const chat = toChatMessages(repaired);
  const asst = chat.find((m) => m.role === 'assistant');
  assert(asst && asst.tool_calls.length === 1 && asst.tool_calls[0].id === 'c1', '未应答工具调用被剔除，保留 c1');
  const toolMsg = chat.find((m) => m.role === 'tool');
  assert(toolMsg && toolMsg.tool_call_id === 'c1' && toolMsg.content === 'result-1', 'tool 结果消息正确');
  assert(toToolDefs([{ name: '' }, { name: 'ok', parameters: null }]).length === 1, '无名工具被丢弃');

  server.close();
  console.log('\n全部 provider 协议断言通过 ✅');
  process.exit(0);
})().catch((err) => {
  console.error('❌ provider 测试失败:', err.message);
  process.exit(1);
});
