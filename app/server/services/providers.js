/**
 * 接入配置（Provider）—— 用户可自助添加任意网关 / 云厂商。
 *
 * 设计要点：
 *   - 不把任何一家写死。Magpie 只是「种子配置」，可删可改可新增
 *   - 能力差异用字段描述（走 edits 还是 generations、要不要 mask、size 怎么传）
 *   - 密钥只存服务端，对外只返回 has_key
 *   - 落盘到 data/providers.json，改完即时生效，不用重启
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { E } from '../lib/errors.js';

const DEFAULTS = {
  authHeader: 'Authorization',
  authScheme: 'Bearer',
  headers: {},
  paths: {
    models: '/v1/models',
    imageEdit: '/v1/images/edits',
    imageGenerate: '/v1/images/generations',
    chat: '/v1/chat/completions',
  },
  // 有输入图时走哪个端点：edits（局部重绘，可带蒙版）或 generations（整图重绘，图片作为参考）
  imageMode: 'edits',
  transport: 'multipart', // multipart | json
  imageField: 'image',
  maskField: 'mask',
  // 多张图时 multipart 里的字段名（留空 = 自动用 `<imageField>[]`，OpenAI 规范写法）
  multiImageField: '',
  supportsMask: true,
  sizeFormat: 'wxh', // wxh → 1365x1024；label → 1K / 2K / 4K
  sendN: true,
  responseFormat: '', // '' | 'url' | 'b64_json'
  extraImageFields: {},
  // 界面优先选中的模型（图像模型里常有没开通的，先给个能用的）
  preferredModel: '',
  timeoutMs: 180000,
  enabled: true,
};

/** 内置预设：新增接入配置时可一键套用 */
export const PRESETS = [
  {
    key: 'magpie',
    label: 'Magpie 本地网关',
    hint: '本机 3425；图像模型走 generations + JSON（Seedream 不支持 mask）',
    value: {
      name: 'Magpie 本地网关',
      baseUrl: 'http://127.0.0.1:3425',
      paths: { models: '/v1/models', imageEdit: '/v1/images/edits', imageGenerate: '/v1/images/generations', chat: '/v1/chat/completions' },
      imageMode: 'generations',
      transport: 'json',
      supportsMask: false,
      sizeFormat: 'wxh',
      sendN: false,
      responseFormat: 'b64_json',
      extraImageFields: { watermark: false },
    },
  },
  {
    key: 'ark',
    label: '火山方舟 · Seedream',
    hint: 'images/generations + JSON，size 用 1K/2K/4K，不支持 mask',
    value: {
      name: '火山方舟 · Seedream',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      paths: { models: '/models', imageGenerate: '/images/generations', imageEdit: '/images/generations', chat: '/chat/completions' },
      imageMode: 'generations',
      transport: 'json',
      supportsMask: false,
      sizeFormat: 'label',
      sendN: false,
      responseFormat: 'url',
      extraImageFields: { watermark: false },
    },
  },
  {
    key: 'openai',
    label: 'OpenAI 官方（支持 mask）',
    hint: 'gpt-image-1 原生支持 images/edits + mask，扩图最准',
    value: {
      name: 'OpenAI 官方',
      baseUrl: 'https://api.openai.com/v1',
      paths: { models: '/models', imageEdit: '/images/edits', imageGenerate: '/images/generations', chat: '/chat/completions' },
      imageMode: 'edits',
      transport: 'multipart',
      supportsMask: true,
      sizeFormat: 'wxh',
      sendN: true,
    },
  },
  {
    key: 'custom',
    label: '自定义（自己填）',
    hint: '任何 OpenAI 兼容网关，路径按对方文档填',
    value: { name: '我的网关', baseUrl: '', paths: { ...DEFAULTS.paths } },
  },
];

function cleanBaseUrl(raw) {
  const url = new URL(String(raw));
  if (!/^https?:$/.test(url.protocol)) throw new Error('只支持 http/https');
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

function slug(name) {
  const base = String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return `${base || 'provider'}-${crypto.randomBytes(2).toString('hex')}`;
}

function bool(v, fallback) {
  if (typeof v === 'boolean') return v;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return fallback;
}

function normalizePaths(raw) {
  const out = {};
  for (const [k, def] of Object.entries(DEFAULTS.paths)) {
    const v = raw?.[k];
    out[k] = typeof v === 'string' && v.trim() ? (v.trim().startsWith('/') ? v.trim() : `/${v.trim()}`) : def;
  }
  return out;
}

export function sanitize(input, { partial = false, existing = null } = {}) {
  const src = { ...(existing ?? {}), ...(input ?? {}) };
  const out = {};

  const name = String(src.name ?? '').trim();
  if (!name) throw E.validation('接入名称不能为空');
  if (name.length > 60) throw E.validation('接入名称最长 60 字');
  out.name = name;

  const baseUrlRaw = String(src.baseUrl ?? '').trim();
  if (!baseUrlRaw) throw E.validation('Base URL 不能为空');
  try {
    out.baseUrl = cleanBaseUrl(baseUrlRaw);
  } catch (err) {
    throw E.validation(`Base URL 不合法：${err.message}（示例：http://127.0.0.1:3425）`);
  }

  out.apiKey = typeof src.apiKey === 'string' ? src.apiKey.trim() : '';
  out.authHeader = String(src.authHeader || DEFAULTS.authHeader).trim();
  out.authScheme = src.authScheme === undefined ? DEFAULTS.authScheme : String(src.authScheme).trim();
  out.paths = normalizePaths(src.paths);
  out.imageMode = ['edits', 'generations'].includes(src.imageMode) ? src.imageMode : DEFAULTS.imageMode;
  out.transport = ['multipart', 'json'].includes(src.transport) ? src.transport : DEFAULTS.transport;
  out.imageField = String(src.imageField || DEFAULTS.imageField).trim();
  out.maskField = String(src.maskField || DEFAULTS.maskField).trim();
  out.multiImageField = String(src.multiImageField ?? '').trim();
  out.supportsMask = bool(src.supportsMask, DEFAULTS.supportsMask);
  out.sizeFormat = ['wxh', 'label'].includes(src.sizeFormat) ? src.sizeFormat : DEFAULTS.sizeFormat;
  out.sendN = bool(src.sendN, DEFAULTS.sendN);
  out.responseFormat = ['url', 'b64_json'].includes(src.responseFormat) ? src.responseFormat : '';
  out.extraImageFields =
    src.extraImageFields && typeof src.extraImageFields === 'object' && !Array.isArray(src.extraImageFields)
      ? src.extraImageFields
      : {};
  out.timeoutMs = Number.isFinite(Number(src.timeoutMs)) ? Math.min(900000, Math.max(5000, Number(src.timeoutMs))) : DEFAULTS.timeoutMs;
  out.preferredModel = String(src.preferredModel ?? '').trim().slice(0, 120);
  // 增强提示词用的对话模型（留空 = 自动从该接入挑一个）
  out.textModel = String(src.textModel ?? '').trim().slice(0, 120);
  // 用户勾选「只用这几个模型」；空数组 = 不限制，显示网关返回的全部模型
  out.enabledModels = Array.isArray(src.enabledModels)
    ? [...new Set(src.enabledModels.map((x) => String(x).trim()).filter(Boolean))].slice(0, 200)
    : [];
  out.enabled = bool(src.enabled, DEFAULTS.enabled);

  if (!partial) out.id = existing?.id ?? slug(out.name);
  return out;
}

/** 对外视图：不返回密钥 */
export function publicView(p) {
  const { apiKey, ...rest } = p;
  return { ...rest, has_key: Boolean(apiKey) };
}

export function createProviderStore({ dataDir, seed, log }) {
  const file = path.join(dataDir, 'providers.json');
  let state = { providers: [], defaultId: null };

  const ensureDir = () => fs.mkdirSync(dataDir, { recursive: true });

  const persist = () => {
    ensureDir();
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  };

  const load = () => {
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        state = {
          providers: Array.isArray(parsed.providers) ? parsed.providers : [],
          defaultId: parsed.defaultId ?? null,
        };
        return;
      } catch (err) {
        log?.warn('providers.load_failed', { message: err.message });
      }
    }
    // 首次运行：用 .env 的网关配置播种一条，保证开箱可用
    if (seed?.baseUrl) {
      const seeded = sanitize(
        {
          ...PRESETS[0].value,
          name: 'Magpie 本地网关',
          baseUrl: seed.baseUrl,
          apiKey: seed.apiKey,
        },
        {},
      );
      state = { providers: [{ ...seeded, id: 'default' }], defaultId: 'default' };
      persist();
      log?.info('providers.seeded', { id: 'default', baseUrl: seed.baseUrl });
    }
  };

  load();

  const get = (id) => state.providers.find((p) => p.id === id) ?? null;
  const getDefault = () => get(state.defaultId) ?? state.providers.find((p) => p.enabled) ?? null;

  return {
    file,
    list: () => state.providers.map(publicView),
    raw: () => state.providers,
    get,
    getDefault,
    presets: PRESETS,
    defaultId: () => state.defaultId,

    create(input) {
      const p = sanitize(input);
      if (get(p.id)) p.id = slug(p.name);
      p.createdAt = new Date().toISOString();
      state.providers.push(p);
      if (!state.defaultId) state.defaultId = p.id;
      persist();
      log?.info('providers.created', { id: p.id, baseUrl: p.baseUrl });
      return publicView(p);
    },

    update(id, input) {
      const existing = get(id);
      if (!existing) throw E.notFound('接入配置不存在');
      const next = sanitize(input, { partial: true, existing });
      next.id = id;
      next.updatedAt = new Date().toISOString();
      next.createdAt = existing.createdAt;
      // 密钥留空表示「不修改」
      if (input?.apiKey === undefined || input?.apiKey === '') next.apiKey = existing.apiKey;
      state.providers = state.providers.map((p) => (p.id === id ? next : p));
      persist();
      log?.info('providers.updated', { id });
      return publicView(next);
    },

    remove(id) {
      if (!get(id)) throw E.notFound('接入配置不存在');
      if (state.providers.length === 1) throw E.validation('至少保留一个接入配置');
      state.providers = state.providers.filter((p) => p.id !== id);
      if (state.defaultId === id) state.defaultId = state.providers[0]?.id ?? null;
      persist();
      log?.info('providers.removed', { id });
      return { id };
    },

    setDefault(id) {
      if (!get(id)) throw E.notFound('接入配置不存在');
      state.defaultId = id;
      persist();
      return { defaultId: id };
    },

    /**
     * 学到的能力写回配置（例如实测发现不支持 mask）。
     * 更新 updatedAt，让 gatewayFor 的缓存失效、重建适配器。
     */
    learn(id, patch) {
      const existing = get(id);
      if (!existing) return null;
      const allowed = ['supportsMask', 'imageMode', 'transport', 'sizeFormat', 'sendN', 'responseFormat'];
      const applied = {};
      for (const [k, v] of Object.entries(patch ?? {})) {
        if (allowed.includes(k) && existing[k] !== v) applied[k] = v;
      }
      if (!Object.keys(applied).length) return publicView(existing);

      const next = { ...existing, ...applied, updatedAt: new Date().toISOString() };
      state.providers = state.providers.map((p) => (p.id === id ? next : p));
      persist();
      log?.info('providers.learned', { id, applied });
      return publicView(next);
    },
  };
}
