/**
 * 配置层：所有配置只从环境变量 / .env 读取，启动时集中校验。
 * 任何非法值都会在启动阶段抛出，避免运行到一半才发现配置有问题。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadEnvFile() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

function str(name, fallback = '') {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : String(v).trim();
}

function num(name, fallback, { min = -Infinity, max = Infinity, integer = true } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || (integer && !Number.isInteger(n)) || n < min || n > max) {
    throw new Error(`环境变量 ${name} 非法：期望 ${integer ? '整数' : '数字'} 范围 [${min}, ${max}]，实际 "${raw}"`);
  }
  return n;
}

function bool(name, fallback = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (/^(1|true|yes|on)$/i.test(raw)) return true;
  if (/^(0|false|no|off)$/i.test(raw)) return false;
  throw new Error(`环境变量 ${name} 非法：期望 true/false，实际 "${raw}"`);
}

function json(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('必须是 JSON 对象');
    }
    return parsed;
  } catch (err) {
    throw new Error(`环境变量 ${name} 不是合法 JSON 对象：${err.message}`);
  }
}

function normalizeBaseUrl(raw) {
  if (!raw) return { url: '', note: null };
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`GATEWAY_BASE_URL 不是合法 URL："${raw}"（示例：http://127.0.0.1:3425）`);
  }
  if (!/^https?:$/.test(url.protocol)) {
    throw new Error(`GATEWAY_BASE_URL 只支持 http/https，实际：${url.protocol}`);
  }
  let pathname = url.pathname.replace(/\/+$/, '');
  let note = null;
  // 常见误填：把 OpenAI base（.../v1）整个粘进来，会导致 /v1/v1/... 双重前缀
  if (/\/v1$/i.test(pathname)) {
    pathname = pathname.replace(/\/v1$/i, '');
    note = 'GATEWAY_BASE_URL 末尾的 /v1 已被自动去掉（接口路径本身已包含 /v1）。';
  }
  return { url: `${url.origin}${pathname}`.replace(/\/+$/, ''), note };
}

export function loadConfig() {
  loadEnvFile();

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

  const baseInfo = normalizeBaseUrl(str('GATEWAY_BASE_URL'));
  const gatewayBaseUrl = baseInfo.url;
  const apiKey = str('GATEWAY_API_KEY');
  const authScheme = str('GATEWAY_AUTH_SCHEME', 'Bearer');

  const warnings = [];
  if (baseInfo.note) warnings.push(baseInfo.note);
  if (!gatewayBaseUrl) {
    warnings.push('未配置 GATEWAY_BASE_URL：服务以「未配置」模式启动，调用接口会返回 503。');
  }
  if (gatewayBaseUrl && !apiKey) {
    warnings.push('未配置 GATEWAY_API_KEY：将以匿名方式请求网关，若网关要求鉴权会返回 401。');
  }

  const cfg = {
    root: ROOT,
    // 可写数据目录：桌面版由主进程指向 userData，CLI 模式留在项目 data/
    dataDir: str('AIO_DATA_DIR') || path.join(ROOT, 'data'),
    version: pkg.version ?? '1.0.0',
    env: str('NODE_ENV', 'development'),
    server: {
      port: num('PORT', 8787, { min: 1, max: 65535 }),
      host: str('HOST', '127.0.0.1'),
      logLevel: str('LOG_LEVEL', 'info'),
      corsOrigins: str('CORS_ORIGINS')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      staticDir: path.join(ROOT, 'web'),
      maxBodyBytes: num('MAX_BODY_MB', 32, { min: 1, max: 200 }) * 1024 * 1024,
    },
    gateway: {
      baseUrl: gatewayBaseUrl,
      apiKey,
      authHeader: str('GATEWAY_AUTH_HEADER', 'Authorization'),
      authScheme,
      chatPath: str('GATEWAY_CHAT_PATH', '/v1/chat/completions'),
      imageEditPath: str('GATEWAY_IMAGE_EDIT_PATH', '/v1/images/edits'),
      imageGeneratePath: str('GATEWAY_IMAGE_GENERATE_PATH', '/v1/images/generations'),
      modelsPath: str('GATEWAY_MODELS_PATH', '/v1/models'),
      imageTransport: str('GATEWAY_IMAGE_TRANSPORT', 'multipart').toLowerCase(),
      imageField: str('GATEWAY_IMAGE_FIELD', 'image'),
      maskField: str('GATEWAY_MASK_FIELD', 'mask'),
      // mask：画布 + 蒙版，让模型只生成新增区域（推荐，Magpie/OpenAI 兼容 edits 走这条）
      // direct：只传原图与目标尺寸，由网关或模型自行处理
      outpaintMode: str('GATEWAY_OUTPAINT_MODE', 'mask').toLowerCase(),
      extraImageFields: json('GATEWAY_EXTRA_IMAGE_FIELDS', {}),
      chatTimeoutMs: num('GATEWAY_TIMEOUT_CHAT_MS', 60000, { min: 1000, max: 600000 }),
      imageTimeoutMs: num('GATEWAY_TIMEOUT_IMAGE_MS', 180000, { min: 5000, max: 900000 }),
      chatRetries: num('GATEWAY_RETRY_CHAT', 2, { min: 0, max: 5 }),
      imageRetries: num('GATEWAY_RETRY_IMAGE', 0, { min: 0, max: 3 }),
    },
    limits: {
      maxImageBytes: num('MAX_IMAGE_MB', 20, { min: 1, max: 100 }) * 1024 * 1024,
      maxEdgePx: num('MAX_EDGE_PX', 4096, { min: 512, max: 8192 }),
      sizeAlign: num('SIZE_ALIGN', 1, { min: 1, max: 64 }),
      maxPromptChars: 2000,
      maxMessages: 40,
      maxMessageChars: 8000,
      maxBatch: 4,
    },
    defaults: {
      imageModel: str('DEFAULT_IMAGE_MODEL'),
      chatModel: str('DEFAULT_CHAT_MODEL', 'gpt-4o-mini'),
    },
    warnings,
  };

  // 网关不可用时的兜底模型清单：只用于让界面可选，不代表网关真的支持
  const fallback = str('FALLBACK_MODELS')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const seed = fallback.length ? fallback : [cfg.defaults.imageModel, 'gpt-image-2', 'gpt-image-1'].filter(Boolean);
  cfg.fallbackModels = [...new Set(seed)].map((id) => ({ id, owned_by: 'fallback' }));

  if (!['multipart', 'json'].includes(cfg.gateway.imageTransport)) {
    throw new Error(`GATEWAY_IMAGE_TRANSPORT 只支持 multipart / json，实际 "${cfg.gateway.imageTransport}"`);
  }
  if (!['mask', 'direct'].includes(cfg.gateway.outpaintMode)) {
    throw new Error(`GATEWAY_OUTPAINT_MODE 只支持 mask / direct，实际 "${cfg.gateway.outpaintMode}"`);
  }

  return cfg;
}

export const config = loadConfig();
