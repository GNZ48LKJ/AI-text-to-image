/**
 * 尺寸换算：比例 + 分辨率 → 具体像素。
 * 约定：分辨率指「短边」（1K=1024 / 2K=2048 / 4K=4096），与常见扩图工具口径一致。
 */
export const RATIOS = [
  { key: '1:1', label: '1:1', w: 1, h: 1 },
  { key: '3:2', label: '3:2', w: 3, h: 2 },
  { key: '2:3', label: '2:3', w: 2, h: 3 },
  { key: '16:9', label: '16:9', w: 16, h: 9 },
  { key: '9:16', label: '9:16', w: 9, h: 16 },
  { key: '4:3', label: '4:3', w: 4, h: 3 },
  { key: '3:4', label: '3:4', w: 3, h: 4 },
  { key: '21:9', label: '21:9', w: 21, h: 9 },
  { key: '9:21', label: '9:21', w: 9, h: 21 },
];

export const RESOLUTIONS = { '1K': 1024, '2K': 2048, '4K': 4096 };

export const CUSTOM_RATIO = 'custom';

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

function align(v, step) {
  if (step <= 1) return Math.round(v);
  return Math.max(step, Math.round(v / step) * step);
}

export function findRatio(key) {
  return RATIOS.find((r) => r.key === key);
}

/**
 * @param {{ratio?:string, resolution?:string, width?:number, height?:number}} input
 * @param {{maxEdge:number, align:number}} limits
 * @returns {{width:number,height:number,ratio:string,resolution:string,clamped:boolean}}
 */
export function resolveSize(input, limits) {
  const maxEdge = limits.maxEdge ?? 4096;
  const step = limits.align ?? 1;

  let width = input.width;
  let height = input.height;
  let ratioKey = input.ratio ?? '1:1';

  const preset = findRatio(ratioKey);
  const resolution = input.resolution ?? '1K';

  if (!preset) {
    // 自定义：必须给出宽高
    if (!width || !height) {
      const err = new Error('自定义比例需要同时提供 width 与 height');
      err.code = 'SIZE_INCOMPLETE';
      throw err;
    }
    ratioKey = CUSTOM_RATIO;
  } else if (!width || !height) {
    const base = RESOLUTIONS[resolution] ?? RESOLUTIONS['1K'];
    if (preset.w >= preset.h) {
      height = base;
      width = (base * preset.w) / preset.h;
    } else {
      width = base;
      height = (base * preset.h) / preset.w;
    }
    width = align(width, step);
    height = align(height, step);
  } else {
    width = align(width, step);
    height = align(height, step);
  }

  let clamped = false;
  const longest = Math.max(width, height);
  if (longest > maxEdge) {
    const k = maxEdge / longest;
    width = align(width * k, step);
    height = align(height * k, step);
    clamped = true;
  }

  width = clamp(width, 8, maxEdge);
  height = clamp(height, 8, maxEdge);

  return { width, height, ratio: ratioKey, resolution, clamped };
}

export function describeSize(size) {
  return { ...size, label: `${size.width} × ${size.height}` };
}