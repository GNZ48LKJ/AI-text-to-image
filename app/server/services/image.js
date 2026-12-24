/**
 * 上传图片的解码与校验：只接受 data URL / 纯 base64，且校验真实文件头。
 * 不做远程 URL 抓取（避免 SSRF），需要从 URL 取图请在调用方先下载。
 */
import { E } from '../lib/errors.js';
import { probeImageSize } from './imagesize.js';

const SIGNATURES = [
  { mime: 'image/png', test: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { mime: 'image/jpeg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    mime: 'image/webp',
    test: (b) =>
      b.length > 12 &&
      b.toString('ascii', 0, 4) === 'RIFF' &&
      b.toString('ascii', 8, 12) === 'WEBP',
  },
];

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

export function decodeImage(input, { maxBytes, field = 'input.image' }) {
  if (input === undefined || input === null || input === '') return null;

  if (typeof input !== 'string') {
    throw E.validation(`${field} 必须是 base64 字符串或 data URL`);
  }

  let base64 = input;
  let declaredMime = null;
  const dataUrl = /^data:([a-zA-Z0-9/+.-]+);base64,(.*)$/s.exec(input);
  if (dataUrl) {
    declaredMime = dataUrl[1].toLowerCase();
    base64 = dataUrl[2];
  } else if (/^https?:\/\//i.test(input)) {
    throw E.validation(
      `${field} 不接受远程 URL；请先下载图片再以 base64 上传（避免服务端被用作请求代理）`,
    );
  }

  base64 = base64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw E.validation(`${field} 不是合法的 base64 数据`);
  }

  const buffer = Buffer.from(base64, 'base64');
  if (!buffer.length) throw E.validation(`${field} 解码后为空`);

  if (buffer.length > maxBytes) {
    throw E.tooLarge(
      `图片过大：${(buffer.length / 1024 / 1024).toFixed(1)}MB，上限 ${Math.round(maxBytes / 1024 / 1024)}MB`,
      { field, bytes: buffer.length, max_bytes: maxBytes },
    );
  }

  const hit = SIGNATURES.find((s) => s.test(buffer));
  if (!hit) {
    throw E.unsupportedMedia('只支持 PNG / JPEG / WEBP 图片（文件头校验未通过）', { field });
  }
  if (declaredMime && declaredMime !== hit.mime && !(declaredMime === 'image/jpg' && hit.mime === 'image/jpeg')) {
    throw E.unsupportedMedia(
      `声明的类型 ${declaredMime} 与实际文件类型 ${hit.mime} 不一致`,
      { field },
    );
  }

  const meta = probeImageSize(buffer);
  if (!meta) {
    throw E.unsupportedMedia('无法识别图片尺寸，可能文件已损坏', { field });
  }

  return {
    buffer,
    mime: hit.mime,
    ext: EXT[hit.mime],
    bytes: buffer.length,
    width: meta.width,
    height: meta.height,
    filename: `input.${EXT[hit.mime]}`,
    toDataUrl: () => `data:${hit.mime};base64,${buffer.toString('base64')}`,
  };
}