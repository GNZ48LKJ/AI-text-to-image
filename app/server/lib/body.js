/**
 * 请求体读取：带大小限制，超限返回 413 而不是把内存打爆。
 */
import { E } from './errors.js';

export function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let overflow = false;

    req.on('data', (chunk) => {
      if (overflow) return;
      size += chunk.length;
      if (size > maxBytes) {
        overflow = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (overflow) {
        reject(E.tooLarge(`请求体超过上限 ${Math.round(maxBytes / 1024 / 1024)}MB`));
        return;
      }
      if (!chunks.length) {
        resolve({});
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(E.validation('请求体必须是 JSON 对象'));
          return;
        }
        resolve(parsed);
      } catch {
        reject(E.validation('请求体不是合法 JSON'));
      }
    });

    req.on('error', (err) => reject(E.badRequest(`读取请求体失败：${err.message}`)));
  });
}