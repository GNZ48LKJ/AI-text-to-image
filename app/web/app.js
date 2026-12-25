/**
 * AI 扩图工作台 — 前端交互层
 *
 * 职责：
 *   1. 收集参数，按目标画幅摆放原图（可拖动 / 等比缩放），算出四周新增区域
 *   2. 生成「画布 + 蒙版」，让支持蒙版的模型只生成新增区域
 *   3. 拿到返回图后判定是整图还是局部，必要时在浏览器本地合成
 *   4. 管理「接入配置」：任意 OpenAI 兼容网关都能自己加
 */
import { planOutpaint, planFromPlace, defaultPlace, decidePlacement, describeSides } from '/shared/layout.js';

/* ============================== 状态 ============================== */
const state = {
  cfg: null,
  providers: [],
  providerId: '',
  models: [],
  modelId: '',
  ratio: '1:1',
  resolution: '1K',
  width: 1024,
  height: 1024,
  linkLocked: true,
  count: 1,
  promptEnabled: true,
  mode: 'outpaint', // 'outpaint' 扩图（画布+蒙版） | 'ref' 参考图生成（多图参考）
  image: null, // { dataUrl, name, bytes, width, height }
  srcImg: null, // HTMLImageElement 缓存
  place: null, // 画布内摆放 { x, y, width, height }
  plan: null,
  result: null, // { src, width, height, model }
  resultImg: null,
  view: 'input',
  busy: false,
  abort: null,
};

/** 参考图生成模式的状态（与扩图模式互不影响，接入/模型共用） */
const refState = {
  images: [], // [{ dataUrl, name, bytes, width, height }]
  ratio: '1:1',
  resolution: '1K',
  count: 1,
  results: [], // [{ src, width, height }]
  active: 0,
  history: [], // 服务端历史记录
  shownHistoryId: null, // 当前结果区展示的是哪条历史
  busy: false,
  loading: null,
};
const MODE_KEY = 'aio:mode';
const MAX_REF_IMAGES = 6;

const RES_BASE = { '1K': 1024, '2K': 2048, '4K': 4096 };
// 模型记忆按「接入」分开存，避免 A 接入的模型串到 B 接入
const MODEL_KEY_PREFIX = 'aio:model:';
const LEGACY_MODEL_KEY = 'aio:last-model';
const modelStoreKey = (providerId) => `${MODEL_KEY_PREFIX}${providerId || 'none'}`;

function readSavedModel(providerId) {
  try {
    return localStorage.getItem(modelStoreKey(providerId)) || '';
  } catch {
    return '';
  }
}

const GOOD_KEY_PREFIX = 'aio:good:';

function readGoodModel(providerId) {
  try {
    return localStorage.getItem(GOOD_KEY_PREFIX + (providerId || 'none')) || '';
  } catch {
    return '';
  }
}

/** 记录「这个接入实际跑通过」的模型，下次优先选它，避免默认选到没开通的 */
function saveGoodModel(providerId, modelId) {
  try {
    if (modelId) localStorage.setItem(GOOD_KEY_PREFIX + (providerId || 'none'), modelId);
  } catch {
    /* ignore */
  }
}

function saveModelFor(providerId, modelId) {
  try {
    if (modelId) localStorage.setItem(modelStoreKey(providerId), modelId);
    else localStorage.removeItem(modelStoreKey(providerId));
  } catch {
    /* 隐私模式忽略 */
  }
}
const PROVIDER_STORE_KEY = 'aio:provider';
const DEFAULT_SEEN_KEY = 'aio:default-seen';

const $ = (id) => document.getElementById(id);
const dom = {
  modelList: $('model-list'),
  modelSource: $('model-source'),
  modelManual: $('model-manual'),
  modelManualBtn: $('btn-model-manual'),
  provider: $('provider'),
  providerHint: $('provider-hint'),
  ratio: $('ratio'),
  width: $('width'),
  height: $('height'),
  link: $('btn-link'),
  planHint: $('plan-hint'),
  resolution: $('resolution'),
  count: $('count'),
  prompt: $('prompt'),
  promptCount: $('prompt-count'),
  generate: $('btn-generate'),
  stageTabs: $('stage-tabs'),
  sizePill: $('size-pill'),
  canvas: $('canvas'),
  dropzone: $('dropzone'),
  samples: $('samples'),
  preview: $('preview'),
  editor: $('editor'),
  editorTip: $('editor-tip'),
  previewTag: $('preview-tag'),
  fileInput: $('file-input'),
  banner: $('banner'),
  bannerTitle: $('banner-title'),
  bannerText: $('banner-text'),
  bannerClose: $('banner-close'),
  download: $('btn-download'),
  reset: $('btn-reset'),
  messages: $('messages'),
  clearLog: $('btn-clear-log'),
  enhance: $('btn-enhance'),
  status: $('gateway-status'),
  toasts: $('toasts'),
  docBtn: $('btn-doc'),
  docModal: $('doc-modal'),
  docClose: $('doc-close'),
  maxMb: $('max-mb'),
  // 接入配置
  providersBtn: $('btn-providers'),
  providersBtn2: $('btn-providers-2'),
  providerModal: $('provider-modal'),
  providerClose: $('provider-close'),
  providerItems: $('provider-items'),
  providerNew: $('provider-new'),
  pfName: $('pf-name'),
  pfPreset: $('pf-preset'),
  pfBase: $('pf-base'),
  pfKey: $('pf-key'),
  pfMode: $('pf-mode'),
  pfTransport: $('pf-transport'),
  pfSize: $('pf-size'),
  pfResp: $('pf-resp'),
  pfPM: $('pf-p-models'),
  pfPG: $('pf-p-generate'),
  pfPE: $('pf-p-edit'),
  pfPC: $('pf-p-chat'),
  pfMask: $('pf-mask'),
  pfN: $('pf-n'),
  pfEnabled: $('pf-enabled'),
  pfExtra: $('pf-extra'),
  pfMsg: $('pf-msg'),
  pfTest: $('pf-test'),
  pfDetect: $('pf-detect'),
  pfTextModel: $('pf-text-model'),
  pfFetchModels: $('pf-fetch-models'),
  pfModelsPanel: $('pf-models-panel'),
  pfModelsList: $('pf-models-list'),
  pfModelsCount: $('pf-models-count'),
  pfModelsHint: $('pf-models-hint'),
  pfModelsFilter: $('pf-models-filter'),
  pfModelsAll: $('pf-models-all'),
  pfModelsNone: $('pf-models-none'),
  pfDefault: $('pf-default'),
  pfDel: $('pf-del'),
  pfSave: $('pf-save'),
  // 模式切换
  modeSwitch: $('mode-switch'),
  viewOutpaint: $('view-outpaint'),
  viewRef: $('view-ref'),
  // 参考图生成模式
  refProvider: $('ref-provider'),
  refProviderHint: $('ref-provider-hint'),
  refModelList: $('ref-model-list'),
  refModelManual: $('ref-model-manual'),
  refModelManualBtn: $('btn-ref-model-manual'),
  refModelSource: $('ref-model-source'),
  refCount: $('ref-count'),
  refClear: $('ref-clear'),
  refGrid: $('ref-grid'),
  refFileInput: $('ref-file-input'),
  refPrompt: $('ref-prompt'),
  refPromptCount: $('ref-prompt-count'),
  refEnhance: $('btn-ref-enhance'),
  refRatio: $('ref-ratio'),
  refResolution: $('ref-resolution'),
  refCountSelect: $('ref-count-select'),
  refGenerate: $('ref-generate'),
  refSizePill: $('ref-size-pill'),
  refDownload: $('ref-download'),
  refBody: $('ref-body'),
  refEmpty: $('ref-empty'),
  refLoading: $('ref-loading'),
  refLoadingText: $('ref-loading-text'),
  refElapsed: $('ref-elapsed'),
  refViewer: $('ref-viewer'),
  refResultImg: $('ref-result-img'),
  refResultGrid: $('ref-result-grid'),
  refError: $('ref-error'),
  refErrorMsg: $('ref-error-msg'),
  refRetry: $('ref-retry'),
  refMeta: $('ref-meta'),
  refMessages: $('ref-messages'),
  refHistoryClear: $('ref-history-clear'),
};

let editingProviderId = null; // null = 新增

/* ============================== 小工具 ============================== */
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const nowTime = () =>
  new Date().toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });

const fmtBytes = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${Math.round(n / 1024)}KB`);
const approxBytes = (dataUrl) => Math.round(((dataUrl?.length ?? 0) * 3) / 4);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function toast(message, kind = 'info') {
  const node = document.createElement('div');
  node.className = `toast${kind === 'error' ? ' is-error' : ''}`;
  node.textContent = message;
  dom.toasts.appendChild(node);
  setTimeout(() => {
    node.style.transition = 'opacity .25s ease';
    node.style.opacity = '0';
    setTimeout(() => node.remove(), 260);
  }, 2600);
}

/** 复制文本到剪贴板：优先 navigator.clipboard，失败（非安全上下文/无权限）退回 execCommand */
async function copyText(text) {
  const value = String(text ?? '');
  if (!value.trim()) {
    toast('没有可复制的提示词', 'info');
    return false;
  }
  let ok = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      ok = true;
    }
  } catch {
    ok = false;
  }
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, value.length);
      ok = document.execCommand('copy');
      ta.remove();
    } catch {
      ok = false;
    }
  }
  if (!ok) {
    toast('复制失败：当前环境不允许访问剪贴板', 'error');
    return false;
  }
  toast('已复制提示词');
  return true;
}

/** 复制并在按钮上给「已复制 ✓」反馈（1.4 秒后复原） */
async function copyWithFeedback(btn, text) {
  const done = await copyText(text);
  if (!done) return;
  const label = btn.dataset.label || btn.textContent;
  btn.dataset.label = label;
  btn.textContent = '已复制 ✓';
  btn.classList.add('is-done');
  clearTimeout(btn._copyTimer);
  btn._copyTimer = setTimeout(() => {
    btn.textContent = label;
    btn.classList.remove('is-done');
  }, 1400);
}

function setBanner(kind, title, html) {
  if (!title) {
    dom.banner.hidden = true;
    return;
  }
  dom.banner.hidden = false;
  dom.banner.classList.toggle('is-error', kind === 'error');
  dom.bannerTitle.textContent = title;
  dom.bannerText.innerHTML = html;
}

function loadImageEl(src, { cors = false } = {}) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (cors && /^https?:/i.test(src)) img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('图片加载失败'));
    img.src = src;
  });
}

/** 跨域 URL 的结果图：优先按 CORS 加载以便本地合成，失败则只能直接展示 */
async function loadForCompose(src) {
  if (!/^https?:/i.test(src)) return { el: await loadImageEl(src), tainted: false };
  try {
    return { el: await loadImageEl(src, { cors: true }), tainted: false };
  } catch {
    return { el: await loadImageEl(src), tainted: true };
  }
}

function activeProvider() {
  return state.providers.find((p) => p.id === state.providerId) ?? state.providers[0] ?? null;
}

/* ============================== API ============================== */
class ApiError extends Error {
  constructor(payload, status) {
    super(payload?.message || `请求失败（HTTP ${status}）`);
    this.code = payload?.code || 'UNKNOWN';
    this.detail = payload?.detail;
    this.status = status;
    this.retryable = Boolean(payload?.retryable);
  }

  get detailText() {
    if (!this.detail) return '';
    if (Array.isArray(this.detail)) return this.detail.map((d) => d?.message ?? String(d)).join('；');
    if (typeof this.detail === 'object') return this.detail.message ?? JSON.stringify(this.detail);
    return String(this.detail);
  }
}

async function api(path, { method = 'GET', body, signal } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });

  let payload = null;
  try {
    payload = await res.json();
  } catch {
    throw new ApiError({ code: 'BAD_RESPONSE', message: '服务返回了非 JSON 响应' }, res.status);
  }

  if (!res.ok || payload?.ok === false) throw new ApiError(payload?.error ?? payload, res.status);
  return payload;
}

/* ============================== 尺寸与布局 ============================== */
function computeSize() {
  if (state.ratio === 'custom') return { width: state.width, height: state.height };

  const preset = state.cfg?.options?.ratios?.find((r) => r.key === state.ratio) ?? { w: 1, h: 1 };
  const base = RES_BASE[state.resolution] ?? 1024;
  let width;
  let height;
  if (preset.w >= preset.h) {
    height = base;
    width = Math.round((base * preset.w) / preset.h);
  } else {
    width = base;
    height = Math.round((base * preset.h) / preset.w);
  }
  return { width, height };
}

function applyComputedSize() {
  if (state.ratio === 'custom') {
    updateRefSizePill();
    return;
  }
  const { width, height } = computeSize();
  state.width = width;
  state.height = height;
  dom.width.value = width;
  dom.height.value = height;
  updateSizePill();
  updateRefSizePill();
}

function updateSizePill() {
  const s = refSize();
  dom.sizePill.textContent = `${s.width} × ${s.height}`;
}

/** 画布（图生图）画幅变化时回到默认摆放（contain 居中） */
function resetPlace() {
  updateSizePill();
  const canvas = refSize();
  if (!state.image) {
    state.place = null;
    state.plan = null;
    dom.planHint.textContent = '上传图片后显示新增区域';
    dom.planHint.classList.remove('is-warn');
    drawEditor();
    return;
  }
  state.place = defaultPlace({ canvas, srcW: state.image.width, srcH: state.image.height });
  syncEditorSize();
  recomputePlan();
}

function recomputePlan() {
  const canvas = refSize();
  if (!state.image || !state.place) return;
  state.plan = planFromPlace({
    canvas,
    place: state.place,
    srcW: state.image.width,
    srcH: state.image.height,
  });

  const p = state.plan;
  if (!p.needsExpansion) {
    dom.planHint.textContent = `比例一致，无需扩图（原图铺满 ${canvas.width}×${canvas.height}）`;
    dom.planHint.classList.remove('is-warn');
  } else {
    dom.planHint.innerHTML =
      `<b>${esc(describeSides(p.sides))}</b> · 画布 ${canvas.width}×${canvas.height} · 原图 ${p.draw.width}×${p.draw.height}`;
    dom.planHint.classList.remove('is-warn');
  }
  updateEditorTip();
  drawEditor();
}

function updateEditorTip() {
  const p = activeProvider();
  const maskable = p?.supportsMask !== false;
  if (state.view === 'result') {
    dom.editorTip.textContent = '结果视图';
    return;
  }
  dom.editorTip.textContent = maskable
    ? '拖动移动 · 滚轮缩放 · 双击复位'
    : '当前接入由模型整图扩图，拖动只影响预览构图';
}

/* ============================== 画布编辑器 ============================== */
const editor = { drag: null, start: null, place0: null };

function syncEditorSize() {
  const { width, height } = refSize();
  const box = dom.canvas.getBoundingClientRect();
  const availW = Math.max(120, box.width - 56);
  const availH = Math.max(120, box.height - 56);
  const disp = Math.min(availW / width, availH / height);
  const dw = Math.max(60, Math.round(width * disp));
  const dh = Math.max(60, Math.round(height * disp));
  const dpr = Math.min(2, window.devicePixelRatio || 1);

  dom.editor.style.width = `${dw}px`;
  dom.editor.style.height = `${dh}px`;
  const pixelWidth = Math.round(dw * dpr);
  const pixelHeight = Math.round(dh * dpr);
  if (dom.editor.width !== pixelWidth) dom.editor.width = pixelWidth;
  if (dom.editor.height !== pixelHeight) dom.editor.height = pixelHeight;
}

function drawEditor() {
  if (dom.preview.hidden) return;
  const c = dom.editor;
  const ctx = c.getContext('2d');
  const { width, height } = refSize();

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, c.width, c.height);

  if (state.view === 'result' && state.resultImg) {
    const iw = state.resultImg.naturalWidth || state.result?.width || c.width;
    const ih = state.resultImg.naturalHeight || state.result?.height || c.height;
    const s = Math.min(c.width / iw, c.height / ih);
    const dw = iw * s;
    const dh = ih * s;
    ctx.drawImage(state.resultImg, (c.width - dw) / 2, (c.height - dh) / 2, dw, dh);
    return;
  }

  if (!state.srcImg || !state.place) return;
  const p = state.place;
  const scaleX = c.width / width;
  const scaleY = c.height / height;
  const x = p.x * scaleX;
  const y = p.y * scaleY;
  const w = p.width * scaleX;
  const h = p.height * scaleY;
  ctx.drawImage(state.srcImg, x, y, w, h);
  const dpr = c.width / parseFloat(dom.editor.style.width || c.width);

  ctx.save();
  ctx.strokeStyle = 'rgba(91,75,245,.9)';
  ctx.lineWidth = 2 * dpr;
  ctx.setLineDash([7 * dpr, 5 * dpr]);
  ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);
  ctx.setLineDash([]);

  const hs = 11 * dpr;
  ctx.fillStyle = '#5b4bf5';
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 2 * dpr;
  ctx.beginPath();
  ctx.rect(x + w - hs / 2, y + h - hs / 2, hs, hs);
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

function pointerToCanvas(e) {
  const r = dom.editor.getBoundingClientRect();
  const { width, height } = refSize();
  return {
    x: ((e.clientX - r.left) / r.width) * width,
    y: ((e.clientY - r.top) / r.height) * height,
  };
}

function hitTest(pt) {
  if (!state.place) return null;
  const p = state.place;
  const tol = 18;
  if (Math.abs(pt.x - (p.x + p.width)) < tol && Math.abs(pt.y - (p.y + p.height)) < tol) return 'resize';
  if (pt.x >= p.x && pt.x <= p.x + p.width && pt.y >= p.y && pt.y <= p.y + p.height) return 'move';
  return null;
}

function bindEditor() {
  dom.editor.addEventListener('pointerdown', (e) => {
    if (state.view !== 'input' || !state.image || !state.place) return;
    const pt = pointerToCanvas(e);
    const mode = hitTest(pt);
    if (!mode) return;
    editor.drag = mode;
    editor.start = pt;
    editor.place0 = { ...state.place };
    dom.editor.classList.add('is-dragging');
    dom.editor.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  dom.editor.addEventListener('pointermove', (e) => {
    if (state.view !== 'input' || !state.image) return;
    const pt = pointerToCanvas(e);
    if (!editor.drag) {
      const hit = hitTest(pt);
      dom.editor.style.cursor = hit === 'resize' ? 'nwse-resize' : hit === 'move' ? 'grab' : 'default';
      return;
    }
    const canvas = refSize();
    const p0 = editor.place0;
    const aspect = state.image.width / state.image.height;

    if (editor.drag === 'move') {
      const dx = pt.x - editor.start.x;
      const dy = pt.y - editor.start.y;
      state.place = {
        ...p0,
        x: Math.round(clamp(p0.x + dx, 0, canvas.width - p0.width)),
        y: Math.round(clamp(p0.y + dy, 0, canvas.height - p0.height)),
      };
    } else {
      const maxW = Math.min(canvas.width - p0.x, canvas.height - p0.y);
      let w = clamp(pt.x - p0.x, 64, maxW);
      let h = w / aspect;
      if (h > canvas.height - p0.y) {
        h = canvas.height - p0.y;
        w = h * aspect;
      }
      state.place = { x: p0.x, y: p0.y, width: Math.round(w), height: Math.round(h) };
    }
    recomputePlan();
    e.preventDefault();
  });

  const end = (e) => {
    if (!editor.drag) return;
    editor.drag = null;
    dom.editor.classList.remove('is-dragging');
    try {
      dom.editor.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };
  dom.editor.addEventListener('pointerup', end);
  dom.editor.addEventListener('pointercancel', end);

  dom.editor.addEventListener(
    'wheel',
    (e) => {
      if (state.view !== 'input' || !state.image || !state.place) return;
      e.preventDefault();
      const canvas = refSize();
      const pt = pointerToCanvas(e);
      const p = state.place;
      const aspect = state.image.width / state.image.height;
      const factor = e.deltaY < 0 ? 1.08 : 1 / 1.08;

      const maxW = Math.min(canvas.width, canvas.height * aspect);
      let w = clamp(p.width * factor, 64, maxW);
      let h = w / aspect;

      // 以指针为锚点缩放
      const ratioX = (pt.x - p.x) / p.width;
      const ratioY = (pt.y - p.y) / p.height;
      let x = pt.x - w * ratioX;
      let y = pt.y - h * ratioY;
      x = clamp(x, 0, canvas.width - w);
      y = clamp(y, 0, canvas.height - h);

      state.place = { x: Math.round(x), y: Math.round(y), width: Math.round(w), height: Math.round(h) };
      recomputePlan();
    },
    { passive: false },
  );

  dom.editor.addEventListener('dblclick', () => {
    if (state.view !== 'input' || !state.image) return;
    resetPlace();
  });

  window.addEventListener('resize', () => {
    if (dom.preview.hidden || state.mode !== 'ref') return;
    syncEditorSize();
    drawEditor();
  });
}

/* ============================== 模型 ============================== */
function imageModels() {
  // 接入里勾过「只用这几个」：按勾选顺序显示，网关没标 kind=image 也照样显示
  const allowed = activeProvider()?.enabledModels;
  if (Array.isArray(allowed) && allowed.length) {
    return allowed.map(
      (id) => state.models.find((m) => m.id === id) ?? { id, owned_by: '接入勾选', kind: 'image', inputs: ['image'] },
    );
  }

  const marked = state.models.filter((m) => m.kind === 'image');
  return marked.length ? [...marked] : [...state.models];
}

/**
 * 列表里挑一个默认模型：
 * ① 这个接入上次真正跑通过的那个
 * ② 支持「图生图」的（扩图必须吃图）
 * ③ 名字里没有 flash / lite / mini 的（通常能力更全）
 */
function pickDefaultModel(list) {
  const good = readGoodModel(state.providerId);
  if (good && list.some((m) => m.id === good)) return good;

  // 勾选过模型就按勾选顺序来（用户排在前面的就是想先用的）
  const allowed = activeProvider()?.enabledModels ?? [];
  if (allowed.length) {
    const first = allowed.find((id) => list.some((m) => m.id === id));
    if (first) return first;
  }

  // 接入配置里指定的优先模型（图像模型里常混着没开通的，先给个验证过能用的）
  const pref = activeProvider()?.preferredModel;
  if (pref && list.some((m) => m.id === pref)) return pref;

  const imgIn = list.filter((m) => (m.inputs || []).includes('image'));
  const pool = imgIn.length ? imgIn : list;
  const solid = pool.filter((m) => !/flash|lite|mini/i.test(m.id));
  return (solid[0] || pool[0] || list[0])?.id ?? '';
}

function renderModels() {
  const list = imageModels();

  // 有图像模型时收起「手动填 ID」，把垂直空间让给参数
  const hasImage = state.models.some((m) => m.kind === 'image');
  const restrictByPicked = (activeProvider()?.enabledModels ?? []).length > 0;
  if (state.modelId && !list.some((m) => m.id === state.modelId) && !restrictByPicked) {
    list.unshift({ id: state.modelId, owned_by: '手动指定', kind: 'image' });
  }

  // 扩图模式与参考图生成模式各有一个模型列表，渲染同一份数据
  const targets = [
    { list: dom.modelList, manual: dom.modelManual, autoScroll: true },
    { list: dom.refModelList, manual: dom.refModelManual, autoScroll: false },
  ];

  for (const t of targets) {
    if (!t.list) continue;
    t.list.innerHTML = '';
    if (t.manual) t.manual.closest('.model-manual').hidden = hasImage;

    if (!list.length) {
      t.list.innerHTML = '<p class="hint">该接入没有返回模型，可手动填 ID。</p>';
      continue;
    }

    list.forEach((m) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `model-item${m.id === state.modelId ? ' is-active' : ''}`;
      btn.dataset.id = m.id;
      // 「供应商/模型」拆两行显示，避免长 id 被截断看不出是什么模型
      const slash = m.id.indexOf('/');
      const shortName = slash > 0 ? m.id.slice(slash + 1) : m.id;
      const vendor = slash > 0 ? m.id.slice(0, slash) : (m.owned_by ?? 'gateway');
      // 只用 IMG 标记：网关的 modalities 元数据不可靠（不少能图生图的模型被标成 text）
      const capBadge = m.kind === 'image' ? '<span class="model-kind is-edit">IMG</span>' : '';
      btn.innerHTML = `
        <span class="model-icon">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none">
            <path d="M12 3l7 4v10l-7 4-7-4V7l7-4z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>
            <path d="M12 12l7-4M12 12v9M12 12L5 8" stroke="currentColor" stroke-width="1.3"/>
          </svg>
        </span>
        <span class="model-text">
          <span class="model-name" title="${esc(m.id)}">${esc(shortName)}${capBadge}</span>
          <span class="model-meta">${esc(vendor)}</span>
        </span>
        <svg class="model-check" viewBox="0 0 24 24" width="15" height="15" fill="none">
          <path d="M5 12.5l4.5 4.5L19 7.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>`;
      btn.addEventListener('click', () => {
        state.modelId = m.id;
        saveModelFor(state.providerId, m.id);
        renderModels();
      });
      t.list.appendChild(btn);

      // 列表可滚动：按整行对齐滚动，避免选中项贴着边缘、上一项露半截
      if (t.autoScroll && m.id === state.modelId) {
        requestAnimationFrame(() => {
          const row = btn.offsetHeight + 8;
          const idx = list.findIndex((x) => x.id === m.id);
          const max = t.list.scrollHeight - t.list.clientHeight;
          t.list.scrollTop = Math.max(0, Math.min(idx * row, max));
        });
      }
    });
  }
}

function useManualModelFrom(inputEl) {
  const id = inputEl.value.trim();
  if (!id) {
    toast('请填写模型 ID', 'error');
    return;
  }
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._:/@+-]{0,119}$/u.test(id)) {
    toast('模型 ID 含非法字符', 'error');
    return;
  }
  state.modelId = id;
  if (!state.models.some((m) => m.id === id)) state.models.push({ id, owned_by: '手动指定', kind: 'image' });
  saveModelFor(state.providerId, id);
  renderModels();
  toast(`已选择模型 ${id}`);
}

function useManualModel() {
  useManualModelFrom(dom.modelManual);
}

/* ============================== 接入配置 ============================== */
function renderProviderSelect() {
  const options = state.providers
    .map((p) => `<option value="${esc(p.id)}">${esc(p.name)}${p.has_key ? '' : '（无 Key）'}</option>`)
    .join('');
  dom.provider.innerHTML = options;
  if (state.providerId) dom.provider.value = state.providerId;
  if (dom.refProvider) {
    dom.refProvider.innerHTML = options;
    if (state.providerId) dom.refProvider.value = state.providerId;
  }

  const p = activeProvider();
  const hintEls = [dom.providerHint, dom.refProviderHint].filter(Boolean);
  if (!p) {
    for (const el of hintEls) {
      el.textContent = '还没有接入配置，点右上角「接入配置」添加';
      el.classList.add('is-warn');
    }
    return;
  }
  const mode = p.imageMode === 'edits' ? 'edits 局部重绘' : 'generations 整图';
  const text = `${p.baseUrl} · ${mode}${p.supportsMask ? ' · 支持蒙版' : ''}`;
  for (const el of hintEls) {
    el.classList.remove('is-warn');
    el.textContent = text;
    el.title = p.baseUrl;
  }
}

function setModelSource(text, isWarn = false, title = '') {
  for (const el of [dom.modelSource, dom.refModelSource].filter(Boolean)) {
    el.textContent = text;
    el.classList.toggle('is-warn', isWarn);
    el.title = title;
  }
}

async function loadModels() {
  if (!state.providerId) {
    state.models = [];
    renderModels();
    return;
  }
  try {
    const res = await api(`/api/v1/models?provider=${encodeURIComponent(state.providerId)}`);
    state.models = res.data.models ?? [];

    // 接入里预设的模型（如方舟接入点 ep-xxx）不在网关的模型列表里，也要能选到；
    // 但网关已经返回了可用的图像模型时，不再注入预设，避免过期模型一直挂在列表里。
    const prefModel = activeProvider()?.preferredModel;
    const hasImageKind = state.models.some((m) => m.kind === 'image');
    if (prefModel && !state.models.some((m) => m.id === prefModel) && !hasImageKind) {
      state.models.unshift({ id: prefModel, owned_by: '接入预设', kind: 'image', inputs: ['image'] });
    }

    const list = imageModels();
    const hasImageKindNow = state.models.some((m) => m.kind === 'image');

    // 只使用「当前接入」自己记住的模型，绝不跨接入兜底
    const saved = readSavedModel(state.providerId);
    const savedInList = Boolean(saved) && state.models.some((m) => m.id === saved);

    // 用过滤后的 list 判断：勾选白名单里没有它就该换，不能只看网关有没有返回
    if (!state.modelId || !list.some((m) => m.id === state.modelId)) {
      state.modelId = '';
      if (savedInList) {
        state.modelId = saved;
      } else if (hasImageKindNow && list.length) {
        // 网关给了图像模型：以它为准，丢掉过期的记忆（比如以前手填的接入点 ID）
        state.modelId = pickDefaultModel(list);
        if (saved && saved !== state.modelId) saveModelFor(state.providerId, state.modelId);
      } else if (saved) {
        // 列表里没有图像模型（多为中转没授权）：保留手填的 ID
        state.modelId = saved;
        state.models.push({ id: saved, owned_by: '手动指定', kind: 'image', inputs: ['image'] });
      } else if (list.length) {
        state.modelId = list[0].id;
      }
    }

    if (res.data.source === 'gateway') {
      const imgCount = state.models.filter((m) => m.kind === 'image').length;
      const picked = activeProvider()?.enabledModels ?? [];
      const presetOnly = prefModel && imgCount === 1 && state.models[0].id === prefModel;
      const sourceText = !state.models.length && !picked.length
        ? '该接入没有返回模型：可能在网关侧没给这个令牌授权模型，或需要手动填 ID'
        : picked.length
          ? `已勾选 ${picked.length} 个模型 · 接入配置里可改`
          : imgCount && !presetOnly
            ? `来自该接入 · ${imgCount} 个图像模型${res.data.scoped ? '（已按图像能力筛选）' : ''}`
            : presetOnly
              ? '接入预设的模型'
              : `来自该接入 · ${state.models.length} 个模型，没有图像模型`;
      setModelSource(
        sourceText,
        imgCount === 0,
        presetOnly ? '这个模型填在接入配置的「模型」里，网关的模型清单通常不含它（方舟接入点 ep-xxx 就是这种情况）' : '',
      );
    } else {
      setModelSource(`模型列表获取失败：${res.data.warning ?? '未知原因'}`, true);
    }
  } catch (err) {
    state.models = [];
    setModelSource(`模型列表获取失败：${err.message}`, true);
  }
  renderModels();
}

async function checkGateway() {
  dom.status.className = 'status';
  dom.status.querySelector('span').textContent = '检测中…';
  if (!state.providerId) {
    dom.status.className = 'status is-warn';
    dom.status.querySelector('span').textContent = '未配置接入';
    return;
  }
  try {
    const res = await api(`/api/v1/ready?provider=${encodeURIComponent(state.providerId)}`);
    const gw = res.data.gateway;
    if (res.data.ready) {
      dom.status.className = 'status is-ok';
      dom.status.querySelector('span').textContent = `连接正常 · ${gw.latency_ms ?? 0}ms`;
    } else {
      dom.status.className = 'status is-warn';
      dom.status.querySelector('span').textContent = gw.reachable ? '连接异常' : gw.message ? '连接失败' : '连接失败';
      dom.status.title = gw.message ?? '';
    }
  } catch (err) {
    dom.status.className = 'status is-bad';
    dom.status.querySelector('span').textContent = '连接失败';
    dom.status.title = err.message;
  }
}

/* ---------- 接入配置弹窗 ---------- */
function pfMsg(text, kind = '') {
  dom.pfMsg.textContent = text;
  dom.pfMsg.className = `pf-msg${kind ? ` ${kind}` : ''}`;
}

function renderProviderItems(list, defaultId) {
  dom.providerItems.innerHTML = '';
  list.forEach((p) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `p-item${p.id === editingProviderId ? ' is-active' : ''}`;
    btn.innerHTML = `
      <div class="p-name">
        <span class="p-dot${p.enabled ? ' on' : ''}"></span>
        ${esc(p.name)}
        ${p.id === defaultId ? '<span class="p-default">默认</span>' : ''}
      </div>
      <div class="p-url">${esc(p.baseUrl)}</div>`;
    btn.addEventListener('click', () => {
      editingProviderId = p.id;
      fillProviderForm(p);
      renderProviderItems(store.providers, store.defaultId);
      pfMsg('');
    });
    dom.providerItems.appendChild(btn);
  });
}

const store = { providers: [], defaultId: null, presets: [] };

/* ===== 接入弹窗里「模型」区块：拉取 + 勾选 ===== */

const pfModels = {
  providerId: null,   // 当前编辑的接入
  pref: '',           // 接入预设的模型（网关不一定列出来）
  all: [],            // 拉到的全部模型
  selected: new Set(),// 勾中的
  declared: [],       // 保存时用的原始 enabledModels（没拉过列表就沿用它）
};

function updatePfModelsCount() {
  const total = pfModels.all.length;
  const picked = pfModels.selected.size;

  if (!total) {
    dom.pfModelsCount.textContent = pfModels.declared.length
      ? `已勾选 ${pfModels.declared.length} 个 · 左栏只显示这些`
      : '未勾选时显示网关返回的全部模型';
    return;
  }
  dom.pfModelsCount.textContent =
    picked >= total
      ? `已选全部 ${total} 个 · 左栏显示全部`
      : `已选 ${picked} / ${total} 个 · 左栏只显示勾中的`;
}

function renderPfModels() {
  const q = dom.pfModelsFilter.value.trim().toLowerCase();
  const list = pfModels.all.filter((m) => !q || m.id.toLowerCase().includes(q));

  dom.pfModelsList.innerHTML = '';
  if (!list.length) {
    dom.pfModelsList.innerHTML = `<p class="pf-models-empty">${pfModels.all.length ? '没有匹配的模型' : '网关没有返回模型列表，可直接手填模型 ID'}</p>`;
    return;
  }

  for (const m of list) {
    const row = document.createElement('label');
    row.className = 'pf-model-item';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = m.id;
    cb.checked = pfModels.selected.has(m.id);
    cb.addEventListener('change', () => {
      if (cb.checked) pfModels.selected.add(m.id);
      else pfModels.selected.delete(m.id);
      updatePfModelsCount();
    });

    const name = document.createElement('span');
    name.className = 'pf-model-name';
    name.textContent = m.id;
    name.title = m.id;

    row.append(cb, name);

    if (m.kind === 'image') {
      const badge = document.createElement('span');
      badge.className = 'pf-model-badge';
      badge.textContent = 'IMG';
      row.appendChild(badge);
    }
    dom.pfModelsList.appendChild(row);
  }
}

async function fetchPfModels() {
  if (!editingProviderId) {
    pfMsg('先保存接入配置，再点「获取模型」', 'err');
    return;
  }
  dom.pfFetchModels.disabled = true;
  pfMsg('正在读取模型列表…');
  try {
    const res = await api(`/api/v1/providers/${editingProviderId}/models`);
    const list = [...(res.data.models ?? [])];

    // 接入预设的模型（方舟的 ep-xxx）网关通常不在列表里，补进来才勾得到
    const pref = pfModels.pref;
    if (pref && !list.some((m) => m.id === pref)) {
      list.unshift({ id: pref, kind: 'image', owned_by: '接入预设' });
    }

    // 图像模型排前面：一个网关里常混着几十个聊天模型，不排一下很难找
    list.sort((a, b) => (b.kind === 'image' ? 1 : 0) - (a.kind === 'image' ? 1 : 0));

    pfModels.all = list;
    pfModels.providerId = editingProviderId;

    // 没配置过白名单 = 默认全选；配置过就按配置来
    pfModels.selected = pfModels.declared.length
      ? new Set(pfModels.declared.filter((id) => list.some((m) => m.id === id)))
      : new Set(list.map((m) => m.id));

    dom.pfModelsPanel.hidden = false;
    renderPfModels();
    pfMsg(list.length ? `读取到 ${list.length} 个模型，勾选要用的` : '网关没有返回模型', list.length ? 'ok' : 'err');
    updatePfModelsCount();
  } catch (err) {
    pfMsg(`获取模型失败：${err.message}`, 'err');
  } finally {
    dom.pfFetchModels.disabled = false;
  }
}

function fillProviderForm(p) {
  const v = p ?? {};
  dom.pfName.value = v.name ?? '';
  dom.pfBase.value = v.baseUrl ?? '';
  dom.pfKey.value = '';
  dom.pfKey.placeholder = v.has_key ? '已保存，留空不修改' : '必填（部分本地网关可留空）';
  dom.pfMode.value = v.imageMode ?? 'edits';
  dom.pfTransport.value = v.transport ?? 'multipart';
  dom.pfSize.value = v.sizeFormat ?? 'wxh';
  dom.pfResp.value = v.responseFormat ?? '';
  dom.pfPM.value = v.paths?.models ?? '/v1/models';
  dom.pfPG.value = v.paths?.imageGenerate ?? '/v1/images/generations';
  dom.pfPE.value = v.paths?.imageEdit ?? '/v1/images/edits';
  dom.pfPC.value = v.paths?.chat ?? '/v1/chat/completions';
  dom.pfMask.checked = v.supportsMask ?? true;
  dom.pfN.checked = v.sendN ?? true;
  dom.pfEnabled.checked = v.enabled ?? true;
  dom.pfExtra.value = v.extraImageFields && Object.keys(v.extraImageFields).length ? JSON.stringify(v.extraImageFields) : '';
  dom.pfDel.style.display = p?.id ? '' : 'none';
  dom.pfDefault.style.display = p?.id ? '' : 'none';
  dom.pfTest.style.display = p?.id ? '' : 'none';
  dom.pfTextModel.value = v.textModel ?? '';

  // 模型区块：换接入就重置，避免把上一家的勾选带过来
  pfModels.providerId = v.id ?? null;
  pfModels.pref = v.preferredModel ?? '';
  pfModels.all = [];
  pfModels.selected = new Set();
  pfModels.declared = Array.isArray(v.enabledModels) ? v.enabledModels : [];
  dom.pfModelsPanel.hidden = true;
  dom.pfModelsList.innerHTML = '';
  dom.pfModelsFilter.value = '';
  dom.pfFetchModels.disabled = !v.id;
  dom.pfFetchModels.title = v.id ? '从该接入读取模型列表' : '先保存接入，才能读取模型';
  updatePfModelsCount();
}

function collectProviderForm() {
  let extra = {};
  const raw = dom.pfExtra.value.trim();
  if (raw) {
    try {
      extra = JSON.parse(raw);
    } catch {
      throw new Error('额外参数不是合法 JSON');
    }
  }
  return {
    name: dom.pfName.value.trim(),
    baseUrl: dom.pfBase.value.trim(),
    apiKey: dom.pfKey.value,
    imageMode: dom.pfMode.value,
    transport: dom.pfTransport.value,
    sizeFormat: dom.pfSize.value,
    responseFormat: dom.pfResp.value,
    paths: {
      models: dom.pfPM.value.trim(),
      imageGenerate: dom.pfPG.value.trim(),
      imageEdit: dom.pfPE.value.trim(),
      chat: dom.pfPC.value.trim(),
    },
    supportsMask: dom.pfMask.checked,
    sendN: dom.pfN.checked,
    enabled: dom.pfEnabled.checked,
    extraImageFields: extra,
    enabledModels: collectEnabledModels(),
    textModel: dom.pfTextModel.value.trim(),
  };
}

/** 全选（或没拉过列表）＝空数组，表示不限制；否则存勾中的 */
function collectEnabledModels() {
  if (!pfModels.all.length) return pfModels.declared;
  if (pfModels.selected.size === 0) return [];
  if (pfModels.selected.size >= pfModels.all.length) return [];
  return [...pfModels.selected];
}

async function openProviders() {
  dom.providerModal.hidden = false;
  pfMsg('');
  dom.pfPreset.innerHTML =
    '<option value="">选择预设自动填充…</option>' +
    store.presets.map((p) => `<option value="${esc(p.key)}">${esc(p.label)}</option>`).join('');
  try {
    const res = await api('/api/v1/providers');
    store.providers = res.data.providers;
    store.defaultId = res.data.default_id;
    store.presets = res.data.presets ?? [];
    dom.pfPreset.innerHTML =
      '<option value="">选择预设自动填充…</option>' +
      store.presets.map((p) => `<option value="${esc(p.key)}">${esc(p.label)}</option>`).join('');

    const first = store.providers.find((p) => p.id === (state.providerId || store.defaultId)) ?? store.providers[0];
    editingProviderId = first?.id ?? null;
    fillProviderForm(first ?? null);
    renderProviderItems(store.providers, store.defaultId);
  } catch (err) {
    pfMsg(err.message, 'err');
  }
}

async function saveProvider() {
  let body;
  try {
    body = collectProviderForm();
  } catch (err) {
    pfMsg(err.message, 'err');
    return;
  }
  if (!body.name) return pfMsg('名称不能为空', 'err');
  if (!body.baseUrl) return pfMsg('Base URL 不能为空', 'err');

  dom.pfSave.disabled = true;
  try {
    if (editingProviderId) {
      await api(`/api/v1/providers/${editingProviderId}`, { method: 'PATCH', body });
      pfMsg('已保存', 'ok');
    } else {
      const res = await api('/api/v1/providers', { method: 'POST', body });
      editingProviderId = res.data.provider.id;
      await refreshProviders(editingProviderId);
      pfMsg('已新增，正在测试连接…', 'ok');
      await testProvider();
      return;
    }
    await refreshProviders();
  } catch (err) {
    pfMsg(err.message, 'err');
  } finally {
    dom.pfSave.disabled = false;
  }
}

async function refreshProviders(preferId) {
  const cfg = await api('/api/v1/config');
  state.cfg = cfg.data;
  state.providers = cfg.data.providers ?? [];

  const want = preferId || state.providerId;
  const exists = state.providers.some((p) => p.id === want);
  state.providerId = exists ? want : (cfg.data.active_provider?.id ?? state.providers[0]?.id ?? '');

  if (preferId) {
    state.modelId = readSavedModel(preferId);
    try {
      localStorage.setItem(PROVIDER_STORE_KEY, preferId);
    } catch {
      /* ignore */
    }
  }

  renderProviderSelect();
  renderProviderItems(store.providers, store.defaultId);
  await loadModels();
  await checkGateway();
  resetPlace();
}

async function refreshProviderCaps() {
  try {
    const cfg = await api('/api/v1/config');
    state.cfg = cfg.data;
    state.providers = cfg.data.providers ?? state.providers;
    if (!state.providers.some((p) => p.id === state.providerId)) {
      state.providerId = cfg.data.active_provider?.id ?? state.providers[0]?.id ?? '';
    }
    renderProviderSelect();
    updateEditorTip();
  } catch {
    /* 忽略：只是同步展示 */
  }
}

const confirmDialog = $('confirm-dialog');

function confirmAction(title, message, action, { info = false } = {}) {
  if (confirmDialog.open) return Promise.resolve(false);
  $('confirm-title').textContent = title;
  $('confirm-message').textContent = message;
  $('confirm-accept').textContent = action;
  confirmDialog.classList.toggle('info', info);
  confirmDialog.returnValue = 'cancel';
  confirmDialog.showModal();
  return new Promise((resolve) => {
    confirmDialog.addEventListener('close', () => resolve(confirmDialog.returnValue === 'accept'), { once: true });
  });
}

async function detectProvider() {
  if (!editingProviderId) return pfMsg('先保存接入配置，再识别能力', 'err');
  const model = state.modelId || '';
  if (!model) return pfMsg('先回左栏选择或手动填写模型 ID，再点「识别能力」', 'err');

  const target = store.providers.find((x) => x.id === editingProviderId);
  const ok = await confirmAction(
    '识别模型能力？',
    `接入：${target?.name ?? editingProviderId}\n地址：${target?.baseUrl ?? ''}\n模型：${model}\n\n将发送 1–3 次 512×512 生图请求，可能消耗少量额度。`,
    '开始识别', { info: true },
  );
  if (!ok) return;

  pfMsg('识别中…（最多 3 次请求）');
  dom.pfDetect.disabled = true;
  try {
    const res = await api(`/api/v1/providers/${editingProviderId}/detect`, { method: 'POST', body: { model } });
    const d = res.data;
    pfMsg(
      d.supports_mask
        ? `支持 mask ✓ 已按 edits 发送（${d.endpoint} · size ${d.size_sent}）`
        : `不支持 mask → 已切成 ${d.image_mode}（${d.reason ?? '对方拒绝 mask 参数'}）`,
      'ok',
    );
    await refreshProviderCaps();
    const keep = editingProviderId;
    await openProviders();
    editingProviderId = keep;
    const p = store.providers.find((x) => x.id === keep);
    if (p) fillProviderForm(p);
  } catch (err) {
    pfMsg(`识别失败：${err.message}`, 'err');
  } finally {
    dom.pfDetect.disabled = false;
  }
}

async function deleteProvider() {
  if (!editingProviderId) return;
  const name = store.providers.find((provider) => provider.id === editingProviderId)?.name ?? editingProviderId;
  if (!await confirmAction('删除接入配置？', `将删除「${name}」及其保存在本机的 API 密钥。此操作无法撤销。`, '删除接入')) return;
  try {
    await api(`/api/v1/providers/${editingProviderId}`, { method: 'DELETE' });
    editingProviderId = null;
    await openProviders();
    await refreshProviders();
  } catch (err) {
    pfMsg(err.message, 'err');
  }
}

async function testProvider() {
  if (!editingProviderId) return pfMsg('先保存再测试', 'err');
  pfMsg('测试中…');
  try {
    const res = await api(`/api/v1/providers/${editingProviderId}/test`, { method: 'POST' });
    const d = res.data;
    if (d.reachable && d.model_count > 0) {
      pfMsg(`连接成功 · ${d.model_count} 个模型 · ${d.latency_ms}ms`, 'ok');
    } else if (d.reachable) {
      pfMsg('连接成功，但模型列表为空：该令牌可能没有授权任何模型（去中转控制台勾选，或在左栏手动填模型 ID）', 'err');
    } else {
      pfMsg(`连接失败：${d.message ?? d.reason}`, 'err');
    }
  } catch (err) {
    pfMsg(err.message, 'err');
  }
}

async function setDefaultProvider() {
  if (!editingProviderId) return;
  try {
    await api(`/api/v1/providers/${editingProviderId}/default`, { method: 'POST' });
    await refreshProviders();
    await openProviders();
    pfMsg('已设为默认', 'ok');
  } catch (err) {
    pfMsg(err.message, 'err');
  }
}

/* ============================== 图片载入 ============================== */
/** 清空画布（原图 / 结果），不影响左侧其它参考图 */
function clearCanvasState() {
  state.image = null;
  state.srcImg = null;
  state.result = null;
  state.resultImg = null;
  state.place = null;
  state.plan = null;
  state.view = 'input';
  dom.reset.disabled = true;
  dom.download.disabled = true;
  setBanner(null);
  renderStage();
  resetPlace();
}

/** 把左侧某张参考图放到画布上（默认图1） */
function adoptCanvasImageFromRef(index = 0) {
  const ref = refState.images[index];
  if (!ref) {
    clearCanvasState();
    return;
  }
  loadImageEl(ref.dataUrl)
    .then((img) => {
      state.image = {
        dataUrl: ref.dataUrl,
        name: ref.name ?? 'image.png',
        bytes: ref.bytes ?? approxBytes(ref.dataUrl),
        width: img.naturalWidth,
        height: img.naturalHeight,
      };
      state.srcImg = img;
      state.result = null;
      state.resultImg = null;
      state.view = 'input';
      dom.reset.disabled = false;
      dom.download.disabled = true;
      setBanner(null);
      renderStage();
      resetPlace();
    })
    .catch(() => toast(`图片解析失败：${ref.name ?? '参考图'}`, 'error'));
}

/** 画布直接上传 / 示例图：作为「图1」同步到左侧参考图列表并上画布 */
function setImage(dataUrl, meta = {}) {
  loadImageEl(dataUrl)
    .then((img) => {
      const item = {
        dataUrl,
        name: meta.name ?? 'image.png',
        bytes: meta.bytes ?? approxBytes(dataUrl),
        width: img.naturalWidth,
        height: img.naturalHeight,
      };
      const exists = refState.images.findIndex((r) => r.dataUrl === dataUrl);
      if (exists >= 0) refState.images.splice(exists, 1);
      refState.images.unshift(item);
      if (refState.images.length > MAX_REF_IMAGES) refState.images.length = MAX_REF_IMAGES;
      renderRefGrid();

      state.image = item;
      state.srcImg = img;
      state.result = null;
      state.resultImg = null;
      state.view = 'input';
      renderStage();
      resetPlace();
      dom.reset.disabled = false;
      dom.download.disabled = true;
      setBanner(null);
    })
    .catch(() => toast('图片解析失败，请换一张试试', 'error'));
}

function handleFile(file) {
  if (!file) return;
  const maxBytes = (state.cfg?.options?.max_image_mb ?? 24) * 1024 * 1024;

  if (!/^image\/(png|jpeg|webp)$/i.test(file.type)) {
    toast('只支持 PNG / JPEG / WEBP', 'error');
    return;
  }
  if (file.size > maxBytes) {
    toast(`图片 ${fmtBytes(file.size)}，超过 ${state.cfg?.options?.max_image_mb ?? 24}MB 上限`, 'error');
    return;
  }

  const reader = new FileReader();
  reader.onload = () => setImage(String(reader.result), { name: file.name, bytes: file.size });
  reader.onerror = () => toast('读取文件失败', 'error');
  reader.readAsDataURL(file);
}

function buildSample(seed) {
  const dims = [
    [900, 600],
    [600, 900],
    [800, 800],
  ];
  const [w, h] = dims[seed % dims.length];
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');

  const palettes = [
    ['#dfe7f5', '#b8c7e6', '#8fa7cf'],
    ['#e8e2d8', '#cdbfa8', '#a89076'],
    ['#d9e6e3', '#a9c9c2', '#7ba8a0'],
  ];
  const p = palettes[seed % palettes.length];
  const g = ctx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, p[0]);
  g.addColorStop(1, p[1]);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);

  const unit = Math.min(w, h);
  ctx.fillStyle = 'rgba(255,255,255,.55)';
  ctx.beginPath();
  ctx.arc(w * 0.5, h * 0.4, unit * 0.17, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = p[2];
  ctx.beginPath();
  ctx.roundRect(w * 0.5 - unit * 0.22, h * 0.5, unit * 0.44, unit * 0.34, 18);
  ctx.fill();

  ctx.fillStyle = 'rgba(23,23,43,.42)';
  ctx.font = '600 22px -apple-system, "PingFang SC", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(`示例素材 ${w}×${h}`, w / 2, h * 0.93);

  return canvas.toDataURL('image/png');
}

function renderSamples() {
  dom.samples.innerHTML = '';
  for (let i = 0; i < 3; i += 1) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sample';
    btn.title = `载入示例 ${i + 1}`;
    btn.style.backgroundImage = `url(${buildSample(i)})`;
    btn.addEventListener('click', () => {
      setImage(buildSample(i), { name: `sample-${i + 1}.png` });
      toast('已载入示例图，可直接生成');
    });
    dom.samples.appendChild(btn);
  }
}

/* ============================== 画布渲染 ============================== */
function renderStage() {
  const hasImage = Boolean(state.image);
  const isResult = state.view === 'result' && Boolean(state.result);
  // 纯文生图没有原图，但结果照样要能进画布看
  const showStage = hasImage || isResult;

  dom.dropzone.hidden = showStage;
  dom.preview.hidden = !showStage;

  dom.stageTabs.querySelectorAll('button').forEach((b) => {
    const wantResult = b.dataset.view === 'result';
    b.disabled = wantResult ? !state.result : !hasImage;
    b.classList.toggle('is-active', b.dataset.view === state.view);
  });
  dom.download.disabled = !state.result;

  if (!showStage) {
    dom.previewTag.textContent = '';
    return;
  }

  syncEditorSize();
  drawEditor();

  dom.previewTag.textContent = isResult
    ? `结果 · ${state.result.width} × ${state.result.height}`
    : `原图 · ${state.image.width} × ${state.image.height} · ${fmtBytes(state.image.bytes)}`;

  updateEditorTip();
}

/* ============================== 画布 + 蒙版 ============================== */
function buildOutpaintInputs(imgEl, plan) {
  const { width, height } = plan.canvas;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(imgEl, plan.draw.x, plan.draw.y, plan.draw.width, plan.draw.height);

  const mask = document.createElement('canvas');
  mask.width = width;
  mask.height = height;
  const mctx = mask.getContext('2d');
  mctx.fillStyle = '#000000';
  mctx.fillRect(plan.draw.x, plan.draw.y, plan.draw.width, plan.draw.height);

  return { image: canvas.toDataURL('image/png'), mask: mask.toDataURL('image/png') };
}

const safeDataUrl = (canvas, fallback) => {
  try {
    return canvas.toDataURL('image/png');
  } catch {
    return fallback;
  }
};

async function composeResult(item, canvasSize, regions, plan, originalImg, maskMode) {
  let el;
  let tainted = false;
  try {
    const loaded = await loadForCompose(item.src);
    el = loaded.el;
    tainted = loaded.tainted;
  } catch {
    return { src: item.src, decision: { kind: 'raw', region: null } };
  }

  // 跨域且对方没有 CORS 头：无法读像素，只能直接展示
  if (tainted) return { src: item.src, decision: { kind: 'raw', region: null }, tainted: true };

  const out = document.createElement('canvas');
  out.width = canvasSize.width;
  out.height = canvasSize.height;
  const ctx = out.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, out.width, out.height);

  // 不支持蒙版的接入：模型自己整图扩图，结果按 cover 铺满画布
  if (!maskMode) {
    const s = Math.max(out.width / el.naturalWidth, out.height / el.naturalHeight);
    const dw = el.naturalWidth * s;
    const dh = el.naturalHeight * s;
    ctx.drawImage(el, (out.width - dw) / 2, (out.height - dh) / 2, dw, dh);
    return { src: safeDataUrl(out, item.src), decision: { kind: 'cover', region: null }, filled: regions.length };
  }

  if (!plan || !originalImg) return { src: item.src, decision: { kind: 'raw', region: null } };

  const decision = decidePlacement({
    canvas: canvasSize,
    regions,
    patch: { width: el.naturalWidth, height: el.naturalHeight },
  });

  ctx.drawImage(originalImg, plan.draw.x, plan.draw.y, plan.draw.width, plan.draw.height);

  if (decision.kind === 'full') {
    ctx.drawImage(el, 0, 0);
  } else if (decision.kind === 'scaled-full') {
    ctx.drawImage(el, 0, 0, out.width, out.height);
  } else if (decision.region) {
    const r = decision.region;
    ctx.drawImage(el, r.x, r.y, r.width, r.height);
  } else {
    ctx.drawImage(el, 0, 0, out.width, out.height);
  }

  const filled =
    decision.kind === 'full' || decision.kind === 'scaled-full' ? regions.length : decision.region ? 1 : 0;

  return { src: safeDataUrl(out, item.src), decision, filled };
}

const DECISION_LABEL = {
  full: '整图返回',
  patch: '按新增区域合成',
  'scaled-full': '等比铺满画布',
  cover: '整图扩图 · 铺满画布',
  ambiguous: '区域无法唯一判定，已尽力合成',
  unknown: '无法判定区域',
  raw: '未合成（直接展示）',
};

/* ============================== 提示词 AI 增强 ============================== */

async function enhancePromptFor(textarea, buttonEl, opts = {}) {
  const text = textarea.value.trim();
  if (!text) {
    toast('先写一句想生成的内容，再点 AI 增强', 'info');
    return;
  }
  const target = opts.size ?? computeSize();
  const label = buttonEl.textContent;
  buttonEl.disabled = true;
  buttonEl.textContent = '增强中…';
  try {
    const res = await api('/api/v1/prompt/enhance', {
      method: 'POST',
      body: {
        provider: state.providerId,
        prompt: text,
        ratio: opts.ratio ?? state.ratio,
        width: target.width,
        height: target.height,
      },
    });
    textarea.value = res.data.enhanced;
    textarea.dispatchEvent(new Event('input'));
    toast('已增强，可手动修改');
  } catch (err) {
    toast(`增强失败：${err.message}`, 'error');
  } finally {
    buttonEl.disabled = false;
    buttonEl.textContent = label;
  }
}

function enhancePrompt() {
  return enhancePromptFor(dom.prompt, dom.enhance, {
    ratio: state.ratio,
    size: computeSize(),
  });
}

/* ============================== 消息流 ============================== */
const EMPTY_STREAM_OUTPAINT = '<div class="empty-log">还没有任务。<br>填写提示词、选择模型后点击「开始生成」。</div>';
const EMPTY_STREAM_REF = '<div class="empty-log">还没有任务。<br>添加参考图、写好提示词后点击「开始生成」。</div>';

function clearEmptyLog(container = dom.messages) {
  const empty = container.querySelector('.empty-log');
  if (empty) empty.remove();
}

function scrollStream(container = dom.messages) {
  container.scrollTop = container.scrollHeight;
}

async function deleteTasks(container, task = null) {
  const canvas = container === dom.refMessages;
  const mode = canvas ? 'ref' : 'outpaint';
  const label = canvas ? '图生图' : '文生图';
  if (canvas ? refState.busy : state.busy) return toast('请等当前任务完成后再删除', 'info');
  const count = container.querySelectorAll('.delete-task').length;
  if (!task && !count) return toast('当前任务流已为空', 'info');
  const title = task ? `删除这条${label}任务？` : `清空${label}任务流？`;
  const message = task
    ? '这条任务的提示词和所有结果图片将被永久删除。'
    : `将永久删除全部 ${count} 条${label}任务及其提示词和结果图片。\n${canvas ? '文生图' : '图生图'}任务不受影响。`;
  if (!await confirmAction(title, message, task ? '删除任务' : '确认清空')) return;
  try {
    const suffix = task ? `/${encodeURIComponent(task.id)}` : '';
    await api(`/api/v1/history${suffix}?mode=${mode}`, { method: 'DELETE' });
    if (task) {
      task.user.remove();
      task.card.remove();
    }
    if (!task || !container.childElementCount) {
      container.innerHTML = canvas ? EMPTY_STREAM_REF : EMPTY_STREAM_OUTPAINT;
    }
    if (canvas && (!task || state.result?.taskId === task.id)) {
      state.result = null;
      state.resultImg = null;
      state.view = 'input';
      renderStage();
    }
    if (!canvas && (!task || refState.shownHistoryId === task.id)) refShowEmpty();
    toast(task ? '任务已删除' : `${label}任务已清空`);
  } catch (err) {
    toast(`删除失败：${err.message}`, 'error');
  }
}

function attachTaskDelete(container, user, card, id) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ghost small delete-task';
  button.textContent = '删除';
  button.title = '删除这条任务及其全部结果';
  button.addEventListener('click', () => deleteTasks(container, { user, card, id }));
  card.querySelector('.card-top').appendChild(button);
}

function formatStamp(at) {
  if (!at) return nowTime();
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return nowTime();
  const p2 = (n) => String(n).padStart(2, '0');
  const hms = `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? hms : `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${hms}`;
}

function pushUserMessage(text, meta, at, container = dom.messages) {
  clearEmptyLog(container);
  const wrap = document.createElement('div');
  wrap.className = 'msg user';

  const chips = [`${meta.providerName ?? '接入'}`, meta.model, `${meta.size.width}×${meta.size.height}`, `${meta.count} 张`];
  if (meta.hasImage) chips.push(meta.imageLabel ?? '含原图');
  if (meta.plan?.needsExpansion) chips.push(describeSides(meta.plan.sides));
  if (meta.promptEnabled === false) chips.push('无提示词');

  wrap.innerHTML = `
    <div class="msg-head"><span class="time">${formatStamp(at)}</span><span class="who">我</span></div>
    ${meta.thumb ? `<img class="thumb" src="${meta.thumb}" alt="输入图">` : ''}
    <div class="bubble">${esc(text || '（未填写提示词，使用默认扩图指令）')}</div>
    <div class="msg-foot">
      ${text ? '<button class="copy-btn" type="button" title="复制这条提示词">复制提示词</button>' : ''}
      <div class="chips">${chips.map((c) => `<span class="chip">${esc(c)}</span>`).join('')}</div>
    </div>`;
  const copyBtn = wrap.querySelector('.copy-btn');
  if (copyBtn) copyBtn.addEventListener('click', () => copyWithFeedback(copyBtn, text));
  // 气泡太长时别把整条提示词写进 DOM 属性；文本从闭包拿
  container.appendChild(wrap);
  scrollStream(container);
  return wrap;
}

function pushLoadingCard(user, taskId, container = dom.messages) {
  clearEmptyLog(container);
  const wrap = document.createElement('div');
  wrap.className = 'msg assistant';
  wrap.innerHTML = `
    <div class="msg-head"><span class="who">助手</span><span class="time">${nowTime()}</span></div>
    <div class="card loading">
      <div class="card-top"><span class="badge">RUN</span><span class="title">正在生成</span></div>
      <div class="card-body">
        <div class="skeleton"></div>
        <div class="skeleton-line"></div>
        <div class="skeleton-line short"></div>
        <div class="loading-row">
          <span class="mini-spin"></span>
          <span class="loading-text">已提交，等待返回…</span>
          <span class="elapsed">0.0s</span>
        </div>
      </div>
    </div>`;

  const elapsed = wrap.querySelector('.elapsed');
  const started = Date.now();
  const timer = setInterval(() => {
    elapsed.textContent = `${((Date.now() - started) / 1000).toFixed(1)}s`;
  }, 100);

  container.appendChild(wrap);
  scrollStream(container);

  return {
    stop(stage) {
      clearInterval(timer);
      const text = wrap.querySelector('.loading-text');
      if (text && stage) text.textContent = stage;
    },
    remove() {
      clearInterval(timer);
      wrap.remove();
      user.remove();
      if (!container.childElementCount) container.innerHTML = container === dom.refMessages ? EMPTY_STREAM_REF : EMPTY_STREAM_OUTPAINT;
    },
    replaceWith(node) {
      clearInterval(timer);
      wrap.replaceWith(node);
      attachTaskDelete(container, user, node, taskId);
      scrollStream(container);
    },
  };
}

function imageCardBase(title, badge) {
  const wrap = document.createElement('div');
  wrap.className = 'msg assistant';
  wrap.innerHTML = `
    <div class="msg-head"><span class="who">助手</span><span class="time">${nowTime()}</span></div>
    <div class="card">
      <div class="card-top"><span class="badge">${esc(badge)}</span><span class="title">${esc(title)}</span></div>
      <div class="card-body"></div>
    </div>`;
  return wrap;
}

function renderResultCard(data, composed, opts = {}) {
  const wrap = imageCardBase(`生成成功 · ${composed.length} 张`, 'OK');
  const body = wrap.querySelector('.card-body');

  // 默认在文生图画布打开结果；图生图模式传 opts.onOpen 改为在中间结果区打开
  const openOnCanvas = (src) => {
    state.result = { src, width: data.canvas.width, height: data.canvas.height, model: data.model };
    state.view = 'result';
    loadImageEl(src)
      .then((im) => {
        state.resultImg = im;
        renderStage();
      })
      .catch(() => toast('结果图加载失败：图片地址可能已过期或跨域被拦', 'error'));
  };
  const open = (src, withToast) => {
    if (typeof opts.onOpen === 'function') {
      opts.onOpen(src, data);
      return;
    }
    openOnCanvas(src);
    if (withToast) toast('已切换到结果视图');
  };

  const grid = document.createElement('div');
  grid.className = composed.length > 1 ? 'card-grid' : '';
  composed.forEach((img) => {
    const el = document.createElement('img');
    el.src = img.src;
    el.alt = '生成结果';
    el.loading = 'lazy';
    el.addEventListener('click', () => open(img.src, true));
    grid.appendChild(el);
  });
  body.appendChild(grid);

  const kinds = [...new Set(composed.map((c) => c.decision.kind))];
  const meta = document.createElement('div');
  meta.className = 'card-meta';
  meta.innerHTML = [
    data.provider?.name,
    data.model,
    `${data.canvas.width}×${data.canvas.height}`,
    data.size_sent ? `size ${data.size_sent}` : null,
    `${(data.latency_ms / 1000).toFixed(1)}s`,
    kinds.map((k) => DECISION_LABEL[k] ?? k).join(' / '),
  ]
    .filter(Boolean)
    .map((t) => `<span class="tag">${esc(t)}</span>`)
    .join('');
  body.appendChild(meta);

  const actions = document.createElement('div');
  actions.className = 'card-actions';
  const viewBtn = document.createElement('button');
  viewBtn.type = 'button';
  viewBtn.className = 'ghost';
  viewBtn.textContent = opts.viewLabel ?? '在画布查看';
  viewBtn.addEventListener('click', () => open(composed[0].src, false));
  const dlBtn = document.createElement('button');
  dlBtn.type = 'button';
  dlBtn.className = 'ghost';
  dlBtn.textContent = '下载';
  dlBtn.addEventListener('click', () => downloadImage(composed[0].src, data.canvas));
  actions.append(viewBtn, dlBtn);
  body.appendChild(actions);

  if (data.auto_downgraded) {
    const note = document.createElement('p');
    note.className = 'hint';
    note.textContent = `已自动降级：${data.downgrade_reason ?? '对方拒绝了蒙版参数'}。该接入已记录为「${data.used_mask ? '支持蒙版' : '不发送蒙版'}」，下次直接用新方式。`;
    body.appendChild(note);
  }

  if (!opts.hideMaskNote && data.used_mask === false && data.compose?.required === false) {
    const note = document.createElement('p');
    note.className = 'hint';
    note.textContent = '该接入不支持蒙版，这次由模型整图扩图，结果按画布铺满；想精准控制新增区域，换用支持 mask 的模型（如 gpt-image-1）。';
    body.appendChild(note);
  }

  // 恢复历史记录时不要抢走画布（否则一打开就停在最后一张历史图）
  if (!opts.silent) {
    if (typeof opts.onOpen === 'function') {
      opts.onOpen(composed[0].src, data);
    } else {
      openOnCanvas(composed[0].src);
    }
  }

  return wrap;
}

async function loadHistory() {
  let items = [];
  try {
    const res = await api('/api/v1/history');
    items = res.data.items ?? [];
  } catch (err) {
    console.warn('history load failed:', err?.message);
    return;
  }

  const tasks = new Map();
  for (const item of items.reverse()) {
    const key = `${item.mode}/${item.taskId}`;
    if (!tasks.has(key)) tasks.set(key, []);
    tasks.get(key).push(item);
  }
  for (const group of tasks.values()) renderHistoryItem(group);
}

function renderHistoryItem(group) {
  group.sort((left, right) => left.position - right.position);
  const item = group[0];
  const mode = item.mode;
  const container = mode === 'ref' ? dom.refMessages : dom.messages;
  const images = group.map((entry) => ({
    src: `/api/v1/history/${entry.id}/image`,
    decision: entry.placement ?? { kind: 'full' },
  }));
  const thumbUrl = item.thumb ? `/api/v1/history/${item.id}/thumb` : null;

  const user = pushUserMessage(
    item.prompt,
    {
      providerName: item.providerName,
      model: item.model,
      size: item.canvas ?? { width: 0, height: 0 },
      count: group.length,
      hasImage: Boolean(thumbUrl),
      imageLabel: mode === 'ref' ? '含参考图' : undefined,
      thumb: thumbUrl,
      promptEnabled: item.promptEnabled,
      plan: null,
    },
    item.at,
    container,
  );

  const data = {
    model: item.model,
    provider: { name: item.providerName },
    canvas: item.canvas ?? { width: 0, height: 0 },
    size_sent: item.sizeSent,
    latency_ms: item.latencyMs,
    endpoint: item.endpoint,
    used_mask: item.usedMask,
    auto_downgraded: false,
    compose: { required: Boolean(item.usedMask) },
  };
  const isRefMode = mode === 'ref';
  const card = renderResultCard(data, images, {
    silent: true,
    viewLabel: isRefMode ? '在画布查看' : '在中间查看',
    hideMaskNote: true,
    onOpen: (src) => {
      const selected = group[images.findIndex((image) => image.src === src)];
      if (isRefMode) showCanvasHistory(selected);
      else refShowHistory(selected);
    },
  });
  attachTaskDelete(container, user, card, item.taskId);
  container.appendChild(card);
  scrollStream(container);
}

async function saveHistoryEntry(entry) {
  try {
    // 外链结果图（网关返回 url）浏览器跨域读不了，交给服务端下载保存
    const img = /^https?:/i.test(entry.resultSrc || '')
      ? { url: entry.resultSrc }
      : await toB64(entry.resultSrc);
    if (!img?.b64 && !img?.url) return;
    const thumb = entry.inputThumb ? await shrinkToThumb(entry.inputThumb) : null;
    await api('/api/v1/history', {
      method: 'POST',
      body: {
        mode: entry.mode,
        taskId: entry.taskId,
        position: entry.position,
        prompt: entry.prompt,
        promptEnabled: entry.promptEnabled,
        providerName: entry.providerName,
        model: entry.model,
        canvas: entry.canvas,
        sizeSent: entry.sizeSent,
        latencyMs: entry.latencyMs,
        endpoint: entry.endpoint,
        usedMask: entry.usedMask,
        autoDowngraded: entry.autoDowngraded,
        placement: entry.placement,
        image: img,
        thumb,
      },
    });
  } catch (err) {
    // 历史存不下不该影响出图
    console.warn('history save failed:', err?.message);
  }
}

/** dataURL 或 http 地址 → { b64, mime } */
async function toB64(src) {
  if (!src) return null;
  const m = /^data:([^;]+);base64,(.*)$/s.exec(src);
  if (m) return { b64: m[2], mime: m[1] };

  const res = await fetch(src);
  const blob = await res.blob();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return { b64: btoa(bin), mime: blob.type || 'image/jpeg' };
}

/** 输入图缩成 260px 的小图，只给气泡用，别把几 MB 原图塞进历史 */
function shrinkToThumb(dataUrl, max = 260) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      try {
        resolve({ b64: c.toDataURL('image/jpeg', 0.72).split(',')[1], mime: 'image/jpeg' });
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

function renderErrorCard(err, retry) {
  const wrap = imageCardBase('生成失败', 'ERR');
  wrap.querySelector('.card').classList.add('error');

  const body = wrap.querySelector('.card-body');
  const msg = document.createElement('p');
  msg.className = 'error-msg';
  msg.textContent = err.message;

  const meta = document.createElement('div');
  meta.className = 'card-meta';
  meta.innerHTML = [`<span class="tag">${esc(err.code)}</span>`, err.status ? `<span class="tag">HTTP ${err.status}</span>` : '']
    .filter(Boolean)
    .join('');
  body.append(msg, meta);

  if (err.detailText) {
    const detail = document.createElement('p');
    detail.className = 'error-detail';
    detail.textContent = err.detailText.slice(0, 300);
    body.appendChild(detail);
  }

  // 500 + 模型 id 里没有「/」：几乎都是把上游接入点直接填给了网关
  const detailAll = `${err.message ?? ''} ${err.detailText ?? ''}`;
  if (/50[023]|internal error|timed? ?out/i.test(detailAll) && state.modelId && !state.modelId.includes('/')) {
    const tip = document.createElement('p');
    tip.className = 'hint';
    tip.textContent =
      '诊断：这个模型 ID 里没有「/」。Magpie 这类网关要求填「供应商/模型」，例如 ark-cn-beijing-volces/doubao-seedream-4-0-20260415。填方舟接入点 ep-xxx 会被当成对话模型转发，卡住约 2 分钟后返回 500。';
    body.appendChild(tip);
  }

  const actions = document.createElement('div');
  actions.className = 'card-actions';
  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'ghost';
  retryBtn.textContent = '重试';
  retryBtn.addEventListener('click', () => {
    retryBtn.disabled = true;
    retry();
  });
  actions.appendChild(retryBtn);
  body.appendChild(actions);

  return wrap;
}

/* ============================== 参考图生成模式 ============================== */
function setMode(mode) {
  const next = mode === 'ref' ? 'ref' : 'outpaint';
  state.mode = next;
  dom.viewOutpaint.hidden = next !== 'outpaint';
  dom.viewRef.hidden = next !== 'ref';
  dom.modeSwitch.querySelectorAll('button').forEach((b) => {
    const on = b.dataset.mode === next;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-selected', String(on));
  });
  try {
    localStorage.setItem(MODE_KEY, next);
  } catch {
    /* ignore */
  }

  if (next === 'outpaint') {
    updateRefSizePill();
  } else {
    syncRefControls();
    renderRefGrid();
    renderModels();
    renderProviderSelect();
    // 画布从隐藏状态显示后按容器尺寸重新排版
    renderStage();
    updateSizePill();
  }
  scrollStream(next === 'ref' ? dom.refMessages : dom.messages);
}

function refSize() {
  const preset = state.cfg?.options?.ratios?.find((r) => r.key === refState.ratio) ?? { w: 1, h: 1 };
  const base = RES_BASE[refState.resolution] ?? 1024;
  let width;
  let height;
  if (preset.w >= preset.h) {
    height = base;
    width = Math.round((base * preset.w) / preset.h);
  } else {
    width = base;
    height = Math.round((base * preset.h) / preset.w);
  }
  return { width, height };
}

function updateRefSizePill() {
  const s = computeSize();
  dom.refSizePill.textContent = `${s.width} × ${s.height}`;
}

function syncRefControls() {
  if (dom.refProvider && state.providerId) dom.refProvider.value = state.providerId;
  if (dom.refRatio && refState.ratio) dom.refRatio.value = refState.ratio;
  dom.refResolution.querySelectorAll('button').forEach((b) => b.classList.toggle('is-on', b.dataset.value === refState.resolution));
  dom.refCountSelect.value = String(refState.count);
  dom.refPromptCount.textContent = String(dom.refPrompt.value.length);
  updateSizePill();
}

/* ---------- 参考图（多张） ---------- */
function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

async function handleRefFiles(fileList) {
  const files = Array.from(fileList ?? []);
  if (!files.length) return;
  const hadMain = Boolean(state.image);
  const maxMb = state.cfg?.options?.max_image_mb ?? 24;
  const maxBytes = maxMb * 1024 * 1024;
  const room = MAX_REF_IMAGES - refState.images.length;
  if (room <= 0) {
    toast(`参考图最多 ${MAX_REF_IMAGES} 张，先在左侧删掉几张`, 'error');
    return;
  }
  let added = 0;
  for (const file of files) {
    if (added >= room) {
      toast(`参考图最多 ${MAX_REF_IMAGES} 张，多出的已忽略`, 'info');
      break;
    }
    if (!/^image\/(png|jpeg|webp)$/i.test(file.type)) {
      toast(`「${file.name}」不是 PNG / JPEG / WEBP，已跳过`, 'error');
      continue;
    }
    if (file.size > maxBytes) {
      toast(`「${file.name}」${fmtBytes(file.size)} 超过 ${maxMb}MB 上限，已跳过`, 'error');
      continue;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const img = await loadImageEl(dataUrl);
      refState.images.push({
        dataUrl,
        name: file.name || `ref-${refState.images.length + 1}.png`,
        bytes: file.size,
        width: img.naturalWidth,
        height: img.naturalHeight,
      });
      added += 1;
    } catch {
      toast(`「${file.name}」解析失败，已跳过`, 'error');
    }
  }
  renderRefGrid();
  if (!hadMain && refState.images.length) adoptCanvasImageFromRef(0);
}

function renderRefGrid() {
  dom.refGrid.innerHTML = '';
  refState.images.forEach((img, i) => {
    const cell = document.createElement('div');
    cell.className = 'ref-cell';

    const el = document.createElement('img');
    el.src = img.dataUrl;
    el.alt = `参考图 ${i + 1}`;

    const idx = document.createElement('span');
    idx.className = 'ref-idx';
    idx.textContent = `图${i + 1}`;

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'ref-remove';
    del.title = `移除参考图 ${i + 1}`;
    del.setAttribute('aria-label', `移除参考图 ${i + 1}`);
    del.textContent = '×';
    del.addEventListener('click', () => {
      const wasFirst = i === 0;
      refState.images.splice(i, 1);
      renderRefGrid();
      if (wasFirst) adoptCanvasImageFromRef(0);
    });

    cell.append(el, idx, del);
    dom.refGrid.appendChild(cell);
  });

  if (refState.images.length < MAX_REF_IMAGES) {
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'ref-add';
    add.innerHTML = '<span class="plus">+</span><span>添加</span>';
    add.title = '添加参考图（可多选，也能拖拽进来或 Ctrl+V 粘贴）';
    add.setAttribute('aria-label', '添加参考图');
    dom.refGrid.appendChild(add);
  }

  dom.refCount.textContent = `${refState.images.length} / ${MAX_REF_IMAGES}`;
  dom.refClear.hidden = refState.images.length === 0;
}

/* ---------- 中间结果区 ---------- */
function refSetBusy(busy) {
  refState.busy = busy;
  dom.refGenerate.classList.toggle('is-busy', busy);
  dom.refGenerate.disabled = busy;
  dom.refGenerate.querySelector('.btn-label').textContent = busy ? '生成中…' : '开始生成';
}

function refStopLoading() {
  if (refState.loading) {
    clearInterval(refState.loading);
    refState.loading = null;
  }
  dom.refLoading.hidden = true;
}

function refShowLoading() {
  dom.refEmpty.hidden = true;
  dom.refError.hidden = true;
  dom.refViewer.hidden = true;
  dom.refResultGrid.hidden = true;
  dom.refResultGrid.innerHTML = '';
  dom.refLoading.hidden = false;
  dom.refLoadingText.textContent = '已提交，等待返回…';
  dom.refMeta.hidden = true;
  dom.refMeta.textContent = '';
  dom.refDownload.disabled = true;
  refState.shownHistoryId = null;

  const started = Date.now();
  dom.refElapsed.textContent = '0.0s';
  if (refState.loading) clearInterval(refState.loading);
  refState.loading = setInterval(() => {
    dom.refElapsed.textContent = `${((Date.now() - started) / 1000).toFixed(1)}s`;
  }, 100);
}

function refShowEmpty() {
  refStopLoading();
  dom.refViewer.hidden = true;
  dom.refError.hidden = true;
  dom.refResultGrid.hidden = true;
  dom.refResultGrid.innerHTML = '';
  dom.refEmpty.hidden = false;
  dom.refMeta.hidden = true;
  dom.refMeta.textContent = '';
  dom.refDownload.disabled = true;
  refState.results = [];
  refState.active = 0;
  refState.shownHistoryId = null;
}

function refShowError(err) {
  refStopLoading();
  dom.refEmpty.hidden = true;
  dom.refViewer.hidden = true;
  dom.refResultGrid.hidden = true;
  dom.refResultGrid.innerHTML = '';
  dom.refError.hidden = false;
  dom.refErrorMsg.textContent = err?.detailText ? `${err.message}（${err.detailText}）` : err?.message || '网络异常';
  dom.refMeta.hidden = true;
  dom.refMeta.textContent = '';
  dom.refDownload.disabled = true;
}

function refShowResults(items, data) {
  refStopLoading();
  refState.results = items;
  refState.active = 0;
  refState.shownHistoryId = null;
  dom.refEmpty.hidden = true;
  dom.refError.hidden = true;
  dom.refViewer.hidden = true;
  dom.refResultGrid.hidden = true;
  dom.refResultGrid.innerHTML = '';
  dom.refResultGrid.classList.remove('is-single');

  if (items.length === 1) {
    dom.refResultImg.src = items[0].src;
    dom.refViewer.hidden = false;
  } else {
    items.forEach((it, i) => {
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = `ref-cell-result${i === 0 ? ' is-active' : ''}`;
      cell.title = `结果 ${i + 1}`;
      const img = document.createElement('img');
      img.src = it.src;
      img.alt = `生成结果 ${i + 1}`;
      img.loading = 'lazy';
      cell.appendChild(img);
      cell.addEventListener('click', () => {
        refState.active = i;
        dom.refResultGrid.querySelectorAll('.ref-cell-result').forEach((c, j) => c.classList.toggle('is-active', j === i));
      });
      dom.refResultGrid.appendChild(cell);
    });
    dom.refResultGrid.hidden = false;
  }

  const bits = [];
  if (data) {
    bits.push(
      data.provider?.name,
      data.model,
      `${data.canvas.width}×${data.canvas.height}`,
      data.size_sent ? `size ${data.size_sent}` : null,
      `${((data.latency_ms ?? 0) / 1000).toFixed(1)}s`,
      data.image_count > 1 ? `传入 ${data.image_count} 张图` : null,
      data.auto_downgraded ? '已自动降级' : null,
    );
  }
  dom.refMeta.textContent = bits.filter(Boolean).join(' · ');
  dom.refMeta.hidden = false;
  dom.refDownload.disabled = items.length === 0;
}

function refShowHistory(item) {
  const src = `/api/v1/history/${encodeURIComponent(item.id)}/image`;
  refStopLoading();
  dom.refEmpty.hidden = true;
  dom.refError.hidden = true;
  dom.refResultGrid.hidden = true;
  dom.refResultGrid.innerHTML = '';
  dom.refResultImg.src = src;
  dom.refViewer.hidden = false;

  refState.results = [{ src, width: item.canvas?.width ?? 0, height: item.canvas?.height ?? 0 }];
  refState.active = 0;
  refState.shownHistoryId = item.taskId;
  dom.refDownload.disabled = false;

  const bits = [
    item.providerName,
    item.model,
    item.canvas?.width ? `${item.canvas.width}×${item.canvas.height}` : null,
    item.sizeSent ? `size ${item.sizeSent}` : null,
    item.latencyMs ? `${(Number(item.latencyMs) / 1000).toFixed(1)}s` : null,
    formatStamp(item.at),
  ];
  dom.refMeta.textContent = bits.filter(Boolean).join(' · ');
  dom.refMeta.hidden = false;
}

/** 在中间结果区大图显示某一张结果（多张结果时点卡片里的图/「在中间查看」用） */
function refShowSingle(it, taskId) {
  if (!it) return;
  refStopLoading();
  dom.refEmpty.hidden = true;
  dom.refError.hidden = true;
  dom.refResultGrid.hidden = true;
  dom.refResultGrid.innerHTML = '';
  dom.refResultImg.src = it.src;
  dom.refViewer.hidden = false;
  refState.results = [it];
  refState.active = 0;
  refState.shownHistoryId = taskId;
  dom.refDownload.disabled = false;
}

/** 在图生图画布上显示一张结果（切到「结果」页签） */
function showCanvasResult(src, data, taskId) {
  const s = refSize();
  state.result = {
    taskId,
    src,
    width: data?.canvas?.width ?? s.width,
    height: data?.canvas?.height ?? s.height,
    model: data?.model ?? state.modelId,
  };
  state.view = 'result';
  loadImageEl(src)
    .then((im) => {
      if (state.result?.src !== src) return;
      state.resultImg = im;
      renderStage();
      dom.download.disabled = false;
    })
    .catch(() => {
      if (state.result?.src !== src) return;
      state.resultImg = null;
      renderStage();
      toast('结果图加载失败：图片地址可能已过期或跨域被拦', 'error');
    });
}

/** 点图生图任务流里的历史卡片 → 在画布「结果」页签打开 */
function showCanvasHistory(item) {
  if (!item) return;
  showCanvasResult(`/api/v1/history/${encodeURIComponent(item.id)}/image`, {
    canvas: item.canvas,
    model: item.model,
  }, item.taskId);
}

/* ---------- 生成 ---------- */
async function refGenerate() {
  if (refState.busy) return;
  if (!state.providerId) {
    toast('请先在右上角「接入配置」里添加一个网关', 'error');
    return;
  }
  if (!state.modelId) {
    toast('请先选择模型', 'error');
    return;
  }
  if (!refState.images.length) {
    toast('请先添加参考图（图1 会作为原图显示在画布上）', 'error');
    return;
  }
  if (!state.image) {
    toast('原图还在加载，请稍候再试', 'info');
    return;
  }
  const promptText = dom.refPrompt.value.trim();
  if (!promptText) {
    toast('请填写提示词，说明想怎么改（可用「图1、图2」引用参考图）', 'error');
    return;
  }

  const provider = activeProvider();
  const target = refSize();
  const usedModel = state.modelId;
  const count = Number(dom.refCountSelect.value) || 1;
  const maskMode = Boolean(provider?.supportsMask) && Boolean(state.image);

  const originalImg = state.srcImg;
  const plan = planFromPlace({
    canvas: target,
    place: state.place ?? defaultPlace({ canvas: target, srcW: state.image.width, srcH: state.image.height }),
    srcW: state.image.width,
    srcH: state.image.height,
  });
  let preparedImage = state.image.dataUrl;
  let preparedMask;
  let canvasMeta;
  let regions = [];
  if (plan.needsExpansion && maskMode) {
    const built = buildOutpaintInputs(originalImg, plan);
    const totalBytes = approxBytes(built.image) + approxBytes(built.mask);
    if (totalBytes > 26 * 1024 * 1024) {
      toast('画布体积过大，建议改用 2K 分辨率', 'error');
      return;
    }
    preparedImage = built.image;
    preparedMask = built.mask;
    canvasMeta = plan.canvas;
    regions = plan.regions;
  } else {
    canvasMeta = plan.canvas;
  }
  const extraRefs = refState.images.slice(1).map((r) => r.dataUrl);
  const payload = {
    task: 'image',
    provider: state.providerId,
    model: usedModel,
    input: {
      prompt: promptText,
      ratio: refState.ratio,
      resolution: refState.resolution,
      width: target.width,
      height: target.height,
      count,
      ...(preparedImage ? { image: preparedImage } : {}),
      ...(preparedMask ? { mask: preparedMask } : {}),
      ...(maskMode && canvasMeta ? { canvas: canvasMeta, regions } : {}),
      ...(extraRefs.length ? { images: extraRefs } : {}),
    },
  };

  refSetBusy(true);
  // 右侧任务流：先放用户气泡 + 加载卡片（和文生图一致）
  const taskId = crypto.randomUUID();
  const user = pushUserMessage(
    promptText,
    {
      providerName: provider?.name,
      model: usedModel,
      size: target,
      count,
      hasImage: true,
      imageLabel: `含 ${refState.images.length} 张参考图`,
      promptEnabled: true,
      plan,
      thumb: refState.images[0]?.dataUrl ?? null,
    },
    undefined,
    dom.refMessages,
  );
  const loading = pushLoadingCard(user, taskId, dom.refMessages);
  state.abort = new AbortController();
  try {
    const res = await api('/api/v1/invoke', { method: 'POST', body: payload, signal: state.abort.signal });
    loading.stop('处理结果…');

    const data = res.data;
    const rawItems = (data.images ?? []).map((im) => ({
      src: im.src,
      width: im.width ?? data.canvas.width,
      height: im.height ?? data.canvas.height,
      placement: im.placement,
    }));
    if (!rawItems.length) throw new ApiError({ code: 'EMPTY_RESULT', message: '网关没有返回图片' }, 200);

    const items = [];
    for (const item of rawItems) {
      const composed = await composeResult(item, data.canvas, data.regions ?? [], plan, originalImg, maskMode);
      items.push({ ...composed, width: item.width, height: item.height });
    }

    // 画布「结果」页签 + 任务流结果卡片（点卡片图或「在画布查看」→ 画布看这一张）
    showCanvasResult(items[0].src, data, taskId);
    saveGoodModel(state.providerId, usedModel);
    loading.replaceWith(
      renderResultCard(
        data,
        items.map((it) => ({ src: it.src, decision: it.decision })),
        {
          silent: true,
          viewLabel: '在画布查看',
          hideMaskNote: true,
          onOpen: (src) => showCanvasResult(src, data, taskId),
        },
      ),
    );

    // 历史落盘：一次生成多张时各存一条
    const refThumb = refState.images[0]?.dataUrl ?? null;
    await Promise.all(
      items.map((it, position) =>
        saveHistoryEntry({
          mode: 'ref', taskId, position,
          prompt: promptText,
          promptEnabled: true,
          providerName: provider?.name,
          model: usedModel,
          canvas: data.canvas,
          sizeSent: data.size_sent,
          latencyMs: data.latency_ms,
          endpoint: data.endpoint,
          usedMask: data.used_mask,
          autoDowngraded: data.auto_downgraded,
          placement: it.decision,
          resultSrc: it.src,
          inputThumb: refThumb,
        }),
      ),
    );

    if (data.auto_downgraded) {
      toast('该接入不接受当前发法，已自动降级重发并写回配置', 'info');
      await refreshProviderCaps();
    } else {
      toast('生成完成');
    }
  } catch (err) {
    if (err?.name === 'AbortError') {
      loading.remove();
      toast('已取消本次生成');
    } else {
      const apiErr = err instanceof ApiError ? err : new ApiError({ message: err?.message ?? '网络异常' }, 0);
      loading.replaceWith(renderErrorCard(apiErr, refGenerate));
      toast(apiErr.message, 'error');
      if (apiErr.code === 'GATEWAY_NOT_CONFIGURED') openProviders();
    }
  } finally {
    state.abort = null;
    refSetBusy(false);
  }
}

/* ============================== 生成 ============================== */
function setBusy(busy) {
  state.busy = busy;
  dom.generate.classList.toggle('is-busy', busy);
  dom.generate.disabled = busy;
  dom.generate.querySelector('.btn-label').textContent = busy ? '生成中…' : '开始生成';
}

async function generate() {
  if (state.busy) return;

  if (!state.providerId) {
    toast('请先在右上角「接入配置」里添加一个网关', 'error');
    return;
  }
  if (!state.modelId) {
    toast('请先选择模型', 'error');
    return;
  }

  const promptText = dom.prompt.value.trim();
  if (!promptText) {
    toast('请填写提示词，说明想生成什么', 'error');
    return;
  }

  const provider = activeProvider();
  const target = computeSize();
  const usedModel = state.modelId;
  const count = Number(dom.count.value) || 1;
  const payload = {
    task: 'image',
    provider: state.providerId,
    model: usedModel,
    input: {
      prompt: promptText,
      ratio: state.ratio,
      resolution: state.resolution,
      width: target.width,
      height: target.height,
      count,
    },
  };

  setBusy(true);
  const taskId = crypto.randomUUID();
  const user = pushUserMessage(promptText, {
    providerName: provider?.name,
    model: usedModel,
    size: target,
    count,
    hasImage: false,
    promptEnabled: true,
    plan: null,
  });

  const loading = pushLoadingCard(user, taskId);
  refShowLoading();
  state.abort = new AbortController();

  try {
    const res = await api('/api/v1/invoke', { method: 'POST', body: payload, signal: state.abort.signal });
    loading.stop('处理结果…');
    dom.refLoadingText.textContent = '处理结果…';

    const data = res.data;
    const items = (data.images ?? []).map((im) => ({
      src: im.src,
      width: im.width ?? data.canvas.width,
      height: im.height ?? data.canvas.height,
      placement: im.placement,
    }));
    if (!items.length) throw new ApiError({ code: 'EMPTY_RESULT', message: '网关没有返回图片' }, 200);

    // 中间结果区 + 任务流结果卡片（点卡片图或「在中间查看」→ 中间大图看这一张）
    refShowResults(items, data);
    refState.shownHistoryId = taskId;
    // 这个模型跑通了 → 下次进页面优先选它（图像模型里常有没开通的）
    saveGoodModel(state.providerId, usedModel);
    loading.replaceWith(
      renderResultCard(
        data,
        items.map((it) => ({ src: it.src, decision: it.placement ?? { kind: 'full' } })),
        {
          silent: true,
          viewLabel: '在中间查看',
          hideMaskNote: true,
          onOpen: (src) => {
            refShowSingle(items.find((it) => it.src === src) ?? items[0], taskId);
          },
        },
      ),
    );

    // 历史落盘：一次生成多张时各存一条
    await Promise.all(
      items.map((it, position) =>
        saveHistoryEntry({
          mode: 'outpaint', taskId, position,
          prompt: promptText,
          promptEnabled: true,
          providerName: provider?.name,
          model: usedModel,
          canvas: data.canvas,
          sizeSent: data.size_sent,
          latencyMs: data.latency_ms,
          endpoint: data.endpoint,
          usedMask: data.used_mask,
          autoDowngraded: data.auto_downgraded,
          placement: it.placement,
          resultSrc: it.src,
          inputThumb: null,
        }),
      ),
    );
    if (data.auto_downgraded) {
      toast('该接入不接受当前发法，已自动降级重发并写回配置', 'info');
      await refreshProviderCaps();
    } else {
      toast('生成完成');
    }
  } catch (err) {
    if (err?.name === 'AbortError') {
      loading.remove();
      refShowError({ message: '已取消本次生成' });
      toast('已取消本次生成');
    } else {
      const apiErr = err instanceof ApiError ? err : new ApiError({ message: err?.message ?? '网络异常' }, 0);
      loading.replaceWith(renderErrorCard(apiErr, generate));
      refShowError(apiErr);
      toast(apiErr.message, 'error');
      if (apiErr.code === 'GATEWAY_NOT_CONFIGURED') openProviders();
    }
  } finally {
    state.abort = null;
    setBusy(false);
  }
}

function downloadImage(src, size) {
  const a = document.createElement('a');
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  a.href = src;
  a.download = `outpaint-${size?.width ?? ''}x${size?.height ?? ''}-${stamp}.png`;
  if (/^https?:/i.test(src)) a.target = '_blank';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/* ============================== 初始化 ============================== */
function fillSelects() {
  const ratios = state.cfg?.options?.ratios ?? [];
  const options = ratios.map((r) => `<option value="${esc(r.key)}">${esc(r.label)}</option>`).join('');
  dom.ratio.innerHTML = options + '<option value="custom">自定义</option>';
  dom.ratio.value = state.ratio;
  if (dom.refRatio) {
    dom.refRatio.innerHTML = options;
    dom.refRatio.value = refState.ratio;
    if (!dom.refRatio.value && ratios.length) {
      refState.ratio = ratios[0].key;
      dom.refRatio.value = refState.ratio;
    }
  }
  updateSizePill();
  updateRefSizePill();
}

async function loadConfig() {
  const res = await api('/api/v1/config');
  state.cfg = res.data;
  state.providers = res.data.providers ?? [];

  dom.maxMb.textContent = String(res.data.options.max_image_mb);
  dom.prompt.maxLength = res.data.options.max_prompt_chars;

  const d = res.data.defaults ?? {};
  if (d.image_model) state.modelId = d.image_model;
  if (d.ratio) state.ratio = d.ratio;
  if (d.resolution) state.resolution = d.resolution;

  let wanted = '';
  let defaultSeen = '';
  try {
    wanted = localStorage.getItem(PROVIDER_STORE_KEY) ?? '';
    defaultSeen = localStorage.getItem(DEFAULT_SEEN_KEY) ?? '';
  } catch {
    /* ignore */
  }

  const activeId = res.data.active_provider?.id ?? '';
  // 后端「默认接入」被换过（比如刚加了直连），跟随一次；之后仍尊重用户手动切换
  if (activeId && activeId !== defaultSeen) {
    wanted = activeId;
    try {
      localStorage.setItem(DEFAULT_SEEN_KEY, activeId);
      localStorage.setItem(PROVIDER_STORE_KEY, activeId);
    } catch {
      /* ignore */
    }
  }

  state.providerId =
    (wanted && state.providers.some((p) => p.id === wanted) ? wanted : '') ||
    activeId ||
    state.providers[0]?.id ||
    '';

  // 旧版把模型存在全局 key，迁移到「默认接入」名下，避免串到新接入
  try {
    const legacy = localStorage.getItem(LEGACY_MODEL_KEY);
    if (legacy) {
      const defaultId = res.data.active_provider?.id;
      if (defaultId && defaultId === state.providerId && !readSavedModel(defaultId)) {
        saveModelFor(defaultId, legacy);
      }
      localStorage.removeItem(LEGACY_MODEL_KEY);
    }
  } catch {
    /* ignore */
  }

  state.modelId = readSavedModel(state.providerId) || state.modelId;

  fillSelects();
  renderProviderSelect();
  applyComputedSize();

  dom.resolution.querySelectorAll('button').forEach((b) => {
    b.classList.toggle('is-on', b.dataset.value === state.resolution);
  });
  dom.promptCount.textContent = String(dom.prompt.value.length);
}

function bindEvents() {
  const pickProvider = async (id) => {
    state.providerId = id;
    try {
      localStorage.setItem(PROVIDER_STORE_KEY, state.providerId);
    } catch {
      /* ignore */
    }
    renderProviderSelect();
    state.modelId = readSavedModel(state.providerId);
    await loadModels();
    await checkGateway();
    resetPlace();
    syncRefControls();
  };
  dom.provider.addEventListener('change', () => pickProvider(dom.provider.value));
  dom.refProvider.addEventListener('change', () => pickProvider(dom.refProvider.value));

  // 模式切换：扩图 / 参考图生成
  dom.modeSwitch.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (!btn || btn.dataset.mode === state.mode) return;
    setMode(btn.dataset.mode);
  });

  // 参考图：上传 / 拖拽 / 删除 / 清空 / 提示词 / 参数
  dom.refModelManualBtn.addEventListener('click', () => useManualModelFrom(dom.refModelManual));
  dom.refModelManual.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      useManualModelFrom(dom.refModelManual);
    }
  });
  dom.refGrid.addEventListener('click', (e) => {
    if (e.target.closest('.ref-add')) dom.refFileInput.click();
  });
  dom.refFileInput.addEventListener('change', (e) => {
    handleRefFiles(e.target.files);
    e.target.value = '';
  });
  ['dragenter', 'dragover'].forEach((evt) =>
    dom.refGrid.addEventListener(evt, (e) => {
      e.preventDefault();
      dom.refGrid.classList.add('is-dragover');
    }),
  );
  ['dragleave', 'drop'].forEach((evt) =>
    dom.refGrid.addEventListener(evt, (e) => {
      e.preventDefault();
      if (evt === 'dragleave' && e.relatedTarget && dom.refGrid.contains(e.relatedTarget)) return;
      dom.refGrid.classList.remove('is-dragover');
    }),
  );
  dom.refGrid.addEventListener('drop', (e) => handleRefFiles(e.dataTransfer?.files));
  dom.refClear.addEventListener('click', async () => {
    const count = refState.images.length;
    if (!count) return;
    if (refState.busy) return toast('请等当前任务完成后再清空参考图', 'info');
    if (!await confirmAction('清空参考图？', `将移除全部 ${count} 张参考图并重置画布。\n原始文件和任务记录不受影响。`, '确认清空')) return;
    refState.images = [];
    renderRefGrid();
    clearCanvasState();
    toast('已清空参考图');
  });
  dom.refPrompt.addEventListener('input', () => {
    dom.refPromptCount.textContent = String(dom.refPrompt.value.length);
  });
  dom.refPrompt.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      refGenerate();
    }
  });
  dom.refEnhance.addEventListener('click', () =>
    enhancePromptFor(dom.refPrompt, dom.refEnhance, {
      ratio: refState.ratio,
      size: refSize(),
    }),
  );
  dom.refRatio.addEventListener('change', () => {
    refState.ratio = dom.refRatio.value;
    resetPlace();
  });
  dom.refResolution.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-value]');
    if (!btn) return;
    refState.resolution = btn.dataset.value;
    dom.refResolution.querySelectorAll('button').forEach((b) => b.classList.toggle('is-on', b === btn));
    resetPlace();
  });
  dom.refCountSelect.addEventListener('change', () => {
    refState.count = Number(dom.refCountSelect.value) || 1;
  });
  dom.refGenerate.addEventListener('click', refGenerate);
  dom.refRetry.addEventListener('click', generate);
  dom.refDownload.addEventListener('click', () => {
    const it = refState.results[refState.active] ?? refState.results[0];
    if (it) downloadImage(it.src, { width: it.width, height: it.height });
  });
  dom.refHistoryClear.addEventListener('click', () => deleteTasks(dom.refMessages));

  dom.ratio.addEventListener('change', () => {
    state.ratio = dom.ratio.value;
    if (state.ratio === 'custom') dom.width.focus();
    else applyComputedSize();
  });

  dom.resolution.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-value]');
    if (!btn) return;
    state.resolution = btn.dataset.value;
    dom.resolution.querySelectorAll('button').forEach((b) => b.classList.toggle('is-on', b === btn));
    applyComputedSize();
  });

  dom.count.addEventListener('change', () => {
    state.count = Number(dom.count.value);
  });

  dom.modelManualBtn.addEventListener('click', useManualModel);
  dom.modelManual.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      useManualModel();
    }
  });

  const onDim = (which) => () => {
    const input = which === 'w' ? dom.width : dom.height;
    let v = Number(input.value);
    if (!Number.isFinite(v) || v <= 0) return;
    v = clamp(Math.round(v), 64, state.cfg?.options?.max_edge_px ?? 4096);

    if (state.linkLocked && state.height > 0) {
      const k = state.width / state.height;
      if (which === 'w') {
        state.width = v;
        state.height = Math.max(8, Math.round(v / k));
      } else {
        state.height = v;
        state.width = Math.max(8, Math.round(v * k));
      }
      dom.width.value = state.width;
      dom.height.value = state.height;
    } else if (which === 'w') {
      state.width = v;
      dom.width.value = v;
    } else {
      state.height = v;
      dom.height.value = v;
    }

    state.ratio = 'custom';
    dom.ratio.value = 'custom';
    updateRefSizePill();
  };
  dom.width.addEventListener('change', onDim('w'));
  dom.height.addEventListener('change', onDim('h'));

  dom.link.addEventListener('click', () => {
    state.linkLocked = !state.linkLocked;
    dom.link.classList.toggle('is-on', state.linkLocked);
    dom.link.setAttribute('aria-pressed', String(state.linkLocked));
  });

  dom.prompt.addEventListener('input', () => {
    dom.promptCount.textContent = String(dom.prompt.value.length);
  });
  dom.enhance.addEventListener('click', enhancePrompt);
  dom.prompt.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      generate();
    }
  });

  dom.generate.addEventListener('click', generate);

  dom.dropzone.addEventListener('click', () => dom.fileInput.click());
  dom.dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      dom.fileInput.click();
    }
  });
  dom.fileInput.addEventListener('change', (e) => {
    handleFile(e.target.files?.[0]);
    e.target.value = '';
  });

  ['dragenter', 'dragover'].forEach((evt) =>
    dom.canvas.addEventListener(evt, (e) => {
      e.preventDefault();
      dom.canvas.classList.add('is-dragover');
    }),
  );
  ['dragleave', 'drop'].forEach((evt) =>
    dom.canvas.addEventListener(evt, (e) => {
      e.preventDefault();
      if (evt === 'dragleave' && e.relatedTarget && dom.canvas.contains(e.relatedTarget)) return;
      dom.canvas.classList.remove('is-dragover');
    }),
  );
  dom.canvas.addEventListener('drop', (e) => handleFile(e.dataTransfer?.files?.[0]));

  document.addEventListener('paste', (e) => {
    if (confirmDialog.open) return;
    const item = Array.from(e.clipboardData?.items ?? []).find((i) => i.type.startsWith('image/'));
    if (!item) return;
    const file = item.getAsFile();
    if (!file) return;
    if (state.mode === 'ref') handleRefFiles([file]);
  });

  dom.stageTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-view]');
    if (!btn || btn.disabled) return;
    state.view = btn.dataset.view;
    renderStage();
  });

  dom.download.addEventListener('click', () => {
    if (!state.result) return;
    downloadImage(state.result.src, { width: state.result.width, height: state.result.height });
  });

  dom.reset.addEventListener('click', () => {
    if (refState.images.length) {
      refState.images.shift();
      renderRefGrid();
    }
    adoptCanvasImageFromRef(0);
  });

  dom.clearLog.addEventListener('click', () => deleteTasks(dom.messages));

  dom.bannerClose.addEventListener('click', () => setBanner(null));

  // 接入配置弹窗
  [dom.providersBtn, dom.providersBtn2, $('btn-providers-3')].filter(Boolean).forEach((b) => b.addEventListener('click', openProviders));
  dom.providerClose.addEventListener('click', () => {
    dom.providerModal.hidden = true;
  });
  dom.providerModal.addEventListener('click', (e) => {
    if (e.target === dom.providerModal) dom.providerModal.hidden = true;
  });
  dom.providerNew.addEventListener('click', () => {
    editingProviderId = null;
    fillProviderForm(null);
    renderProviderItems(store.providers, store.defaultId);
    dom.pfName.focus();
    pfMsg('');
  });
  dom.pfPreset.addEventListener('change', () => {
    const preset = store.presets.find((p) => p.key === dom.pfPreset.value);
    if (!preset) return;
    const v = preset.value;
    // 套预设不覆盖用户已经写好的名称，避免重名
    if (!dom.pfName.value.trim()) dom.pfName.value = v.name ?? '';
    dom.pfBase.value = v.baseUrl ?? '';
    dom.pfMode.value = v.imageMode ?? 'edits';
    dom.pfTransport.value = v.transport ?? 'multipart';
    dom.pfSize.value = v.sizeFormat ?? 'wxh';
    dom.pfResp.value = v.responseFormat ?? '';
    dom.pfPM.value = v.paths?.models ?? '/v1/models';
    dom.pfPG.value = v.paths?.imageGenerate ?? '/v1/images/generations';
    dom.pfPE.value = v.paths?.imageEdit ?? '/v1/images/edits';
    dom.pfPC.value = v.paths?.chat ?? '/v1/chat/completions';
    dom.pfMask.checked = v.supportsMask ?? true;
    dom.pfN.checked = v.sendN ?? true;
    dom.pfExtra.value = v.extraImageFields ? JSON.stringify(v.extraImageFields) : '';
    pfMsg(`已套用预设：${preset.label}`, 'ok');
  });
  dom.pfSave.addEventListener('click', saveProvider);
  dom.pfTest.addEventListener('click', testProvider);
  dom.pfDetect.addEventListener('click', detectProvider);
  dom.pfFetchModels.addEventListener('click', fetchPfModels);
  dom.pfModelsFilter.addEventListener('input', renderPfModels);
  dom.pfModelsAll.addEventListener('click', () => {
    for (const m of pfModels.all) pfModels.selected.add(m.id);
    renderPfModels();
    updatePfModelsCount();
  });
  dom.pfModelsNone.addEventListener('click', () => {
    pfModels.selected.clear();
    renderPfModels();
    updatePfModelsCount();
  });
  dom.pfDel.addEventListener('click', deleteProvider);
  dom.pfDefault.addEventListener('click', setDefaultProvider);

  // 接口说明
  dom.docBtn.addEventListener('click', () => {
    dom.docModal.hidden = false;
  });
  dom.docClose.addEventListener('click', () => {
    dom.docModal.hidden = true;
  });
  dom.docModal.addEventListener('click', (e) => {
    if (e.target === dom.docModal) dom.docModal.hidden = true;
  });
  document.addEventListener('keydown', (e) => {
    if (confirmDialog.open) return;
    if (e.key === 'Escape') {
      dom.docModal.hidden = true;
      dom.providerModal.hidden = true;
      if (state.abort) state.abort.abort();
    }
  });

  bindEditor();
}

async function init() {
  renderSamples();
  bindEvents();
  renderStage();

  try {
    await loadConfig();
  } catch (err) {
    setBanner('error', '无法读取服务配置', esc(err.message));
    toast(err.message, 'error');
    return;
  }

  if (!state.providers.length) {
    setBanner('warn', '还没有接入配置', '点右上角「接入配置」添加一个网关（Magpie / 火山方舟 / OpenAI 或任何 OpenAI 兼容服务）。');
  }

  await loadModels();
  await checkGateway();

  // 恢复上次的任务流（图片存在服务端磁盘上）
  await loadHistory();

  // 恢复上次所在模式（扩图 / 参考图生成）
  let savedMode = 'outpaint';
  try {
    savedMode = localStorage.getItem(MODE_KEY) || 'outpaint';
  } catch {
    /* ignore */
  }
  renderRefGrid();
  syncRefControls();
  setMode(savedMode);
}

init();
