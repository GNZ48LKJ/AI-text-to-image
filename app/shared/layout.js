/**
 * 扩图几何计算（前后端共用，唯一真源）
 *
 * 场景：原图尺寸与目标画布比例不同，需要先算「原图放在哪、四周新增多少像素」，
 * 再用「画布 + 蒙版」告诉模型：哪些像素保留、哪些是新增区域。
 *
 * 约定：
 *   - 原图按 contain 缩放后居中（anchor=center），可改为贴边
 *   - regions 为四条新增区域带（可能重叠于四角），用于判定模型返回的是整图还是局部
 */

export const ANCHORS = ['center', 'left', 'right', 'top', 'bottom'];

export function planOutpaint({ srcW, srcH, targetW, targetH, anchor = 'center' }) {
  const nums = [srcW, srcH, targetW, targetH];
  if (nums.some((n) => !Number.isFinite(n) || n <= 0)) {
    throw new Error('planOutpaint 需要有效的源尺寸与目标尺寸');
  }

  const scale = Math.min(targetW / srcW, targetH / srcH);
  const width = Math.max(1, Math.min(targetW, Math.round(srcW * scale)));
  const height = Math.max(1, Math.min(targetH, Math.round(srcH * scale)));

  let x;
  let y;
  if (anchor === 'left') x = 0;
  else if (anchor === 'right') x = targetW - width;
  else x = Math.round((targetW - width) / 2);

  if (anchor === 'top') y = 0;
  else if (anchor === 'bottom') y = targetH - height;
  else y = Math.round((targetH - height) / 2);

  const sides = {
    left: x,
    top: y,
    right: targetW - width - x,
    bottom: targetH - height - y,
  };

  const regions = [];
  if (sides.left > 0) regions.push({ side: 'left', x: 0, y: 0, width: sides.left, height: targetH });
  if (sides.right > 0) {
    regions.push({ side: 'right', x: x + width, y: 0, width: sides.right, height: targetH });
  }
  if (sides.top > 0) regions.push({ side: 'top', x: 0, y: 0, width: targetW, height: sides.top });
  if (sides.bottom > 0) {
    regions.push({ side: 'bottom', x: 0, y: y + height, width: targetW, height: sides.bottom });
  }

  return {
    canvas: { width: targetW, height: targetH },
    draw: { x, y, width, height },
    sides,
    regions,
    needsExpansion: regions.length > 0,
    scale,
  };
}

/**
 * 由「用户摆放的位置」直接生成布局（支持画布内自由拖动 / 等比缩放）
 * place 为画布像素坐标：{ x, y, width, height }
 */
export function planFromPlace({ canvas, place, srcW, srcH }) {
  const width = Math.max(8, Math.round(place.width));
  const height = Math.max(8, Math.round(place.height));
  const x = Math.round(place.x);
  const y = Math.round(place.y);

  const sides = {
    left: x,
    top: y,
    right: canvas.width - width - x,
    bottom: canvas.height - height - y,
  };

  const regions = [];
  if (sides.left > 0) regions.push({ side: 'left', x: 0, y: 0, width: sides.left, height: canvas.height });
  if (sides.right > 0) {
    regions.push({ side: 'right', x: x + width, y: 0, width: sides.right, height: canvas.height });
  }
  if (sides.top > 0) regions.push({ side: 'top', x: 0, y: 0, width: canvas.width, height: sides.top });
  if (sides.bottom > 0) {
    regions.push({ side: 'bottom', x: 0, y: y + height, width: canvas.width, height: sides.bottom });
  }

  return {
    canvas,
    draw: { x, y, width, height },
    sides,
    regions,
    needsExpansion: regions.length > 0,
    scale: srcW && srcH ? width / srcW : 1,
  };
}

/** 默认摆放：按 contain 居中 */
export function defaultPlace({ canvas, srcW, srcH }) {
  const p = planOutpaint({ srcW, srcH, targetW: canvas.width, targetH: canvas.height });
  return { ...p.draw };
}

const near = (a, b, tol = 2) => Math.abs(a - b) <= tol;

/**
 * 判定网关返回的图是「整画布」还是「新增区域」。
 * kind:
 *   full         —— 尺寸等于目标画布，直接用
 *   patch        —— 尺寸/比例只匹配某一条新增区域，贴到该区域
 *   ambiguous    —— 匹配多条或都不匹配，按面积最大区域尽力贴（前端会提示）
 *   scaled-full  —— 比例等于画布但尺寸不同，等比缩放到画布
 *   unknown      —— 拿不到尺寸（例如网关返回远程 URL）
 */
export function decidePlacement({ canvas, regions = [], patch } = {}) {
  if (!canvas?.width || !canvas?.height || !patch?.width || !patch?.height) {
    return { kind: 'unknown', region: null };
  }
  if (near(patch.width, canvas.width) && near(patch.height, canvas.height)) {
    return { kind: 'full', region: null };
  }

  const patchAspect = patch.width / patch.height;
  const matches = regions.filter((r) => {
    if (near(patch.width, r.width) && near(patch.height, r.height)) return true;
    return Math.abs(r.width / r.height - patchAspect) < 0.02;
  });

  if (matches.length === 1) return { kind: 'patch', region: matches[0] };
  if (matches.length > 1) {
    return { kind: 'ambiguous', region: [...matches].sort((a, b) => b.width * b.height - a.width * a.height)[0] };
  }
  if (Math.abs(patchAspect - canvas.width / canvas.height) < 0.02) {
    return { kind: 'scaled-full', region: null };
  }
  const largest = [...regions].sort((a, b) => b.width * b.height - a.width * a.height)[0] ?? null;
  return { kind: 'ambiguous', region: largest };
}

/** 生成给用户看的一句话说明 */
export function describeSides(sides) {
  if (!sides) return '';
  const parts = [
    ['左', sides.left],
    ['右', sides.right],
    ['上', sides.top],
    ['下', sides.bottom],
  ]
    .filter(([, v]) => v > 0)
    .map(([k, v]) => `${k}${v}px`);
  return parts.length ? `新增 ${parts.join(' / ')}` : '无新增区域（比例一致）';
}
