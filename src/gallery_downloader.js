// Gallery Image Downloader & Zero-Dependency PKZIP (Store Mode) Builder
import { getProxiedImageUrl } from './image_preview.js';

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function disambiguateName(rawName, usedNames) {
  const clean = String(rawName || 'image.jpg').trim() || 'image.jpg';
  if (!usedNames.has(clean.toLowerCase())) {
    usedNames.add(clean.toLowerCase());
    return clean;
  }
  const dot = clean.lastIndexOf('.');
  const base = dot > 0 ? clean.slice(0, dot) : clean;
  const ext = dot > 0 ? clean.slice(dot) : '';
  let n = 2;
  while (usedNames.has(`${base}_${n}${ext}`.toLowerCase())) {
    n++;
  }
  const unique = `${base}_${n}${ext}`;
  usedNames.add(unique.toLowerCase());
  return unique;
}

export function buildStoreZip(entries) {
  const encoder = new TextEncoder();
  const usedNames = new Set();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries || []) {
    const data = entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data);
    const name = disambiguateName(entry.name, usedNames);
    const nameBytes = encoder.encode(name);
    const sum = crc32(data);
    const size = data.byteLength;

    // Local file header (30 bytes + filename)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true);         // Version needed (2.0)
    lv.setUint16(6, 0x0800, true);     // General purpose bit flag (UTF-8)
    lv.setUint16(8, 0, true);          // Compression method (0 = Store)
    lv.setUint16(10, 0, true);         // Mod time
    lv.setUint16(12, 0, true);         // Mod date
    lv.setUint32(14, sum, true);       // CRC-32
    lv.setUint32(18, size, true);      // Compressed size
    lv.setUint32(22, size, true);      // Uncompressed size
    lv.setUint16(26, nameBytes.length, true); // Filename length
    lv.setUint16(28, 0, true);         // Extra field length
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, data);

    // Central directory header (46 bytes + filename)
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central file header signature
    cv.setUint16(4, 20, true);         // Version made by
    cv.setUint16(6, 20, true);         // Version needed
    cv.setUint16(8, 0x0800, true);     // UTF-8 flag
    cv.setUint16(10, 0, true);         // Store
    cv.setUint16(12, 0, true);         // Mod time
    cv.setUint16(14, 0, true);         // Mod date
    cv.setUint32(16, sum, true);       // CRC-32
    cv.setUint32(20, size, true);      // Compressed size
    cv.setUint32(24, size, true);      // Uncompressed size
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);         // Extra length
    cv.setUint16(32, 0, true);         // Comment length
    cv.setUint16(34, 0, true);         // Disk number
    cv.setUint16(36, 0, true);         // Internal attrs
    cv.setUint32(38, 0, true);         // External attrs
    cv.setUint32(42, offset, true);    // Local header offset
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.byteLength + size;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); // End of central directory signature
  ev.setUint16(4, 0, true);          // Disk number
  ev.setUint16(6, 0, true);          // Disk where CD starts
  ev.setUint16(8, centralParts.length, true);
  ev.setUint16(10, centralParts.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);         // Comment length

  const totalSize = offset + centralSize + eocd.byteLength;
  const out = new Uint8Array(totalSize);
  let pos = 0;
  for (const part of localParts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  for (const part of centralParts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  out.set(eocd, pos);
  return out;
}

export function sanitizeFilenamePart(text, maxLen = 40) {
  const cleaned = String(text || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, '_')
    .replace(/^[._]+|[._]+$/g, '');
  if (!cleaned) return '';
  return Array.from(cleaned).slice(0, maxLen).join('');
}

const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
  'image/svg+xml': '.svg',
};

export function inferImageExtension(url, contentType = '') {
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (MIME_TO_EXT[mime]) return MIME_TO_EXT[mime];
  try {
    const parsed = new URL(url);
    const match = parsed.pathname.match(/(\.(?:jpe?g|png|gif|webp|bmp|avif|svg))$/i);
    if (match) {
      const ext = match[1].toLowerCase();
      return ext === '.jpeg' ? '.jpg' : ext;
    }
  } catch {}
  return '.jpg';
}

export function buildGalleryImageFilename(item, index, contentType = '') {
  const num = String(index + 1).padStart(2, '0');
  const ext = inferImageExtension(item?.url || '', contentType);
  let label = 'image';
  if (item?.section === 'body') {
    label = '本文';
  } else if (item?.floor != null || item?.user) {
    const floorPart = item.floor != null ? `${item.floor}F` : '';
    const userPart = sanitizeFilenamePart(item.user || '', 20);
    label = [floorPart, userPart].filter(Boolean).join('_') || '推文';
  }
  let hashPart = '';
  try {
    const parsed = new URL(item?.url || '');
    const stem = (parsed.pathname.split('/').pop() || '').replace(/\.[a-z0-9]+$/i, '');
    hashPart = sanitizeFilenamePart(stem, 16);
  } catch {}
  return `${num}_${[label, hashPart].filter(Boolean).join('_')}${ext}`;
}

export function buildGalleryZipFilename(article, count) {
  const board = sanitizeFilenamePart(article?.board && article.board !== 'BBS' ? article.board : '', 24);
  const title = sanitizeFilenamePart(article?.title || 'waterball_images', 36);
  const parts = [board, title || 'images', `${count}張`].filter(Boolean);
  return `${parts.join('_')}.zip`;
}

async function fetchOnce(targetUrl, fetchFn, timeoutMs, maxBytes) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(targetUrl, {
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
    if (!res?.ok) throw new Error(`HTTP ${res?.status || 'error'}`);
    const contentType = res.headers?.get?.('content-type') || '';
    const lowerMime = contentType.split(';')[0].trim().toLowerCase();
    if (lowerMime.includes('text/html') || lowerMime.includes('application/xhtml')) {
      throw new Error('Response is HTML instead of image');
    }
    const contentLength = Number(res.headers?.get?.('content-length') || 0);
    if (contentLength > maxBytes) {
      throw new Error('Image exceeds size limit');
    }
    const buf = await res.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (bytes.byteLength === 0) throw new Error('Empty response');
    if (bytes.byteLength > maxBytes) throw new Error('Image exceeds size limit');
    return { bytes, contentType };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchImageBytes(url, {
  fetchFn = globalThis.fetch,
  getProxyUrl = getProxiedImageUrl,
  timeoutMs = 15000,
  maxBytes = 25 * 1024 * 1024,
} = {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('無效的圖片網址');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('不支援的圖片協定');
  }
  if (typeof fetchFn !== 'function') {
    throw new Error('目前環境不支援下載圖片');
  }

  try {
    return await fetchOnce(parsed.href, fetchFn, timeoutMs, maxBytes);
  } catch (directErr) {
    const proxied = typeof getProxyUrl === 'function' ? getProxyUrl(parsed.href) : '';
    if (!proxied || proxied === parsed.href) {
      throw directErr;
    }
    return await fetchOnce(proxied, fetchFn, timeoutMs, maxBytes);
  }
}

export function triggerBlobDownload(blob, filename, doc = globalThis.document) {
  if (!doc?.createElement || typeof URL?.createObjectURL !== 'function') {
    throw new Error('目前環境不支援檔案下載');
  }
  const url = URL.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = url;
  a.download = filename;
  doc.body?.appendChild?.(a);
  a.click?.();
  a.remove?.();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export async function downloadGalleryItems(items, {
  article = null,
  fetchFn = globalThis.fetch,
  getProxyUrl = getProxiedImageUrl,
  onProgress = null,
  triggerDownload = triggerBlobDownload,
  concurrency = 3,
} = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) {
    return { saved: 0, failed: 0, mode: 'none', filename: '' };
  }

  const total = list.length;
  const results = new Array(total).fill(null);
  let nextIdx = 0;
  let done = 0;
  let saved = 0;
  let failed = 0;

  const workerCount = Math.max(1, Math.min(concurrency, total));
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIdx < total) {
      const idx = nextIdx++;
      const item = list[idx];
      try {
        const fetched = await fetchImageBytes(item.url, { fetchFn, getProxyUrl });
        results[idx] = {
          name: buildGalleryImageFilename(item, idx, fetched.contentType),
          data: fetched.bytes,
          contentType: fetched.contentType || 'application/octet-stream',
        };
        saved++;
      } catch {
        failed++;
      } finally {
        done++;
        onProgress?.({ done, total, saved, failed });
      }
    }
  });
  await Promise.all(workers);

  const succeeded = results.filter(Boolean);
  if (succeeded.length === 0) {
    throw new Error('所有圖片皆無法下載（可能已失效或遭圖床阻擋）');
  }

  if (succeeded.length === 1) {
    const single = succeeded[0];
    const blob = new Blob([single.data], { type: single.contentType });
    triggerDownload(blob, single.name);
    return { saved: 1, failed, mode: 'single', filename: single.name };
  }

  const zipBytes = buildStoreZip(succeeded);
  const zipName = buildGalleryZipFilename(article, succeeded.length);
  const zipBlob = new Blob([zipBytes], { type: 'application/zip' });
  triggerDownload(zipBlob, zipName);
  return { saved: succeeded.length, failed, mode: 'zip', filename: zipName };
}
