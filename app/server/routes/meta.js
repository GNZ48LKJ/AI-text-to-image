/**
 * 元信息接口：健康检查、就绪探测、前端配置、模型列表。
 * 全部只读，不触发任何生成任务。
 */
import { RATIOS, RESOLUTIONS } from '../services/sizes.js';

const STARTED_AT = Date.now();
const MODEL_CACHE_TTL = 60_000;
const modelCache = new Map(); // providerId → { at, models }

function pickProvider(ctx) {
  const store = ctx.services.providerStore;
  const wanted = ctx.url?.searchParams?.get('provider');
  return (wanted ? store.get(wanted) : null) ?? store.getDefault();
}

export function handleHealth(ctx) {
  const store = ctx.services.providerStore;
  const active = store.getDefault();
  return {
    data: {
      ok: true,
      service: 'ai-outpaint-console',
      version: ctx.config.version,
      uptime_s: Math.round((Date.now() - STARTED_AT) / 1000),
      providers: store.raw().length,
      active_provider: active ? { id: active.id, name: active.name, base_url: active.baseUrl } : null,
    },
  };
}

export async function handleReady(ctx) {
  const provider = pickProvider(ctx);
  if (!provider) {
    return { status: 503, data: { ready: false, gateway: { configured: false, reachable: false } } };
  }
  const gateway = ctx.services.gatewayFor(provider);
  const probe = await gateway.probe();
  return {
    status: probe.reachable ? 200 : 503,
    data: {
      ready: probe.reachable,
      provider: { id: provider.id, name: provider.name },
      gateway: { configured: true, ...probe },
    },
  };
}

export async function handleModels(ctx) {
  const provider = pickProvider(ctx);
  if (!provider) return { data: { models: [], source: 'none', provider: null } };

  const cached = modelCache.get(provider.id);
  if (cached && Date.now() - cached.at < MODEL_CACHE_TTL) {
    return {
      data: { models: cached.models, scoped: Boolean(cached.scoped), source: 'gateway', cached: true, provider: provider.id },
    };
  }

  const gateway = ctx.services.gatewayFor(provider);
  try {
    const { models, scoped } = await gateway.listModels();
    modelCache.set(provider.id, { at: Date.now(), models, scoped });
    return { data: { models, scoped, source: 'gateway', cached: false, provider: provider.id } };
  } catch (err) {
    ctx.log.warn('models.fallback', { code: err.code ?? 'UNKNOWN', provider: provider.id });
    return {
      data: {
        models: [],
        source: 'error',
        cached: false,
        provider: provider.id,
        warning: err.message,
      },
    };
  }
}

export function handleConfig(ctx) {
  const { config: cfg } = ctx;
  const store = ctx.services.providerStore;
  const active = store.getDefault();

  return {
    data: {
      app: { name: 'AI 扩图工作台', version: cfg.version, env: cfg.env },
      providers: store.list(),
      active_provider: active
        ? {
            id: active.id,
            name: active.name,
            base_url: active.baseUrl,
            image_mode: active.imageMode,
            supports_mask: active.supportsMask,
            size_format: active.sizeFormat,
            transport: active.transport,
          }
        : null,
      options: {
        ratios: RATIOS.map((r) => ({ key: r.key, label: r.label, w: r.w, h: r.h })),
        resolutions: Object.keys(RESOLUTIONS),
        max_batch: cfg.limits.maxBatch,
        max_prompt_chars: cfg.limits.maxPromptChars,
        max_image_mb: Math.round(cfg.limits.maxImageBytes / 1024 / 1024),
        max_edge_px: cfg.limits.maxEdgePx,
      },
      defaults: {
        image_model: cfg.defaults.imageModel || null,
        chat_model: cfg.defaults.chatModel,
        ratio: '1:1',
        resolution: '1K',
        count: 1,
      },
    },
  };
}
