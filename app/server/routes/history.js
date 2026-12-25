/**
 * 任务流历史路由
 *
 * 图片走二进制直出（返回 { raw } 交给 index.js 写流），其余都是 JSON。
 */
import fs from 'node:fs';
import { AppError } from '../lib/errors.js';

export function handleListHistory(ctx) {
  return { data: { items: ctx.services.history.list() } };
}

export async function handleAddHistory(ctx) {
  // 请求体已由 index.js 的 handle() 统一读取，这里直接取，不能重复读流
  const body = ctx.body;
  if (!ctx.services.history) throw new AppError('INTERNAL_ERROR', 500, '历史记录未初始化');
  try {
    const item = await ctx.services.history.add(body);
    return { status: 201, data: { item } };
  } catch (err) {
    throw new AppError('VALIDATION_ERROR', 400, err.message || '历史记录保存失败');
  }
}

export function handleClearHistory(ctx) {
  const mode = ctx.url.searchParams.get('mode');
  if (!['outpaint', 'ref'].includes(mode)) throw new AppError('VALIDATION_ERROR', 400, '请选择要清空的任务模式');
  ctx.services.history.clear(mode);
  return { data: { cleared: true } };
}

export function handleDeleteHistory(ctx) {
  const deleted = ctx.services.history.remove(ctx.params.id, ctx.url.searchParams.get('mode'));
  return { data: { deleted } };
}

export async function handleHistoryImage(ctx) {
  return serveHistoryFile(ctx, 'img');
}

export async function handleHistoryThumb(ctx) {
  return serveHistoryFile(ctx, 'thumb');
}

function serveHistoryFile(ctx, kind) {
  const found = ctx.services.history.fileOf(ctx.params.id, kind);
  if (!found) throw new AppError('NOT_FOUND', 404, '历史记录不存在或图片已删除');

  const buffer = fs.readFileSync(found.file);
  return {
    raw: {
      status: 200,
      headers: {
        'Content-Type': found.mime,
        'Content-Length': String(buffer.length),
        // 文件名带 uuid，内容不会变，长缓存即可
        'Cache-Control': 'private, max-age=31536000, immutable',
      },
      buffer,
    },
  };
}
