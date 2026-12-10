/* 封面本地化缓存 —— 修「第二天重新打开，封面全部不显示」。
 *
 * 根因（2026-11-21 实测）：小红书 CDN 的封面地址是带时效签名的临时 URL：
 *   https://sns-webpic-qc.xhscdn.com/202611121612/<签名>/notes_pre_post/<id>!nc_n_webp_prv_1
 * 路径里 12 位数字是签名签发时刻。一次采集的几百张图共享同一个时间戳，
 * 于是会「同一时刻整批过期」——9 天前的样本 URL 现在返回 403，且换任何
 * Referer、改时间戳、去掉时间戳都无法复活（签名是服务端算的，本地改不了）。
 * 当天能看到只是因为签名还新 + 浏览器 HTTP 缓存；隔天缓存失效、重新请求
 * 就整批 403，表现为封面全是灰块。
 *
 * 修法：别把临时 URL 当持久数据。在采集那一刻（签名还有效）把图片抓下来、
 * 压成小图转 data URL，写进 IndexedDB 的 note.coverData；之后渲染只读本地
 * 数据，远程 cover 仅作兜底。这样隔天、隔月、离线都能显示。
 *
 * 旧数据里已经过期的 URL 无法本地救回，但只要重新采集一次，接口会返回
 * 带新签名的 URL，本模块会自动把封面回填成持久数据。
 */

const MAX_SIDE = 120;                    // 列表封面显示 56×56，120 已够 2x 屏；压小些省库体积
const QUALITY = 0.68;
const FETCH_TIMEOUT_MS = 8000;
const BATCH_DEADLINE_MS = 15000;         // 每页整体预算，别拖住 service worker
const CONCURRENCY = 6;
const MAX_RAW_BYTES = 3 * 1024 * 1024;  // 单张原图异常大就跳过
const MAX_DATAURL_CHARS = 80 * 1024;     // 压缩后仍然过大也跳过

/* 旧数据里可能存着 http://，扩展页是安全上下文会被混合内容拦掉。 */
export function normalizeCoverUrl(u) {
  return String(u || "").trim().replace(/^http:\/\//i, "https://");
}

/* 渲染取图：本地缓存优先，远程 URL 仅兜底（兼容尚未回填的旧数据）。 */
export function resolveCover(n) {
  if (!n) return "";
  return n.coverData || normalizeCoverUrl(n.cover);
}

/* 已有本地封面就不重复下载；压根没有 cover 的也跳过。 */
export function needsCover(n) {
  return !!(n && n.cover && !n.coverData);
}

function blobToDataUrl(blob) {
  const type = blob.type || "image/jpeg";
  if (typeof blob.arrayBuffer !== "function") {
    return Promise.reject(new Error("blob has no arrayBuffer"));
  }
  return blob.arrayBuffer().then((buf) => {
    const bytes = new Uint8Array(buf);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    const b64 =
      typeof btoa === "function"
        ? btoa(bin)
        : typeof Buffer !== "undefined"
          ? Buffer.from(bin, "binary").toString("base64")
          : "";
    if (!b64) throw new Error("no base64 encoder");
    return "data:" + type + ";base64," + b64;
  });
}

/* service worker 里用 OffscreenCanvas 缩到 200px 再编码，单张通常只有几 KB。
 * 不支持的环境（如 Node 测试）直接返回原 blob，功能不受影响。 */
async function shrink(blob) {
  if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap !== "function") {
    return blob;
  }
  let bmp = null;
  try {
    bmp = await createImageBitmap(blob);
    const longest = Math.max(bmp.width, bmp.height) || 1;
    const scale = Math.min(1, MAX_SIDE / longest);
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d");
    if (!ctx) return blob;
    ctx.drawImage(bmp, 0, 0, w, h);
    let out = null;
    try {
      out = await canvas.convertToBlob({ type: "image/webp", quality: QUALITY });
    } catch (e) {
      /* 个别构建不支持 webp 编码，退回 jpeg */
    }
    if (!out || !out.size) {
      out = await canvas.convertToBlob({ type: "image/jpeg", quality: QUALITY });
    }
    return out && out.size && out.size <= blob.size ? out : blob;
  } catch (e) {
    return blob;
  } finally {
    if (bmp && typeof bmp.close === "function") bmp.close();
  }
}

async function fetchImage(url) {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS) : null;
  try {
    const opts = { credentials: "omit" };
    if (ctrl) opts.signal = ctrl.signal;
    const res = await fetch(url, opts);
    if (!res || !res.ok) throw new Error("HTTP " + (res && res.status));
    const blob = await res.blob();
    if (!blob || !blob.size) throw new Error("empty image");
    if (blob.size > MAX_RAW_BYTES) throw new Error("image too large");
    return blob;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/* 限并发 + 整体截止时间，避免一页 30 张全超时把 worker 拖死。 */
async function mapLimit(items, limit, deadline, fn) {
  const out = new Array(items.length).fill(null);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      if (Date.now() > deadline) return;
      const idx = cursor++;
      try {
        out[idx] = await fn(items[idx]);
      } catch (e) {
        out[idx] = null; /* 单张失败不影响其它，也不影响入库 */
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/* 返回 [{ id, coverData }]，由调用方写回数据库。任何失败都静默跳过。 */
export async function cacheCovers(notes) {
  const targets = (notes || []).filter(needsCover);
  if (!targets.length) return [];
  const deadline = Date.now() + BATCH_DEADLINE_MS;
  const patches = await mapLimit(targets, CONCURRENCY, deadline, async (n) => {
    const url = normalizeCoverUrl(n.cover);
    if (!/^https:\/\//i.test(url)) return null;
    const blob = await fetchImage(url);
    const dataUrl = await blobToDataUrl(await shrink(blob));
    if (!dataUrl || dataUrl.length > MAX_DATAURL_CHARS) return null;
    return { id: n.id, coverData: dataUrl };
  });
  return patches.filter(Boolean);
}
