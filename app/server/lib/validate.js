/**
 * 边界校验：所有外部输入都在这里过一遍，校验失败一次性返回全部问题。
 */
import { E } from './errors.js';

export function createValidator() {
  const issues = [];

  const fail = (field, message) => issues.push({ field, message });

  const api = {
    /** 字符串；required 时不允许空串 */
    string(field, value, { required = false, min = 0, max = Infinity, trim = true, pattern, label } = {}) {
      const name = label ?? field;
      if (value === undefined || value === null || value === '') {
        if (required) fail(field, `${name} 不能为空`);
        return undefined;
      }
      if (typeof value !== 'string') {
        fail(field, `${name} 必须是字符串`);
        return undefined;
      }
      const v = trim ? value.trim() : value;
      if (required && v.length === 0) {
        fail(field, `${name} 不能为空`);
        return undefined;
      }
      if (v.length < min) fail(field, `${name} 至少 ${min} 个字符`);
      if (v.length > max) fail(field, `${name} 最多 ${max} 个字符（当前 ${v.length}）`);
      if (pattern && v && !pattern.test(v)) fail(field, `${name} 格式不合法`);
      return v.length === 0 ? undefined : v;
    },

    /** 整数区间 */
    integer(field, value, { required = false, min = -Infinity, max = Infinity, fallback, label } = {}) {
      const name = label ?? field;
      if (value === undefined || value === null || value === '') {
        if (required) fail(field, `${name} 不能为空`);
        return fallback;
      }
      const n = typeof value === 'string' ? Number(value.trim()) : value;
      if (!Number.isInteger(n)) {
        fail(field, `${name} 必须是整数`);
        return fallback;
      }
      if (n < min || n > max) {
        fail(field, `${name} 需在 ${min} ~ ${max} 之间（当前 ${n}）`);
        return fallback;
      }
      return n;
    },

    number(field, value, { required = false, min = -Infinity, max = Infinity, fallback, label } = {}) {
      const name = label ?? field;
      if (value === undefined || value === null || value === '') {
        if (required) fail(field, `${name} 不能为空`);
        return fallback;
      }
      const n = typeof value === 'string' ? Number(value.trim()) : value;
      if (!Number.isFinite(n)) {
        fail(field, `${name} 必须是数字`);
        return fallback;
      }
      if (n < min || n > max) {
        fail(field, `${name} 需在 ${min} ~ ${max} 之间（当前 ${n}）`);
        return fallback;
      }
      return n;
    },

    oneOf(field, value, allowed, { required = false, fallback, label } = {}) {
      const name = label ?? field;
      if (value === undefined || value === null || value === '') {
        if (required) fail(field, `${name} 不能为空`);
        return fallback;
      }
      const v = String(value);
      if (!allowed.includes(v)) {
        fail(field, `${name} 只支持 ${allowed.join(' / ')}（当前 "${v}"）`);
        return fallback;
      }
      return v;
    },

    boolean(field, value, { fallback = false, label } = {}) {
      const name = label ?? field;
      if (value === undefined || value === null) return fallback;
      if (typeof value === 'boolean') return value;
      if (value === 'true') return true;
      if (value === 'false') return false;
      fail(field, `${name} 必须是布尔值`);
      return fallback;
    },

    array(field, value, { required = false, min = 0, max = Infinity, label } = {}) {
      const name = label ?? field;
      if (!Array.isArray(value)) {
        if (required || value !== undefined) fail(field, `${name} 必须是数组`);
        return undefined;
      }
      if (value.length < min) fail(field, `${name} 至少 ${min} 项`);
      if (value.length > max) fail(field, `${name} 最多 ${max} 项`);
      return value;
    },

    /** 原样透传对象，但限制键数量与值类型，避免把任意结构塞给网关 */
    flatObject(field, value, { maxKeys = 10, label } = {}) {
      const name = label ?? field;
      if (value === undefined || value === null) return {};
      if (typeof value !== 'object' || Array.isArray(value)) {
        fail(field, `${name} 必须是对象`);
        return {};
      }
      const keys = Object.keys(value);
      if (keys.length > maxKeys) {
        fail(field, `${name} 最多 ${maxKeys} 个字段`);
        return {};
      }
      const out = {};
      for (const k of keys) {
        if (!/^[a-zA-Z0-9_.-]{1,40}$/.test(k)) {
          fail(field, `${name} 含非法字段名 "${k}"`);
          continue;
        }
        const v = value[k];
        if (v === undefined) continue;
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          out[k] = v;
        } else {
          fail(field, `${name}.${k} 只支持字符串/数字/布尔值`);
        }
      }
      return out;
    },

    get issues() {
      return issues;
    },

    assert() {
      if (issues.length) {
        const first = issues[0];
        throw E.validation(
          issues.length === 1 ? first.message : `${first.message}（共 ${issues.length} 处参数问题）`,
          issues,
        );
      }
    },
  };

  return api;
}