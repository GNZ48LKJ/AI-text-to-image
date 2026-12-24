/**
 * 类型化错误体系：对外只暴露规范化结构，绝不返回堆栈或内部细节。
 */

export class AppError extends Error {
  constructor(code, status, message, options = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.detail = options.detail;
    this.retryable = Boolean(options.retryable);
    this.upstreamStatus = options.upstreamStatus;
    this.expose = options.expose !== false;
    if (options.cause) this.cause = options.cause;
  }

  toPayload() {
    const payload = { code: this.code, message: this.message, retryable: this.retryable };
    if (this.detail !== undefined) payload.detail = this.detail;
    if (this.upstreamStatus !== undefined) payload.upstream_status = this.upstreamStatus;
    return payload;
  }
}

export const E = {
  validation(message = '参数校验失败', detail) {
    return new AppError('VALIDATION_ERROR', 422, message, { detail, retryable: false });
  },
  badRequest(message, detail) {
    return new AppError('BAD_REQUEST', 400, message, { detail, retryable: false });
  },
  tooLarge(message, detail) {
    return new AppError('PAYLOAD_TOO_LARGE', 413, message, { detail, retryable: false });
  },
  unsupportedMedia(message, detail) {
    return new AppError('UNSUPPORTED_MEDIA_TYPE', 415, message, { detail, retryable: false });
  },
  notFound(message = '接口不存在') {
    return new AppError('NOT_FOUND', 404, message, { retryable: false });
  },
  notConfigured(message = '网关尚未配置') {
    return new AppError('GATEWAY_NOT_CONFIGURED', 503, message, {
      detail: '请在 .env 中设置 GATEWAY_BASE_URL 与 GATEWAY_API_KEY，然后重启服务。',
      retryable: false,
    });
  },
  rateLimited(message = '网关限流，请稍后重试', options = {}) {
    return new AppError('RATE_LIMITED', 429, message, { retryable: true, ...options });
  },
  upstreamAuth(message = '网关鉴权失败', options = {}) {
    return new AppError('UPSTREAM_UNAUTHORIZED', 502, message, { retryable: false, ...options });
  },
  upstreamRejected(message = '网关拒绝了该请求', options = {}) {
    return new AppError('UPSTREAM_REJECTED', 400, message, { retryable: false, ...options });
  },
  upstreamPath(message = '网关接口路径不存在', options = {}) {
    return new AppError('UPSTREAM_PATH_NOT_FOUND', 502, message, { retryable: false, ...options });
  },
  upstreamModelNotFound(message = '模型不存在或当前网关未提供该模型', options = {}) {
    return new AppError('UPSTREAM_MODEL_NOT_FOUND', 502, message, { retryable: false, ...options });
  },
  timeout(message = '网关响应超时', options = {}) {
    return new AppError('UPSTREAM_TIMEOUT', 504, message, { retryable: true, ...options });
  },
  unreachable(message = '无法连接网关', options = {}) {
    return new AppError('UPSTREAM_UNREACHABLE', 502, message, { retryable: true, ...options });
  },
  upstream(message = '网关返回异常', options = {}) {
    return new AppError('UPSTREAM_ERROR', 502, message, { retryable: true, ...options });
  },
  internal(message = '服务内部错误', options = {}) {
    return new AppError('INTERNAL_ERROR', 500, message, { retryable: false, ...options });
  },
};

export function asAppError(err) {
  if (err instanceof AppError) return err;
  if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return E.timeout();
  }
  if (err && /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up/i.test(String(err.message))) {
    return E.unreachable('无法连接网关，请确认 GATEWAY_BASE_URL 可访问且服务已启动');
  }
  return E.internal();
}

export function truncate(value, max = 400) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
