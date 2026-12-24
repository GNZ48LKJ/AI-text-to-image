/**
 * 极薄的 HTTP 客户端封装：只负责超时与错误归一，不含任何业务判断。
 */
import { E, asAppError } from './errors.js';

export async function fetchWithTimeout(url, init, timeoutMs) {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    return res;
  } catch (err) {
    throw asAppError(err);
  }
}

export async function readJsonSafe(res) {
  const text = await res.text();
  if (!text) return { json: null, text: '' };
  try {
    return { json: JSON.parse(text), text };
  } catch {
    return { json: null, text };
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function assertJson(res, text) {
  if (!text) {
    throw E.upstream('网关返回空响应', { upstreamStatus: res.status });
  }
  throw E.upstream('网关返回了非 JSON 响应', {
    detail: text.slice(0, 300),
    upstreamStatus: res.status,
  });
}