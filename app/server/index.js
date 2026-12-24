/**
 * 服务入口：路由装配 + 中间件（请求 ID / 日志 / CORS / 错误归一）+ 静态托管。
 *
 * 分层约定：
 *   index.js  —— 只做装配与 IO 边界
 *   routes/   —— 解析入参、调用服务、组织返回（不含业务算法）
 *   services/ —— 网关适配、尺寸换算、图片校验
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

import { pathToFileURL } from 'node:url';
import { config } from './config.js';
import { createLogger } from './lib/logger.js';
import { readJsonBody } from './lib/body.js';
import { AppError, asAppError } from './lib/errors.js';
import { createGateway } from './services/gateway.js';
import { createProviderStore } from './services/providers.js';
import { createHistoryStore } from './services/history.js';
import { handleInvoke } from './routes/invoke.js';
import { handleEnhancePrompt } from './routes/enhance.js';
import { handleHealth, handleReady, handleModels, handleConfig } from './routes/meta.js';
import {
  handleListProviders,
  handleCreateProvider,
  handleUpdateProvider,
  handleDeleteProvider,
  handleSetDefaultProvider,
  handleTestProvider,
  handleProviderModels,
  handleDetectProvider,
} from './routes/providers.js';
import {
  handleListHistory,
  handleAddHistory,
  handleClearHistory,
  handleDeleteHistory,
  handleHistoryImage,
  handleHistoryThumb,
} from './routes/history.js';

const log = createLogger(config.server.logLevel, { service: 'ai-outpaint-console' });

/* 接入配置：落盘在 data/providers.json，首次运行时用 .env 播种 */
const providerStore = createProviderStore({
  dataDir: config.dataDir,
  seed: { baseUrl: config.gateway.baseUrl, apiKey: config.gateway.apiKey },
  log,
});

/* 任务流历史：落盘在 data/history/，重启后还能回看 */
const historyStore = createHistoryStore({ dataDir: config.dataDir, max: 60, log });

const gatewayCache = new Map();
const services = {
  providerStore,
  history: historyStore,
  gatewayFor(provider) {
    const key = `${provider.id}:${provider.updatedAt ?? provider.createdAt ?? ''}`;
    if (!gatewayCache.has(key)) gatewayCache.set(key, createGateway({ provider, log }));
    return gatewayCache.get(key);
  },
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const ROUTES = {
  'GET /api/v1/health': handleHealth,
  'GET /api/v1/ready': handleReady,
  'GET /api/v1/config': handleConfig,
  'GET /api/v1/models': handleModels,
  'POST /api/v1/invoke': handleInvoke,
  'POST /api/v1/prompt/enhance': handleEnhancePrompt,
  'GET /api/v1/providers': handleListProviders,
  'POST /api/v1/providers': handleCreateProvider,
  'GET /api/v1/history': handleListHistory,
  'POST /api/v1/history': handleAddHistory,
  'DELETE /api/v1/history': handleClearHistory,
};

/** 带路径参数的路由：/api/v1/providers/:id/... */
const PATTERN_ROUTES = [
  { method: 'PATCH', segs: ['api', 'v1', 'providers', ':id'], handler: handleUpdateProvider },
  { method: 'DELETE', segs: ['api', 'v1', 'providers', ':id'], handler: handleDeleteProvider },
  { method: 'POST', segs: ['api', 'v1', 'providers', ':id', 'test'], handler: handleTestProvider },
  { method: 'POST', segs: ['api', 'v1', 'providers', ':id', 'default'], handler: handleSetDefaultProvider },
  { method: 'GET', segs: ['api', 'v1', 'providers', ':id', 'models'], handler: handleProviderModels },
  { method: 'POST', segs: ['api', 'v1', 'providers', ':id', 'detect'], handler: handleDetectProvider },
  { method: 'DELETE', segs: ['api', 'v1', 'history', ':id'], handler: handleDeleteHistory },
  { method: 'GET', segs: ['api', 'v1', 'history', ':id', 'image'], handler: handleHistoryImage },
  { method: 'GET', segs: ['api', 'v1', 'history', ':id', 'thumb'], handler: handleHistoryThumb },
];

function matchRoute(method, pathname) {
  const exact = ROUTES[`${method} ${pathname}`];
  if (exact) return { handler: exact, params: {} };

  const parts = pathname.split('/').filter(Boolean);
  for (const route of PATTERN_ROUTES) {
    if (route.method !== method || route.segs.length !== parts.length) continue;
    const params = {};
    let ok = true;
    route.segs.forEach((seg, i) => {
      if (seg.startsWith(':')) params[seg.slice(1)] = decodeURIComponent(parts[i]);
      else if (seg !== parts[i]) ok = false;
    });
    if (ok) return { handler: route.handler, params };
  }
  return null;
}

/* ------------------------------------------------------------------ 工具 */

function corsHeaders(origin) {
  const allowed = config.server.corsOrigins;
  if (!origin) return {};
  const ok = allowed.includes('*') || allowed.includes(origin);
  if (!ok) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Request-Id',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function errorPayload(err, requestId) {
  const appErr = err instanceof AppError ? err : asAppError(err);
  return {
    ok: false,
    request_id: requestId,
    error: appErr.toPayload(),
  };
}

async function serveStatic(req, res, pathname, baseDir = config.server.staticDir) {
  let relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.replace(/^\/+/, ''));
  const target = path.resolve(baseDir, relative);

  // 防目录穿越：解析后必须仍在允许的目录内
  if (!target.startsWith(path.resolve(baseDir))) {
    sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: '非法路径' } });
    return;
  }

  let stat;
  try {
    stat = await fsp.stat(target);
  } catch {
    stat = null;
  }

  // 找不到实体文件时回落到首页（单页应用，无客户端路由）
  if (!stat || !stat.isFile()) {
    if (path.extname(relative) || baseDir !== config.server.staticDir) {
      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '资源不存在' } });
      return;
    }
    relative = 'index.html';
    stat = await fsp.stat(path.join(config.server.staticDir, relative)).catch(() => null);
    if (!stat) {
      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '未找到前端资源' } });
      return;
    }
  }

  const file = path.resolve(baseDir, relative);
  const type = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  fs.createReadStream(file).pipe(res);
}

/* ------------------------------------------------------------------ 主处理 */

async function handle(req, res) {
  const requestId = req.headers['x-request-id'] || crypto.randomUUID();
  const startedAt = Date.now();
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  const pathname = url.pathname;
  const origin = req.headers.origin;

  res.setHeader('X-Request-Id', requestId);
  for (const [k, v] of Object.entries(corsHeaders(origin))) res.setHeader(k, v);

  const reqLog = log.child({ request_id: requestId, method: req.method, path: pathname });

  res.on('finish', () => {
    reqLog.info('http.request', {
      status: res.statusCode,
      ms: Date.now() - startedAt,
    });
  });

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(origin));
    res.end();
    return;
  }

  const matched = matchRoute(req.method, pathname);

  if (!matched) {
    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, errorPayload(new AppError('NOT_FOUND', 404, `接口不存在：${pathname}`), requestId));
    } else if (pathname.startsWith('/shared/')) {
      await serveStatic(req, res, pathname.slice('/shared'.length), path.join(config.root, 'shared'));
    } else {
      await serveStatic(req, res, pathname);
    }
    return;
  }

  try {
    let body = {};
    if (req.method === 'POST' || req.method === 'PATCH') {
      body = await readJsonBody(req, config.server.maxBodyBytes);
    }

    const ctx = { req, res, url, body, requestId, log: reqLog, config, services, params: matched.params };
    const result = await matched.handler(ctx);

    // 二进制响应（历史图片）直接写流，不走 JSON 包装
    if (result?.raw) {
      const { status: rawStatus = 200, headers = {}, buffer } = result.raw;
      res.writeHead(rawStatus, { ...corsHeaders(origin), ...headers });
      res.end(buffer);
      return;
    }

    const status = result?.status ?? 200;

    sendJson(
      res,
      status,
      {
        ok: status < 400,
        request_id: requestId,
        ...(result?.data !== undefined ? { data: result.data } : {}),
        ...(result?.meta ? { meta: result.meta } : {}),
      },
      corsHeaders(origin),
    );
  } catch (err) {
    const appErr = err instanceof AppError ? err : asAppError(err);
    const status = appErr.status ?? 500;

    if (status >= 500) {
      reqLog.error('http.error', {
        code: appErr.code,
        message: appErr.message,
        cause: err?.cause?.message ?? err?.message,
        stack: config.server.logLevel === 'debug' ? err?.stack : undefined,
      });
    } else {
      reqLog.warn('http.rejected', { code: appErr.code, message: appErr.message });
    }

    sendJson(res, status, errorPayload(appErr, requestId), corsHeaders(origin));
  }
}

/* ------------------------------------------------------------------ 启动 */

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    log.error('http.unhandled', { message: err?.message, stack: err?.stack });
    if (!res.headersSent) {
      sendJson(res, 500, { ok: false, error: { code: 'INTERNAL_ERROR', message: '服务内部错误' } });
    } else {
      res.end();
    }
  });
});

server.headersTimeout = 65_000;
server.requestTimeout = 0; // 图片生成可能很慢，交由网关超时控制

/** 启动 HTTP 服务；桌面版（Electron）也走这里，端口传 0 表示由系统分配 */
export function startServer({ port = config.server.port, host = config.server.host, quiet = false } = {}) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('error', onError);
      reject(err);
    };
    server.once('error', onError);

    server.listen(port, host, () => {
      server.removeListener('error', onError);
      const actualPort = server.address().port;
      const shown = host === '0.0.0.0' ? '127.0.0.1' : host;
      const url = `http://${shown}:${actualPort}`;
      const active = providerStore.getDefault();

      log.info('server.started', {
        url,
        env: config.env,
        providers: providerStore.raw().length,
        active_provider: active ? { id: active.id, base_url: active.baseUrl } : null,
      });
      for (const w of config.warnings) log.warn('server.config', { message: w });

      if (!quiet) {
        process.stdout.write(
          `\n  AI 扩图工作台已启动\n  界面: ${url}\n  接口: ${url}/api/v1/invoke\n` +
            (active
              ? `  接入: ${active.name} · ${active.baseUrl}（共 ${providerStore.raw().length} 个接入配置）\n\n`
              : `  接入: 尚未配置，请在页面右上角「接口说明 → 接入配置」里添加\n\n`),
        );
      }

      // 服务真正开始监听之后再开浏览器，避免打开时连接被拒
      if (process.env.OPEN_BROWSER === '1') {
        const cmd = process.platform === 'win32'
          ? ['cmd', ['/c', 'start', '', url]]
          : process.platform === 'darwin'
            ? ['open', [url]]
            : ['xdg-open', [url]];
        try {
          const child = spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' });
          child.on('error', () => {});
          child.unref();
        } catch {
          /* 打不开浏览器不影响服务 */
        }
      }

      resolve({ url, port: actualPort, server });
    });
  });
}

export function stopServer() {
  return new Promise((resolve) => server.close(() => resolve()));
}

function shutdown(signal) {
  log.info('server.shutdown', { signal });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => {
  log.error('process.unhandled_rejection', { message: reason?.message ?? String(reason) });
});
process.on('uncaughtException', (err) => {
  log.error('process.uncaught_exception', { message: err?.message, stack: err?.stack });
});

/* CLI 直跑（node server/index.js）：桌面版由 Electron 主进程 import，不会走到这里 */
const invokedDirectly =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  startServer().catch((err) => {
    if (err.code === 'EADDRINUSE') {
      process.stderr.write(
        `\n  端口 ${config.server.port} 已被占用。\n` +
          `  · 可能已经有一个窗口在运行：直接打开 http://127.0.0.1:${config.server.port}\n` +
          `  · 或改 .env 里的 PORT 换一个端口\n\n`,
      );
    } else {
      process.stderr.write(`\n  启动失败：${err.message}\n\n`);
    }
    process.exit(1);
  });
}
