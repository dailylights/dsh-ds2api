/*
 * SPDX-License-Identifier: MITNC-1.0
 * Copyright (c) 2026 dailylights — original dsh-ds2api contribution (MIT + NO CLAUDE).
 */

/**
 * 前缀反代：把宿主 WebServer 上挂载的处理器转发到本机 ds2api 进程。
 *
 * 设计要点：
 *  - 默认剥离挂载前缀（/ds2api/healthz → /healthz）；stripPrefix=false 时原样透传
 *    （管理台 /admin 必须原样透传：ds2api 前端把 /admin/... 写死在资源与接口路径里）
 *  - 流式透传（SSE / chunked 均直接 pipe，不做缓冲）
 *  - 透传方法、头（含 Authorization / Idempotency-Key）、查询串与请求体
 */
const http = require('node:http');

/**
 * @param {object} opts
 * @param {string} opts.prefix   挂载前缀，如 "/ds2api"
 * @param {number} opts.port     目标 ds2api 端口
 * @param {string} [opts.host]   目标主机（默认 127.0.0.1）
 * @param {boolean} [opts.stripPrefix=true] 是否剥离挂载前缀后再转发
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void}
 */
function createPrefixProxy(opts) {
  const prefix = (opts.prefix || '/ds2api').replace(/\/+$/, '');
  const targetHost = opts.host || '127.0.0.1';
  const targetPort = opts.port;
  const stripPrefix = opts.stripPrefix !== false;
  const extraHeaders = opts.headers && typeof opts.headers === 'object' ? opts.headers : null;

  return function proxyHandler(req, res) {
    let rest = req.url || '/';
    if (stripPrefix) {
      if (rest === prefix) {
        rest = '/';
      } else if (rest.startsWith(prefix + '/')) {
        rest = rest.slice(prefix.length);
      } else if (rest.startsWith(prefix + '?')) {
        rest = rest.slice(prefix.length);
      }
    }
    // prefix 之外的路径不处理（交给宿主后续中间件）
    const target = { host: targetHost, port: targetPort, path: rest, method: req.method, headers: { ...req.headers } };
    // 反代场景下修正 Host 头，避免后端按 Host 路由出错
    target.headers.host = `${targetHost}:${targetPort}`;
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        if (v !== undefined && v !== null) target.headers[k.toLowerCase()] = String(v);
      }
    }

    const upstream = http.request(target, (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    });
    upstream.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      }
      res.end(JSON.stringify({ error: { message: `ds2api upstream unreachable: ${err.message}`, type: 'plugin_proxy_error' } }));
    });
    req.pipe(upstream);
  };
}

/** 判断 url 是否命中挂载前缀（供宿主手动分发时使用） */
function matchesPrefix(url, prefix) {
  const p = (prefix || '/ds2api').replace(/\/+$/, '');
  return url === p || url.startsWith(p + '/') || url.startsWith(p + '?');
}

module.exports = { createPrefixProxy, matchesPrefix };
