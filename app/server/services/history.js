/**
 * 任务流历史（落盘）
 *
 * 存在 <dataDir>/history/ 下：
 *   index.json     元数据数组（不含 base64）
 *   <id>.img       结果图原始字节
 *   <id>-thumb.img 输入图缩略图（用于气泡里的预览）
 *
 * 图片和索引分开存，避免把几 MB 的 base64 塞进 JSON。
 * 超出 max 条时删最旧的，同时删对应文件，不会无限长胖。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_IMAGE_BYTES = 12 * 1024 * 1024; // 单图上限，超过不落盘
const MAX_THUMB_BYTES = 2 * 1024 * 1024;

export function createHistoryStore({ dataDir, max = 60, log }) {
  const dir = path.join(dataDir, 'history');
  const indexFile = path.join(dir, 'index.json');
  let items = [];

  const ensureDir = () => fs.mkdirSync(dir, { recursive: true });

  const pathOf = (id, kind = 'img') => path.join(dir, kind === 'thumb' ? `${id}-thumb.img` : `${id}.img`);

  const persist = () => {
    ensureDir();
    const tmp = `${indexFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, items }, null, 2), 'utf8');
    fs.renameSync(tmp, indexFile);
  };

  const load = () => {
    try {
      if (!fs.existsSync(indexFile)) return;
      const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      const raw = Array.isArray(parsed?.items) ? parsed.items : [];
      // 索引在但文件被手动删了，就把这条丢掉
      items = raw.filter((x) => x && x.id && fs.existsSync(pathOf(x.id)));
      for (const item of items) {
        item.mode ??= item.thumb || item.usedMask || item.endpoint?.includes('/edits') ? 'ref' : 'outpaint';
        item.taskId ??= item.id;
      }
    } catch (err) {
      log?.warn('history.load_failed', { message: err?.message });
      items = [];
    }
  };

  const dropFiles = (id) => {
    for (const f of [pathOf(id), pathOf(id, 'thumb')]) {
      try {
        fs.unlinkSync(f);
      } catch {
        /* 文件本来就不在 */
      }
    }
  };

  const discard = (matches) => {
    const removed = items.filter(matches);
    if (!removed.length) return false;
    items = items.filter((item) => !matches(item));
    persist();
    for (const item of removed) dropFiles(item.id);
    return true;
  };

  ensureDir();
  load();

  return {
    /** 最新的在前 */
    list() {
      return items;
    },

    async add(entry) {
      if (!['ref', 'outpaint'].includes(entry.mode)) throw new Error('缺少有效的任务模式');
      const img = entry?.image;
      const b64 = typeof img?.b64 === 'string' ? img.b64.replace(/^data:[^,]*,/, '') : '';
      const url = typeof img?.url === 'string' ? img.url.trim() : '';
      if (!b64 && !url) throw new Error('历史记录缺少图片数据');

      let buf;
      let mime = img.mime || '';

      if (b64) {
        buf = Buffer.from(b64, 'base64');
      } else {
        // 结果图是外链时，浏览器跨域读不了，改由服务端下载保存
        const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
        if (!res.ok) throw new Error(`下载结果图失败（HTTP ${res.status}）`);
        buf = Buffer.from(await res.arrayBuffer());
        if (!mime) mime = (res.headers.get('content-type') || '').split(';')[0].trim();
      }

      if (!buf.length) throw new Error('历史记录图片解码后为空');
      if (buf.length > MAX_IMAGE_BYTES) throw new Error('图片超过 12MB，本次未记入历史');

      const id = crypto.randomUUID();
      ensureDir();
      fs.writeFileSync(pathOf(id), buf);

      let thumb = null;
      const tb64 = typeof entry?.thumb?.b64 === 'string' ? entry.thumb.b64.replace(/^data:[^,]*,/, '') : '';
      if (tb64) {
        const tbuf = Buffer.from(tb64, 'base64');
        if (tbuf.length && tbuf.length <= MAX_THUMB_BYTES) {
          fs.writeFileSync(pathOf(id, 'thumb'), tbuf);
          thumb = { mime: entry.thumb.mime || 'image/jpeg', bytes: tbuf.length };
        }
      }

      const item = {
        id,
        mode: entry.mode,
        taskId: /^[a-f0-9-]{36}$/i.test(entry.taskId) ? entry.taskId : id,
        position: Number(entry.position) || 0,
        at: entry.at || new Date().toISOString(),
        prompt: String(entry.prompt ?? '').slice(0, 2000),
        promptEnabled: entry.promptEnabled !== false,
        providerName: String(entry.providerName ?? '').slice(0, 60),
        model: String(entry.model ?? '').slice(0, 200),
        canvas: entry.canvas ?? null,
        sizeSent: entry.sizeSent ?? null,
        latencyMs: Number(entry.latencyMs) || 0,
        endpoint: String(entry.endpoint ?? '').slice(0, 120),
        usedMask: Boolean(entry.usedMask),
        autoDowngraded: Boolean(entry.autoDowngraded),
        placement: entry.placement ?? null,
        image: { mime: mime || 'image/jpeg', bytes: buf.length },
        thumb,
      };

      items.unshift(item);
      const tasks = new Set(items.filter((other) => other.mode === item.mode).map((other) => other.taskId));
      if (tasks.size > max) {
        const oldest = [...tasks].pop();
        discard((other) => other.mode === item.mode && other.taskId === oldest);
      } else {
        persist();
      }
      return item;
    },

    remove(id, mode) {
      const target = items.find((item) => (!mode || mode === item.mode) && (item.id === id || item.taskId === id));
      return !!target && discard((item) => item.mode === target.mode && item.taskId === target.taskId);
    },

    clear(mode) {
      discard((item) => item.mode === mode);
    },

    /** 取图片文件：{ file, mime } 或 null */
    fileOf(id, kind = 'img') {
      const it = items.find((x) => x.id === id);
      if (!it) return null;
      const file = pathOf(id, kind);
      if (!fs.existsSync(file)) return null;
      const mime = kind === 'thumb' ? it.thumb?.mime || 'image/jpeg' : it.image?.mime || 'image/jpeg';
      return { file, mime };
    },
  };
}
