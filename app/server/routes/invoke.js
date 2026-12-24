/**
 * 统一调用入口：POST /api/v1/invoke
 *
 * 设计目标：前端只需要记住一个地址，用 task 区分能力。
 *   { task: "chat",  model?, input: { messages | message, temperature?, max_tokens? } }
 *   { task: "image", model,  input: { prompt, image?, mask?, canvas?, regions?,
 *                                     ratio?, resolution?, width?, height?, count?, options? } }
 *
 * 扩图语义（GATEWAY_OUTPAINT_MODE=mask，默认）：
 *   image  = 目标画布（原图按 contain 放置，新增区域透明）
 *   mask   = 同尺寸蒙版，透明处为「需要生成」的新增区域
 *   regions= 新增区域矩形，供服务端判定网关返回的是整图还是局部
 *
 * 本层只做：参数校验 → 尺寸/图片归一 → 转发网关 → 结构化返回（含 placement 判定）。
 */
import { AppError, E } from '../lib/errors.js';
import { createValidator } from '../lib/validate.js';
import { decodeImage } from '../services/image.js';
import { resolveSize, RATIOS } from '../services/sizes.js';
import { probeImageSize } from '../services/imagesize.js';
import { formatSize } from '../services/gateway.js';
import { decidePlacement } from '../../shared/layout.js';

const RATIO_KEYS = [...RATIOS.map((r) => r.key), 'custom'];
const RESOLUTION_KEYS = ['1K', '2K', '4K'];
const ROLES = ['system', 'user', 'assistant'];
const DEFAULT_OUTPAINT_PROMPT = '自然延伸画面背景，保持主体、光影与色调一致，接缝自然无痕';
const MAX_REGIONS = 4;
const MAX_REF_IMAGES = 6; // 参考图模式最多 6 张（具体模型能吃的张数由模型决定）

// 模型名允许中文、字母、数字、空格与常见分隔符（如 "openai/gpt-image-1"、"扩图模型 3.0"）
const MODEL_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} ._:/@+-]{0,119}$/u;

function pickModel(raw, fallback, field, label) {
  const model = (raw ?? fallback ?? '').trim();
  if (!model) {
    throw E.validation(`${label}未指定，请在界面选择模型，或配置 ${field}`);
  }
  if (!MODEL_PATTERN.test(model)) {
    throw E.validation(`${label}名称不合法："${model.slice(0, 40)}"`);
  }
  return model;
}

/** 解析本次请求使用的接入配置（body.provider 优先，否则用默认） */
function resolveProvider(ctx) {
  const store = ctx.services?.providerStore;
  if (!store) throw E.internal('接入配置存储未初始化');
  const wanted = typeof ctx.body?.provider === 'string' ? ctx.body.provider : '';
  const provider = (wanted ? store.get(wanted) : null) ?? store.getDefault();
  if (!provider) {
    throw E.notConfigured('还没有任何接入配置，请在「接口说明 → 接入配置」里添加一个网关');
  }
  return { provider, gateway: ctx.services.gatewayFor(provider) };
}

async function handleChat(ctx) {
  const { body, config: cfg } = ctx;
  const { provider, gateway } = resolveProvider(ctx);
  const v = createValidator();
  const input = body.input && typeof body.input === 'object' ? body.input : {};

  if (input.messages === undefined && input.message === undefined) {
    throw E.validation('缺少 input.messages 或 input.message');
  }

  let messages;
  if (input.messages !== undefined) {
    const arr = v.array('input.messages', input.messages, {
      required: true,
      min: 1,
      max: cfg.limits.maxMessages,
      label: '消息列表',
    });
    messages = (arr ?? []).map((m, i) => {
      const role = v.oneOf(`input.messages[${i}].role`, m?.role, ROLES, {
        required: true,
        label: `第 ${i + 1} 条消息的角色`,
      });
      const content = v.string(`input.messages[${i}].content`, m?.content, {
        required: true,
        max: cfg.limits.maxMessageChars,
        label: `第 ${i + 1} 条消息内容`,
      });
      return { role, content };
    });
  } else {
    const message = v.string('input.message', input.message, {
      required: true,
      max: cfg.limits.maxMessageChars,
      label: '消息内容',
    });
    messages = [{ role: 'user', content: message }];
  }

  const temperature = v.number('input.temperature', input.temperature, {
    min: 0,
    max: 2,
    label: 'temperature',
  });
  const maxTokens = v.integer('input.max_tokens', input.max_tokens, {
    min: 1,
    max: 32000,
    label: 'max_tokens',
  });
  const extra = v.flatObject('input.options', input.options, { label: 'options' });
  v.assert();

  const model = pickModel(body.model, cfg.defaults.chatModel, 'DEFAULT_CHAT_MODEL', '对话模型');

  const startedAt = Date.now();
  const result = await gateway.chat({
    model,
    messages,
    temperature,
    maxTokens,
    extra: Object.keys(extra).length ? extra : undefined,
  });

  return {
    data: {
      task: 'chat',
      content: result.content,
      model: result.model,
      usage: result.usage,
      finish_reason: result.finish_reason,
      latency_ms: Date.now() - startedAt,
    },
  };
}

/** 校验客户端上报的画布与新增区域（不信任客户端数据） */
function readLayout(v, input, image) {
  const canvasRaw = input.canvas;
  if (!canvasRaw) return { canvas: null, regions: [] };

  const width = v.integer('input.canvas.width', canvasRaw.width, { required: true, min: 64, max: 8192, label: '画布宽' });
  const height = v.integer('input.canvas.height', canvasRaw.height, { required: true, min: 64, max: 8192, label: '画布高' });
  if (width === undefined || height === undefined) return { canvas: null, regions: [] };

  if (image && (image.width !== width || image.height !== height)) {
    v.issues.push({
      field: 'input.image',
      message: `上传的画布尺寸 ${image.width}×${image.height} 与声明画布 ${width}×${height} 不一致`,
    });
  }

  const canvas = { width, height };
  const rawRegions = Array.isArray(input.regions) ? input.regions.slice(0, MAX_REGIONS) : [];
  if (Array.isArray(input.regions) && input.regions.length > MAX_REGIONS) {
    v.issues.push({ field: 'input.regions', message: `regions 最多 ${MAX_REGIONS} 个` });
  }

  const regions = [];
  rawRegions.forEach((r, i) => {
    const x = v.integer(`input.regions[${i}].x`, r?.x, { required: true, min: 0, max: width, label: `区域${i + 1} 的 x` });
    const y = v.integer(`input.regions[${i}].y`, r?.y, { required: true, min: 0, max: height, label: `区域${i + 1} 的 y` });
    const rw = v.integer(`input.regions[${i}].width`, r?.width, { required: true, min: 1, max: width, label: `区域${i + 1} 的宽` });
    const rh = v.integer(`input.regions[${i}].height`, r?.height, { required: true, min: 1, max: height, label: `区域${i + 1} 的高` });
    if ([x, y, rw, rh].includes(undefined)) return;
    if (x + rw > width || y + rh > height) {
      v.issues.push({ field: `input.regions[${i}]`, message: `区域${i + 1} 超出画布范围` });
      return;
    }
    regions.push({ side: r?.side ?? null, x, y, width: rw, height: rh });
  });

  return { canvas, regions };
}

async function handleImage(ctx) {
  const { body, config: cfg } = ctx;
  const { provider, gateway } = resolveProvider(ctx);
  const v = createValidator();
  const input = body.input && typeof body.input === 'object' ? body.input : {};

  const promptInput = v.string('input.prompt', input.prompt, {
    max: cfg.limits.maxPromptChars,
    label: '提示词',
  });
  const ratio = v.oneOf('input.ratio', input.ratio ?? '1:1', RATIO_KEYS, { label: '扩图比例' });
  const resolution = v.oneOf('input.resolution', input.resolution ?? '1K', RESOLUTION_KEYS, {
    label: '分辨率',
  });
  const width = v.integer('input.width', input.width, { min: 64, max: 8192, label: '宽度' });
  const height = v.integer('input.height', input.height, { min: 64, max: 8192, label: '高度' });
  const count = v.integer('input.count', input.count, {
    min: 1,
    max: cfg.limits.maxBatch,
    fallback: 1,
    label: '生成数量',
  });
  const options = v.flatObject('input.options', input.options, { label: 'options' });
  const dryRun = v.boolean('dry_run', body.dry_run, { fallback: false });
  v.assert();

  let size;
  try {
    size = resolveSize(
      { ratio, resolution, width, height },
      { maxEdge: cfg.limits.maxEdgePx, align: cfg.limits.sizeAlign },
    );
  } catch (err) {
    throw E.validation(err.message);
  }

  let image = null;
  let mask = null;
  let refs = [];
  try {
    image = decodeImage(input.image, { maxBytes: cfg.limits.maxImageBytes, field: 'input.image' });
    mask = decodeImage(input.mask, { maxBytes: cfg.limits.maxImageBytes, field: 'input.mask' });
    // 参考图（多图模式）：input.images 是图片数组，按顺序发给网关；与主图 image 可同时存在
    if (input.images !== undefined && input.images !== null) {
      if (!Array.isArray(input.images)) {
        throw E.validation('input.images 必须是图片数组（data URL 或 base64）');
      }
      if (input.images.length > MAX_REF_IMAGES) {
        throw E.validation(`参考图最多 ${MAX_REF_IMAGES} 张，本次传了 ${input.images.length} 张`);
      }
      refs = input.images.map((raw, i) => {
        const img = decodeImage(raw, { maxBytes: cfg.limits.maxImageBytes, field: `input.images[${i}]` });
        if (!img) throw E.validation(`input.images[${i}] 为空`);
        return img;
      });
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw E.validation(err.message);
  }

  if (mask && !image) {
    throw E.validation('提供 mask 时必须同时提供 image');
  }
  if (mask && image && (mask.width !== image.width || mask.height !== image.height)) {
    throw E.validation(
      `mask 尺寸 ${mask.width}×${mask.height} 必须与画布 ${image.width}×${image.height} 一致`,
      [{ field: 'input.mask', message: '蒙版与图片尺寸不一致' }],
    );
  }

  const { canvas, regions } = readLayout(v, input, image);
  v.assert();

  const promptUsed = promptInput || DEFAULT_OUTPAINT_PROMPT;
  const model = pickModel(body.model, cfg.defaults.imageModel, 'DEFAULT_IMAGE_MODEL', '图片模型');
  // 只有该接入支持蒙版、且确实传了蒙版时才发送
  const useMask = Boolean(provider.supportsMask) && Boolean(image) && Boolean(mask);
  const endpoint = image && provider.imageMode === 'edits' ? provider.paths.imageEdit : provider.paths.imageGenerate;

  if (dryRun) {
    return {
      data: {
        task: 'image',
        dry_run: true,
        provider: { id: provider.id, name: provider.name, base_url: provider.baseUrl },
        request: {
          path: endpoint,
          image_mode: provider.imageMode,
          transport: provider.transport,
          model,
          prompt: promptUsed,
          size: formatSize(size, provider),
          n: provider.sendN ? count : null,
          has_image: Boolean(image),
          image_size: image ? { width: image.width, height: image.height } : null,
          image_count: (image ? 1 : 0) + refs.length,
          ref_images: refs.length,
          ref_sizes: refs.map((r) => ({ width: r.width, height: r.height, bytes: r.bytes })),
          has_mask: Boolean(mask),
          mask_sent: useMask,
          supports_mask: Boolean(provider.supportsMask),
          response_format: provider.responseFormat || null,
          image_bytes: image ? image.bytes : 0,
          extra_fields: { ...provider.extraImageFields, ...options },
        },
        size,
        compose: canvas ? { canvas, regions } : null,
      },
      meta: { gateway_called: false },
    };
  }

  const startedAt = Date.now();
  const result = await gateway.generateImage({
    model,
    prompt: promptUsed,
    image,
    images: refs.length ? refs : undefined,
    mask: useMask ? mask : null,
    n: count,
    size,
    extra: Object.keys(options).length ? options : undefined,
  });

  const targetCanvas = canvas ?? { width: size.width, height: size.height };

  // 网关拒绝了参数并自动降级时，把结论写回接入配置，下次直接对
  if (result.suggest) {
    try {
      ctx.services.providerStore.learn(provider.id, result.suggest);
    } catch (err) {
      ctx.log.warn('providers.learn_failed', { message: err.message });
    }
  }

  const images = result.images.map((img) => {
    let dims = null;
    if (img.b64) {
      try {
        dims = probeImageSize(Buffer.from(img.b64, 'base64'));
      } catch {
        dims = null;
      }
    }
    return {
      index: img.index,
      mime: dims?.type ?? img.mime ?? 'image/png',
      src: img.url ?? (img.b64 ? `data:${dims?.type ?? img.mime ?? 'image/png'};base64,${img.b64}` : null),
      url: img.url,
      b64: img.b64,
      width: dims?.width ?? null,
      height: dims?.height ?? null,
      placement: decidePlacement({
        canvas: targetCanvas,
        regions,
        patch: dims ? { width: dims.width, height: dims.height } : null,
      }),
    };
  });

  const kinds = [...new Set(images.map((i) => i.placement.kind))];

  return {
    data: {
      task: 'image',
      images,
      size,
      canvas: targetCanvas,
      regions,
      provider: { id: provider.id, name: provider.name, image_mode: provider.imageMode },
      compose: {
        required: useMask,
        kinds,
        note: useMask
          ? '已按「画布 + 蒙版」请求，若只返回新增区域，由客户端按 placement 合成'
          : provider.supportsMask
            ? '未携带蒙版，按整图处理'
            : '该接入不支持蒙版，由模型整图扩图，结果按画布等比铺满',
      },
      prompt_used: promptUsed,
      model: result.model,
      image_count: result.image_count ?? ((image ? 1 : 0) + refs.length),
      used_mask: result.used_mask,
      auto_downgraded: Boolean(result.auto_downgraded),
      downgrade_reason: result.downgrade_reason ?? null,
      endpoint: result.endpoint,
      size_sent: result.size_sent,
      revised_prompt: result.revised_prompt,
      latency_ms: Date.now() - startedAt,
    },
    meta: { gateway_status: result.gateway_status, provider: provider.id },
  };
}

export async function handleInvoke(ctx) {
  const task = ctx.body?.task;
  if (task === 'chat') return handleChat(ctx);
  if (task === 'image') return handleImage(ctx);
  throw E.validation('task 只支持 chat / image', [{ field: 'task', message: '取值必须是 chat 或 image' }]);
}
