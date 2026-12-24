/**
 * 接入配置 CRUD + 连通性测试。
 * 用户可以在这里添加任意 OpenAI 兼容网关（Magpie / 火山方舟 / OpenAI / 自建），
 * 改完即时生效，不需要重启服务。
 */
import { E } from '../lib/errors.js';
import { pngPayload } from '../services/png.js';
import { publicView } from '../services/providers.js';

function requireStore(ctx) {
  const store = ctx.services?.providerStore;
  if (!store) throw E.internal('接入配置存储未初始化');
  return store;
}

export function handleListProviders(ctx) {
  const store = requireStore(ctx);
  return {
    data: {
      providers: store.list(),
      default_id: store.defaultId(),
      presets: store.presets,
    },
  };
}

export function handleCreateProvider(ctx) {
  const store = requireStore(ctx);
  const created = store.create(ctx.body ?? {});
  if ((ctx.body ?? {}).set_default) store.setDefault(created.id);
  return { status: 201, data: { provider: created } };
}

export function handleUpdateProvider(ctx) {
  const store = requireStore(ctx);
  const updated = store.update(ctx.params.id, ctx.body ?? {});
  if ((ctx.body ?? {}).set_default) store.setDefault(updated.id);
  return { data: { provider: updated } };
}

export function handleDeleteProvider(ctx) {
  const store = requireStore(ctx);
  return { data: store.remove(ctx.params.id) };
}

export function handleSetDefaultProvider(ctx) {
  const store = requireStore(ctx);
  return { data: store.setDefault(ctx.params.id) };
}

export async function handleTestProvider(ctx) {
  const store = requireStore(ctx);
  const provider = store.get(ctx.params.id);
  if (!provider) throw E.notFound('接入配置不存在');
  const gateway = ctx.services.gatewayFor(provider);
  const probe = await gateway.probe({ timeoutMs: 8000 });
  return { data: { id: provider.id, ...probe } };
}

export async function handleProviderModels(ctx) {
  const store = requireStore(ctx);
  const provider = store.get(ctx.params.id);
  if (!provider) throw E.notFound('接入配置不存在');
  const gateway = ctx.services.gatewayFor(provider);
  const { models } = await gateway.listModels();
  return { data: { id: provider.id, models } };
}

/**
 * 能力识别：真实发一次小图请求，走 gateway 的降级链，
 * 把「能不能带 mask / 该走哪个端点」的结论写回接入配置。
 * 会消耗 1–3 次生成额度，前端需先提示。
 */
export async function handleDetectProvider(ctx) {
  const store = requireStore(ctx);
  const provider = store.get(ctx.params.id);
  if (!provider) throw E.notFound('接入配置不存在');

  const model = String(ctx.body?.model ?? '').trim();
  if (!model) throw E.validation('请先填写或选择一个模型 ID，再做能力识别');
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._:/@+-]{0,119}$/u.test(model)) {
    throw E.validation(`模型 ID 不合法："${model.slice(0, 40)}"`);
  }

  const gateway = ctx.services.gatewayFor(provider);
  const image = pngPayload(512, 512, [235, 238, 244], 'probe.png');
  const mask = pngPayload(512, 512, [0, 0, 0], 'probe-mask.png');

  const startedAt = Date.now();
  const result = await gateway.generateImage({
    model,
    prompt: '能力探测：保持画面内容，边缘自然延伸',
    image,
    mask,
    n: 1,
    size: { width: 512, height: 512, resolution: '1K', ratio: '1:1' },
  });

  const patch = {
    supportsMask: Boolean(result.used_mask),
    imageMode: result.used_mask
      ? 'edits'
      : result.endpoint === provider.paths.imageGenerate
        ? 'generations'
        : provider.imageMode,
  };
  const updated = store.learn(provider.id, patch);

  return {
    data: {
      provider: updated ?? publicView(provider),
      model,
      used_mask: result.used_mask,
      endpoint: result.endpoint,
      image_mode: patch.imageMode,
      supports_mask: patch.supportsMask,
      auto_downgraded: result.auto_downgraded,
      reason: result.downgrade_reason,
      size_sent: result.size_sent,
      latency_ms: Date.now() - startedAt,
    },
  };
}
