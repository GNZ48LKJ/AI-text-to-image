/**
 * 提示词 AI 增强：用当前接入的对话模型，把一句简短需求扩写成可用的扩图/生图提示词。
 *
 * 复用现有 gateway.chat，不需要另配一套凭据；
 * 对话模型来自「接入配置」里的「增强模型」，没填就从该接入自动挑一个。
 */
import { E } from '../lib/errors.js';

const SYSTEM_PROMPT = `你是电商视觉的提示词助手，服务对象是做服装商品图的设计师。用户会用一句很短的中文说要生成或扩展什么，你把它扩写成一段可以直接喂给图像模型的中文提示词。

要求：
1. 保留用户的原始意图，不要改变要画的主体，也不要编造无关的物体。
2. 补充这些维度里与原句相关的：主体细节与材质、背景与环境、光线、色彩、构图、画面质感。
3. 如果原句是扩图或补背景，强调：画面四周自然延伸、光影与透视一致、主体与服装保持不变。
4. 用具体的名词与视觉词，少用空泛的形容词（如“好看的”“高级的”）。
5. 控制在 120 字以内，只输出提示词正文，不要标题、不要解释、不要引号、不要换行。`;

/** 清理模型输出：去掉代码块、前缀、引号，多行合并成一行 */
function cleanEnhanced(raw, max = 2000) {
  let t = String(raw ?? '').trim();
  t = t.replace(/^```(?:\w+)?\s*/, '').replace(/\s*```$/, '');
  t = t.replace(/^(?:增强后|优化后|改写后)?(?:的)?(?:提示词|prompt)\s*[：:]\s*/i, '');
  if (/[\r\n]/.test(t)) {
    t = t
      .split(/\r?\n+/)
      .map((x) => x.trim())
      .filter(Boolean)
      .join(' ');
  }
  t = t.replace(/^["“”「」『』']+|["“”「」『』']+$/g, '').trim();
  return t.slice(0, max);
}

function resolveProvider(ctx) {
  const store = ctx.services?.providerStore;
  if (!store) throw E.internal('接入配置存储未初始化');
  const wanted = typeof ctx.body?.provider === 'string' ? ctx.body.provider : '';
  const provider = (wanted ? store.get(wanted) : null) ?? store.getDefault();
  if (!provider) throw E.notConfigured('还没有任何接入配置，请先在「接入配置」里添加一个网关');
  return provider;
}

/** 模型名里带这些词的不是对话模型（注意别用 /mini/ 去匹配 minimax） */
const NON_CHAT = /video|image|tts|audio|embed|rerank|speech|music|voice|3d|draw/i;

/** 候选对话模型：显式配置的排最前，其余按「快」优先排序 */
async function buildCandidates(provider, gateway, wanted) {
  const out = [];
  const explicit = String(wanted || provider.textModel || '').trim();
  if (explicit) out.push(explicit);

  const onlyChats = (list) =>
    (list ?? [])
      .filter((m) => m.kind !== 'image' && m.kind !== 'video')
      .filter((m) => !NON_CHAT.test(m.id))
      .map((m) => m.id);

  const cfgModelsPath = String(provider.paths?.models ?? '');
  const basePath = cfgModelsPath.replace(/\?.*$/, '');

  let models = [];
  try {
    models = await gateway.listAllModels();
  } catch {
    models = [];
  }
  let chats = onlyChats(models);

  // 像 wb 这类网关：配置的模型列表是媒体路径（/v1/media/models），对话模型在标准 /v1/models 下
  if (!chats.length && basePath && basePath !== '/v1/models') {
    try {
      chats = onlyChats(await gateway.listAllModels({ path: '/v1/models' }));
    } catch {
      /* 该网关没有标准路径就算了 */
    }
  }

  const rank = (id) => {
    if (/flash/i.test(id)) return 0;
    if (/(lite|turbo)/i.test(id)) return 1;
    return 2;
  };
  chats.sort((a, b) => rank(a) - rank(b));
  for (const id of chats) if (!out.includes(id)) out.push(id);
  return out;
}

/** 哪些错误值得换个模型再试（模型没授权、不存在） */
function canTryNextModel(err) {
  const text = `${err?.code ?? ''} ${err?.message ?? ''}`;
  return /REJECTED|UPSTREAM_PATH|不允許|不允许|not allowed|no access|does not exist|unsupported model/i.test(text);
}

export async function handleEnhancePrompt(ctx) {
  const { body } = ctx;
  const provider = resolveProvider(ctx);
  const gateway = ctx.services.gatewayFor(provider);

  const prompt = String(body.prompt ?? '').trim();
  if (!prompt) throw E.validation('先写一句想生成的内容，再点 AI 增强');
  if (prompt.length > 2000) throw E.validation('提示词最长 2000 字');

  const candidates = await buildCandidates(provider, gateway, body.model);
  if (!candidates.length) {
    throw E.validation('当前接入没有可用的对话模型：请在「接入配置」里填「增强模型」，或换一个带对话模型的接入');
  }

  const extras = [];
  if (body.ratio) extras.push(`目标画幅：${body.ratio}`);
  if (body.width && body.height) extras.push(`输出尺寸：${body.width}×${body.height}`);
  const userText = [`用户原句：${prompt}`, ...extras].join('\n');

  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: userText },
  ];

  const startedAt = Date.now();
  let result = null;
  let usedModel = '';
  let lastErr = null;

  // 自动挑的模型可能不在这个 key 的允许列表里 → 依次换下一个（最多试 4 个）
  for (const model of candidates.slice(0, 4)) {
    try {
      result = await gateway.chat({ model, messages, temperature: 0.7, maxTokens: 500 });
      usedModel = model;
      break;
    } catch (err) {
      lastErr = err;
      if (!canTryNextModel(err)) throw err;
    }
  }
  if (!result) throw lastErr ?? E.upstream('增强失败，请稍后再试');

  const enhanced = cleanEnhanced(result.content);
  if (!enhanced) throw E.upstream('模型没有返回可用的提示词，请重试');

  return {
    data: {
      enhanced,
      original: prompt,
      model: result.model || usedModel,
      model_used: usedModel,
      provider: { id: provider.id, name: provider.name },
      latency_ms: Date.now() - startedAt,
    },
  };
}
