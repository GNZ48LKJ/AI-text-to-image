/**
 * 接入适配器 —— 本项目与外部网关的唯一出口。
 *
 * 职责边界：
 *   1. 只做「协议翻译 + 错误归一」，不实现任何模型/扩图算法；
 *   2. 不改写网关返回的图片；
 *   3. 路径、鉴权、传输格式、尺寸格式全部来自 provider 配置，不硬编码任何厂商。
 *
 * 能力差异由 provider 字段描述：
 *   imageMode      有图时走 edits（可带蒙版）还是 generations（整图重绘）
 *   transport      multipart（OpenAI 原生）或 json（base64 内联，如火山方舟）
 *   supportsMask   是否接受 mask 字段
 *   sizeFormat     wxh → 1365x1024；label → 1K / 2K / 4K
 *   sendN / responseFormat / extraImageFields
 */
import { E, asAppError, truncate } from '../lib/errors.js';
import { fetchWithTimeout, readJsonSafe, sleep } from '../lib/httpclient.js';

const RETRYABLE_STATUS = new Set([502, 503, 504]);

function pickMessage(json, text) {
  if (json && typeof json === 'object') {
    const candidates = [
      json?.error?.message,
      typeof json?.error === 'string' ? json.error : null,
      json?.message,
      json?.msg,
      json?.detail,
    ];
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim()) return c.trim();
    }
  }
  if (typeof text === 'string' && text.trim()) return text.trim();
  return '';
}

function mapUpstreamError(status, json, text) {
  const msg = pickMessage(json, text);
  const upstreamStatus = status;
  const detail = msg ? truncate(msg, 300) : undefined;

  if (status === 401 || status === 403) {
    // new-api / one-api 常见：令牌有模型白名单，没授权就报 no access to model
    if (/no access to model|not allowed|permission|权限/i.test(msg)) {
      return E.upstreamAuth(`该令牌没有这个模型的权限：${truncate(msg, 140)}`, {
        upstreamStatus,
        detail,
        retryable: false,
      });
    }
    return E.upstreamAuth(
      msg ? `网关鉴权失败：${truncate(msg, 120)}` : '鉴权失败，请检查该接入配置的 API Key 与鉴权头',
      { upstreamStatus, detail },
    );
  }
  if (status === 404) {
    // 不少网关（如 Magpie）对「模型不存在」也返回 404，不能一律当成接口路径写错。
    const modelMissing =
      /model/i.test(msg) &&
      /not[ _-]?found|does not exist|no such model|knows no model|unknown model|invalid model|not exist|不存在|未找到|无效/i.test(
        msg,
      );
    if (modelMissing) {
      return E.upstreamModelNotFound(`模型不存在或当前网关未提供：${truncate(msg, 180)}`, {
        upstreamStatus,
        detail,
      });
    }
    return E.upstreamPath('接口路径不存在，请检查该接入配置的接口路径是否与对方文档一致', {
      upstreamStatus,
      detail,
    });
  }
  if (status === 429) {
    return E.rateLimited(msg ? `网关限流：${truncate(msg, 120)}` : '网关限流，请稍后重试或检查配额', {
      upstreamStatus,
      detail,
    });
  }
  if (status === 400 || status === 402 || status === 422) {
    return E.upstreamRejected(
      msg ? `对方拒绝了请求：${truncate(msg, 200)}` : '对方拒绝了该请求，请检查模型名与参数',
      { upstreamStatus, detail },
    );
  }
  if (status === 413) {
    return E.tooLarge(msg ? `对方判定请求过大：${truncate(msg, 120)}` : '请求体过大', { upstreamStatus, detail });
  }
  // 上游自己连不上目标服务：网关原样透传 dial tcp / connectex 这类网络错误。
  // 绝大多数是境外域名（chatgpt.com、api.openai.com）需要代理，不是参数问题。
  if (/dial tcp|connectex|i\/o timeout|no such host|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|couldn't reach|context deadline exceeded/i.test(msg)) {
    const host = (msg.match(/https?:\/\/([^/\s"']+)/i) || [])[1] || '';
    return E.unreachable(
      host
        ? `上游连不上 ${host}：这是网关到目标站点的网络问题（通常需要代理），不是参数写错`
        : '上游连不上目标服务：这是网关侧的网络问题（通常需要代理），不是参数写错',
      { upstreamStatus, detail, retryable: false },
    );
  }

  if (status >= 500) {
    return E.upstream(msg ? `上游服务错误：${truncate(msg, 200)}` : `上游服务错误（HTTP ${status}）`, {
      upstreamStatus,
      detail,
      retryable: RETRYABLE_STATUS.has(status),
    });
  }
  return E.upstream(`网关返回异常状态 ${status}`, { upstreamStatus, detail });
}

/** 从网关响应里提取文本，兼容 OpenAI / 自定义结构 */
export function normalizeChatContent(json) {
  if (!json || typeof json !== 'object') return null;

  const choice = Array.isArray(json.choices) ? json.choices[0] : null;
  const msg = choice?.message ?? choice?.delta ?? null;
  if (msg) {
    if (typeof msg.content === 'string' && msg.content.trim()) return msg.content;
    if (Array.isArray(msg.content)) {
      const text = msg.content
        .map((p) => (typeof p === 'string' ? p : p?.text ?? ''))
        .join('')
        .trim();
      if (text) return text;
    }
  }
  if (typeof json.output_text === 'string' && json.output_text.trim()) return json.output_text;
  if (typeof json.content === 'string' && json.content.trim()) return json.content;
  if (typeof json.text === 'string' && json.text.trim()) return json.text;

  if (Array.isArray(json.output)) {
    const text = json.output
      .flatMap((item) => (Array.isArray(item?.content) ? item.content : []))
      .map((p) => p?.text ?? '')
      .join('')
      .trim();
    if (text) return text;
  }
  return null;
}

/** 从网关响应里提取图片，兼容多种返回形态 */
/** 归一化模型列表（/models 的各种返回结构） */
function normalizeModelList(json) {
  const raw = Array.isArray(json) ? json : json?.data ?? json?.models ?? [];
  return (Array.isArray(raw) ? raw : [])
    .map((m) => {
      if (typeof m === 'string') return { id: m, owned_by: null, kind: null, outputs: [], inputs: [] };
      if (!m || typeof m !== 'object') return null;
      const id = m.id ?? m.name ?? m.model;
      if (!id) return null;
      const outputs = m.modalities?.output ?? m.output_modalities ?? [];
      const inputs = m.modalities?.input ?? m.input_modalities ?? [];
      const outArr = Array.isArray(outputs) ? outputs : [];
      const inArr = Array.isArray(inputs) ? inputs : [];
      const kind =
        m.kind ?? (outArr.includes('image') ? 'image' : outArr.includes('video') ? 'video' : m.type ?? null);
      return {
        id,
        owned_by: m.owned_by ?? m.ownedBy ?? m.provider ?? null,
        kind,
        outputs: outArr,
        inputs: inArr,
      };
    })
    .filter(Boolean);
}

export function normalizeImages(json) {
  const out = [];
  const seen = new Set();

  const add = (item) => {
    if (!item) return;
    if (typeof item === 'string') {
      if (/^(https?:\/\/|data:image\/)/i.test(item)) {
        if (!seen.has(item)) {
          seen.add(item);
          out.push({ url: item });
        }
      } else if (item.length > 256) {
        if (!seen.has(item)) {
          seen.add(item);
          out.push({ b64: item });
        }
      }
      return;
    }
    if (typeof item !== 'object') return;
    const url = item.url ?? item.image_url ?? item.imageUrl ?? item.src;
    const b64 =
      item.b64_json ?? item.base64 ?? item.b64 ?? item.image_base64 ?? item.imageBase64 ?? item.data;
    if (typeof url === 'string' && url) {
      if (!seen.has(url)) {
        seen.add(url);
        out.push({ url });
      }
      return;
    }
    if (typeof b64 === 'string' && b64) {
      if (!seen.has(b64)) {
        seen.add(b64);
        // Ark / 部分网关会带 mime_type，别一律当 png
        out.push({ b64, mime: item.mime_type ?? item.mime ?? null });
      }
    }
  };

  const roots = [
    json?.data,
    json?.images,
    json?.output,
    json?.result,
    json?.results,
    json?.artifacts,
    json?.choices?.[0]?.message?.images,
  ];

  for (const root of roots) {
    if (Array.isArray(root)) root.forEach(add);
    else if (root && typeof root === 'object') {
      if (Array.isArray(root.images)) root.images.forEach(add);
      else if (Array.isArray(root.data)) root.data.forEach(add);
      else add(root);
    } else if (typeof root === 'string') add(root);
  }

  return out.map((item, index) => ({
    index,
    url: item.url ?? null,
    b64: item.b64 ?? null,
    mime: item.url?.startsWith('data:') ? /^data:([^;]+)/.exec(item.url)?.[1] ?? null : item.b64 ? 'image/png' : null,
  }));
}

/** 尺寸字符串：按接入配置决定用 1365x1024 还是 2K */
export function formatSize(size, provider) {
  if (provider?.sizeFormat === 'label' && size?.resolution) return String(size.resolution);
  return `${size.width}x${size.height}`;
}

/** 判断是不是「参数/能力不支持」类错误——只有这类才值得换一种发法重试 */
export function isCapabilityError(err) {
  if (!err || typeof err !== 'object') return false;
  const status = err.upstreamStatus ?? err.status;
  const msg = `${err.message ?? ''} ${typeof err.detail === 'string' ? err.detail : ''}`;

  // 模型名错、鉴权、限流、超时都不该靠换参数解决
  if (
    /model[^.]{0,40}(not found|does not exist|不存在|无效|invalid)|knows no model|no such model|unknown model|模型不存在/i.test(
      msg,
    )
  )
    return false;
  if (
    [
      'UPSTREAM_UNAUTHORIZED',
      'UPSTREAM_MODEL_NOT_FOUND',
      'RATE_LIMITED',
      'UPSTREAM_TIMEOUT',
      'UPSTREAM_UNREACHABLE',
    ].includes(err.code)
  ) {
    return false;
  }

  const capabilityStatus = [400, 404, 405, 415, 422, 501].includes(status);
  const hint = /mask|蒙版|unsupported|not support|不支持|invalid[_ ]?(parameter|request|field)|unknown (field|parameter)|unexpected|extra fields/i.test(
    msg,
  );
  return capabilityStatus || hint;
}

export function createGateway({ provider, log }) {
  const p = provider;
  const configured = Boolean(p?.baseUrl);

  function buildHeaders(extra = {}) {
    const headers = { Accept: 'application/json', ...(p.headers ?? {}), ...extra };
    if (p.apiKey) {
      headers[p.authHeader || 'Authorization'] = p.authScheme ? `${p.authScheme} ${p.apiKey}` : p.apiKey;
    }
    return headers;
  }

  /**
   * 拼接 Base URL 与接口路径，并消除重复前缀。
   * 常见误填：Base 写成 https://host/v1，而路径也是 /v1/models →
   * 直接相加会变成 /v1/v1/models（404）。这里检测到重复段就自动去重。
   */
  function resolveUrl(pathname) {
    if (/^https?:\/\//i.test(pathname)) return pathname;
    const path = pathname.startsWith('/') ? pathname : `/${pathname}`;
    let base = p.baseUrl.replace(/\/+$/, '');

    try {
      const basePath = new URL(base).pathname.replace(/\/+$/, '');
      if (basePath && basePath !== '/' && path.toLowerCase().startsWith(`${basePath.toLowerCase()}/`)) {
        base = base.slice(0, -basePath.length);
      }
    } catch {
      /* base 不是合法 URL 时按原样拼接，交给 fetch 报错 */
    }

    return `${base}${path}`;
  }

  async function send(pathname, { method = 'POST', body, form, timeoutMs, retries = 0, tag = 'gateway' }) {
    if (!configured) throw E.notConfigured('接入配置不完整（缺少 Base URL）');

    const url = resolveUrl(pathname);
    const totalAttempts = Math.max(1, retries + 1);
    let lastError;

    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      const startedAt = Date.now();
      try {
        const headers = buildHeaders(form ? {} : body !== undefined ? { 'Content-Type': 'application/json' } : {});
        const res = await fetchWithTimeout(
          url,
          { method, headers, body: form ?? (body !== undefined ? JSON.stringify(body) : undefined) },
          timeoutMs,
        );
        const { json, text } = await readJsonSafe(res);
        log.info('gateway.response', {
          tag,
          attempt,
          status: res.status,
          ms: Date.now() - startedAt,
          bytes: text.length,
          provider: p.id,
        });

        if (!res.ok) throw mapUpstreamError(res.status, json, text);
        if (json === null) {
          throw E.upstream('返回了非 JSON 响应，请确认路径指向的是 API 而不是网页', {
            detail: truncate(text, 200),
            upstreamStatus: res.status,
          });
        }
        return { json, status: res.status };
      } catch (err) {
        const appErr = asAppError(err);
        lastError = appErr;
        log.warn('gateway.attempt_failed', {
          tag,
          attempt,
          code: appErr.code,
          status: appErr.upstreamStatus,
          retryable: appErr.retryable,
          provider: p.id,
        });
        if (!appErr.retryable || attempt >= totalAttempts) break;
        await sleep(300 * attempt);
      }
    }
    throw lastError ?? E.upstream();
  }

  return {
    id: p.id,
    name: p.name,
    configured,
    supportsMask: Boolean(p.supportsMask),
    imageMode: p.imageMode,
    sizeFormat: p.sizeFormat,
    baseUrl: p.baseUrl,

    async chat({ model, messages, temperature, maxTokens, extra }) {
      const body = {
        model,
        messages,
        ...(temperature !== undefined ? { temperature } : {}),
        ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
        ...(extra ?? {}),
      };
      const { json, status } = await send(p.paths.chat, {
        body,
        timeoutMs: Math.min(p.timeoutMs, 120000),
        retries: 2,
        tag: 'chat',
      });
      const content = normalizeChatContent(json);
      if (content === null) {
        throw E.upstream('响应中未找到文本内容', {
          detail: truncate(JSON.stringify(json), 300),
          upstreamStatus: status,
        });
      }
      return {
        content,
        model: json?.model ?? model,
        usage: json?.usage ?? null,
        finish_reason: json?.choices?.[0]?.finish_reason ?? null,
      };
    },

    /**
     * 图片生成 / 扩图 / 多参考图生成。
     * imageMode=edits      → 走 imageEdit 路径，multipart 带 image(+mask)
     * imageMode=generations→ 走 imageGenerate 路径，图片作为参考字段（json 时是 dataURL）
     *
     * images：额外的参考图（不含主图 image）。多张时：
     *   JSON      → 合并成一个数组传给 imageField（Ark Seedream / Magpie edits 都认）
     *   multipart → 多张用 `image[]`（可用 multiImageField 覆盖），单张仍是 image
     */
    async generateImage({ model, prompt, image, images: extraImages, mask, n, size, extra }) {
      const sizeStr = formatSize(size, p);
      const extraFields = { ...p.extraImageFields, ...(extra ?? {}) };
      const allImages = [...(image ? [image] : []), ...(extraImages ?? [])];
      const withImage = allImages.length > 0;
      const multiField = p.multiImageField || `${p.imageField}[]`;
      const wantMask = Boolean(mask) && Boolean(p.supportsMask);
      const editPath = p.paths.imageEdit;
      const genPath = p.paths.imageGenerate;

      const buildRequest = (useMask, endpoint) => {
        // generations 端点一律用 JSON（OpenAI 规范）；multipart 只对 edits 有意义
        const asJson = p.transport === 'json' || endpoint === genPath;
        if (!asJson) {
          const form = new FormData();
          form.append('model', model);
          form.append('prompt', prompt);
          form.append('size', sizeStr);
          if (p.sendN) form.append('n', String(n));
          if (p.responseFormat) form.append('response_format', p.responseFormat);
          if (withImage) {
            if (allImages.length === 1) {
              const only = allImages[0];
              form.append(p.imageField, new Blob([only.buffer], { type: only.mime }), only.filename);
            } else {
              for (const img of allImages) {
                form.append(multiField, new Blob([img.buffer], { type: img.mime }), img.filename);
              }
            }
          }
          if (useMask) {
            form.append(p.maskField, new Blob([mask.buffer], { type: mask.mime }), mask.filename);
          }
          for (const [k, v] of Object.entries(extraFields)) {
            form.append(k, typeof v === 'string' ? v : String(v));
          }
          return { form };
        }
        const body = {
          model,
          prompt,
          size: sizeStr,
          ...(p.sendN ? { n } : {}),
          ...(p.responseFormat ? { response_format: p.responseFormat } : {}),
          ...(withImage
            ? {
                [p.imageField]:
                  allImages.length === 1 ? allImages[0].toDataUrl() : allImages.map((img) => img.toDataUrl()),
              }
            : {}),
          ...(useMask ? { [p.maskField]: mask.toDataUrl() } : {}),
          ...extraFields,
        };
        return { body };
      };

      // 尝试顺序：按配置 → 去掉 mask → 换 generations
      const primary = withImage && p.imageMode === 'edits' ? editPath : genPath;
      const planned = [];
      if (wantMask) planned.push({ useMask: true, endpoint: primary, label: 'mask' });
      if (withImage && p.imageMode === 'edits') planned.push({ useMask: false, endpoint: editPath, label: 'edits' });
      planned.push({ useMask: false, endpoint: genPath, label: 'generations' });

      const seen = new Set();
      const queue = planned.filter((a) => {
        const key = `${a.endpoint}|${a.useMask}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      let result = null;
      let used = queue[0];
      let lastError = null;

      for (let i = 0; i < queue.length; i += 1) {
        const attempt = queue[i];
        try {
          result = await send(attempt.endpoint, {
            ...buildRequest(attempt.useMask, attempt.endpoint),
            timeoutMs: p.timeoutMs,
            retries: 0,
            tag: attempt.useMask ? 'image.mask' : `image.${attempt.label}`,
          });
          used = attempt;
          break;
        } catch (err) {
          lastError = err;
          const canRetry = isCapabilityError(err) && i < queue.length - 1;
          log.warn('image.attempt_rejected', {
            provider: p.id,
            attempt: attempt.label,
            code: err.code,
            status: err.upstreamStatus,
            will_retry: canRetry,
          });
          if (!canRetry) throw err;
        }
      }

      if (!result) throw lastError ?? E.upstream();

      const images = normalizeImages(result.json);
      if (!images.length) {
        throw E.upstream('未返回任何图片', {
          detail: truncate(JSON.stringify(result.json), 300),
          upstreamStatus: result.status,
        });
      }

      const first = result.json?.data?.[0] ?? {};
      const downgraded = used !== queue[0];

      return {
        images,
        model: result.json?.model ?? model,
        revised_prompt: first.revised_prompt ?? result.json?.revised_prompt ?? null,
        gateway_status: result.status,
        image_count: allImages.length,
        used_mask: used.useMask,
        endpoint: used.endpoint,
        size_sent: sizeStr,
        auto_downgraded: downgraded,
        downgrade_reason: downgraded ? (lastError?.message ?? null) : null,
        suggest: downgraded
          ? { supportsMask: false, imageMode: used.endpoint === genPath ? 'generations' : p.imageMode }
          : null,
      };
    },

    /**
     * 拉模型列表。
     *
     * 关键：Magpie 这类号池网关的 /v1/models 默认只返回聊天模型，
     * 图像模型要带 ?kind=image 才会出现（Magpie >= 0.1.2845）。
     * 所以先试 kind=image，拿到就用它；拿不到再退回完整列表。
     */
    async listModels({ timeoutMs = 8000 } = {}) {
      const withQuery = (path, q) => {
        const sep = path.includes('?') ? '&' : '?';
        return path.includes(`${q}=`) ? path : `${path}${sep}${q}`;
      };

      // ① 先要图像模型（Magpie / new-api 类都认这个参数，不认就返回同样的列表）
      let scoped = false;
      let models = [];
      try {
        models = normalizeModelList(
          (await send(withQuery(p.paths.models, 'kind=image'), {
            method: 'GET',
            timeoutMs,
            retries: 0,
            tag: 'models.image',
          })).json,
        );
        scoped = models.length > 0;
      } catch (err) {
        log.warn('models.image_failed', { provider: p.id, code: err.code ?? 'UNKNOWN' });
      }

      // ② kind=image 没结果，退回完整列表
      if (!models.length) {
        models = normalizeModelList(
          (await send(p.paths.models, { method: 'GET', timeoutMs, retries: 0, tag: 'models' })).json,
        );
      }

      return { models, scoped };
    },

    /** 完整模型列表（不带 kind=image 筛选）：找对话模型用 */
    async listAllModels({ timeoutMs = 8000, path: pathOverride } = {}) {
      const { json } = await send(pathOverride || p.paths.models, {
        method: 'GET',
        timeoutMs,
        retries: 0,
        tag: 'models.all',
      });
      return normalizeModelList(json);
    },

    async probe({ timeoutMs = 5000 } = {}) {
      if (!configured) return { reachable: false, reason: 'not_configured' };
      const startedAt = Date.now();
      try {
        const { models, scoped } = await this.listModels({ timeoutMs });
        const imageCount = models.filter((m) => m.kind === 'image').length;
        return {
          reachable: true,
          model_count: models.length,
          image_model_count: imageCount,
          image_scoped: scoped,
          latency_ms: Date.now() - startedAt,
        };
      } catch (err) {
        const appErr = asAppError(err);
        return {
          reachable: false,
          reason: appErr.code,
          message: appErr.message,
          latency_ms: Date.now() - startedAt,
        };
      }
    },
  };
}
