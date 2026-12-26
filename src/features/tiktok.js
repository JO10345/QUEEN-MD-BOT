/**
 * TikTok safe-v6: bounded disk download, one delivery at a time, no FFmpeg
 * previews, reclaimable-cache-aware memory guard. Fallback chain: Nexray (loc.cc),
 * TikWM direct MP4, BotCahX, then Siputzx and the older providers.
 */
import axios from 'axios';
import { createWriteStream, mkdirSync, unlinkSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { randomUUID } from 'crypto';

const TEMP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'temp');
const MB = 1024 * 1024;
const MAX_VIDEO_BYTES = 48 * MB;
const DEFAULT_MIN_FREE_MB = 24;
const DOCUMENT_THRESHOLD = 12 * MB;
const BUILD = 'safe-v6';
const BOTCAHX_KEY = process.env.BOTCAHX_API_KEY || 'GMauog6R';
// Public TikWM file route (no API call): <base><video id>.mp4
const TIKWM_DIRECT = 'https://tikwm.com/video/media/play/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
let activeDelivery = false;

function minFreeBytes(env = process.env) {
  const configured = Number(env?.TIKTOK_MIN_FREE_MB);
  if (Number.isFinite(configured) && configured >= 0 && configured <= 512) return Math.round(configured * MB);
  return DEFAULT_MIN_FREE_MB * MB;
}

export const TT_APIS = [
  process.env.TIKTOK_API_URL,
  'https://api.nexray.loc.cc/downloader/tiktok',
  TIKWM_DIRECT,
  // Limited daily quota (shared with Spotify search): use only after free routes.
  'https://api.botcahx.eu.org/api/dowloader/tiktok',
  'https://api.siputzx.my.id/api/d/tiktok',
  'https://api.nexray.eu.cc/downloader/tiktok',
  'https://apis.davidcyriltech.my.id/download/tiktokv2',
  'https://apis.davidcyriltech.my.id/download/tiktok',
  'https://www.tikwm.com/api/',
].filter((value, index, values) => value && values.indexOf(value) === index);

function failure(code, message, phase = '', status = null) {
  return Object.assign(new Error(message), { code, phase, status });
}
function host(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}
function isTikwm(url) { return ['tikwm.com', 'www.tikwm.com'].includes(host(url)); }
function providerName(endpoint) {
  if (endpoint === TIKWM_DIRECT) return 'tikwm-direct';
  if (host(endpoint) === 'api.botcahx.eu.org') return 'botcahx-tiktok';
  if (host(endpoint) === 'api.nexray.loc.cc') return 'nexray-loc-tiktok';
  if (host(endpoint) === 'api.siputzx.my.id') return 'siputzx-tiktok';
  if (host(endpoint) === 'api.nexray.eu.cc') return 'nexray-tiktok';
  if (host(endpoint) === 'apis.davidcyriltech.my.id') {
    return new URL(endpoint).pathname.endsWith('tiktokv2') ? 'davidcyril-tiktokv2' : 'davidcyril-tiktok';
  }
  return isTikwm(endpoint) ? 'tikwm' : 'configured-provider';
}
function safeUnlink(filePath) {
  if (filePath) { try { unlinkSync(filePath); } catch {} }
}

function parseReclaimableCgroupBytes(statText, version) {
  const fields = Object.create(null);
  for (const line of String(statText || '').split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length === 2) {
      const value = Number(parts[1]);
      if (Number.isFinite(value) && value >= 0) fields[parts[0]] = value;
    }
  }
  if (version === 2) return (fields.inactive_file || 0) + (fields.slab_reclaimable || 0);
  return fields.total_inactive_file ?? fields.inactive_file ?? 0;
}

// cgroup usage includes other sessions/processes and reclaimable file cache.
// Subtract reclaimable page cache (same working-set formula used by Docker/K8s)
// so healthy containers with warm disk cache are not falsely blocked.
export function getTikTokMemoryStatus(read = readFileSync, runtime = process) {
  const rssBytes = runtime.memoryUsage().rss;
  for (const [limitFile, usedFile, statFile, version] of [
    ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory.current', '/sys/fs/cgroup/memory.stat', 2],
    ['/sys/fs/cgroup/memory/memory.limit_in_bytes', '/sys/fs/cgroup/memory/memory.usage_in_bytes', '/sys/fs/cgroup/memory/memory.stat', 1],
  ]) {
    try {
      const limit = Number(String(read(limitFile, 'utf8')).trim());
      const used = Number(String(read(usedFile, 'utf8')).trim());
      if (Number.isFinite(limit) && limit > 0 && limit < 2 ** 60 && Number.isFinite(used) && used >= 0) {
        let reclaimableBytes = 0;
        try {
          reclaimableBytes = Math.min(used, parseReclaimableCgroupBytes(read(statFile, 'utf8'), version));
        } catch {}
        const workingSetBytes = Math.max(0, used - reclaimableBytes);
        return { rssBytes, limitBytes: limit, reclaimableBytes, freeBytes: Math.max(0, limit - workingSetBytes) };
      }
    } catch {}
  }
  const available = runtime.availableMemory?.();
  return { rssBytes, limitBytes: null, reclaimableBytes: 0,
    freeBytes: Number.isFinite(available) && available >= 0 ? available : null };
}
function checkMemory() {
  const status = getTikTokMemoryStatus();
  const minFree = minFreeBytes();
  if (status.freeBytes !== null && status.freeBytes < minFree) {
    const freeMB = Math.round(status.freeBytes / MB);
    const rssMB = Math.round(status.rssBytes / MB);
    const limitPart = status.limitBytes ? ` / ${Math.round(status.limitBytes / MB)} MB limit` : '';
    throw failure(
      'TT_MEMORY',
      `Host memory is low (${freeMB} MB free${limitPart}, RSS ${rssMB} MB); TikTok was stopped safely. Try after other jobs finish.`,
    );
  }
  return status;
}

const SKIP = new Set(['author', 'music', 'music_info', 'audio', 'cover', 'origin_cover',
  'ai_dynamic_cover', 'thumbnail', 'avatar', 'statistics', 'stats', 'images', 'wmplay']);
export function getTikTokDownloadUrls(result, endpoint = '') {
  const found = [], seen = new Set();
  function add(value) {
    if (typeof value !== 'string') return;
    if (value.startsWith('/video/') && isTikwm(endpoint)) value = new URL(value, 'https://www.tikwm.com').href;
    let parsed;
    try { parsed = new URL(value); } catch { return; }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return;
    if (parsed.hostname === 'tiktok.com' || parsed.hostname.endsWith('.tiktok.com')) return;
    if (/\.(jpe?g|png|webp|gif|mp3|m4a|wav)$/i.test(parsed.pathname)) return;
    if (!found.includes(parsed.href) && found.length < 6) found.push(parsed.href);
  }
  function walk(value, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 5 || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 12)) typeof item === 'string' ? add(item) : walk(item, depth + 1);
      return;
    }
    // Standard definition first: never require a larger HD variant to succeed.
    add(value.alternatives?.sd);
    add(value.data);
    const keys = ['nowm', 'no_watermark', 'noWatermark', 'nowatermark', 'play', 'sd',
      'video_no_watermark', 'videoUrl', 'download_url', 'downloadUrl', 'video', 'url',
      'hdplay', 'hdPlay', 'hd'];
    for (const key of keys) {
      typeof value[key] === 'string' ? add(value[key]) : walk(value[key], depth + 1);
    }
    add(value.alternatives?.hd);
    for (const [key, nested] of Object.entries(value)) {
      if (!SKIP.has(key) && !keys.includes(key)) walk(nested, depth + 1);
    }
  }
  walk(result);
  return found;
}

function normalizeError(error, phase) {
  error?.response?.data?.destroy?.();
  if (error?.code?.startsWith('TT_')) return error;
  const status = Number(error?.response?.status) || null;
  if (['ENOSPC', 'EDQUOT', 'EACCES', 'EROFS'].includes(error?.code)) {
    return failure('TT_STORAGE', 'Cannot write TikTok temporary files; check available disk space and permissions.', phase);
  }
  if (status) return failure('TT_HTTP', `HTTP ${status}`, phase, status);
  if (['ECONNABORTED', 'ETIMEDOUT', 'ERR_CANCELED', 'ABORT_ERR'].includes(error?.code)) {
    return failure('TT_TIMEOUT', 'Request timed out', phase);
  }
  return failure('TT_NETWORK', 'Network or stream failed', phase);
}
function headersFor(endpoint, api = false) {
  return { 'User-Agent': UA, 'Accept-Encoding': 'identity',
    Accept: api ? 'application/json, text/plain, */*' : 'video/mp4,application/octet-stream;q=0.9,*/*;q=0.5',
    Referer: isTikwm(endpoint) ? 'https://www.tikwm.com/' : 'https://www.tiktok.com/',
  };
}

// Short links (vm./vt.) carry no video id, so read it from their redirects.
// Only tiktok.com hosts are followed.
async function resolveVideoId(url, http, signal) {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    const id = new URL(current).pathname.match(/\/(?:video|v)\/(\d{10,25})/)?.[1];
    if (id) return id;
    const response = await http.get(current, { maxRedirects: 0, timeout: 10_000, responseType: 'stream',
      validateStatus: status => status >= 200 && status < 400,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), headers: { 'User-Agent': UA } });
    response.data?.destroy?.();
    const location = response.headers?.location;
    if (!location) break;
    current = validInput(new URL(location, current).href);
    if (!current) break;
  }
  throw failure('TT_EMPTY', 'Could not read the video id from this link', 'api');
}

async function requestMetadata(endpoint, url, http, signal) {
  if (endpoint === TIKWM_DIRECT) {
    checkMemory();
    const id = await resolveVideoId(url, http, signal);
    return { result: {}, candidates: [`${TIKWM_DIRECT}${id}.mp4`] };
  }
  // The canonical www endpoint and normal form POST are public TikWM API
  // methods. Neither is guaranteed to work on a host that the service blocks.
  const variants = isTikwm(endpoint)
    ? [{ url: 'https://www.tikwm.com/api/', method: 'get' },
      { url: 'https://www.tikwm.com/api/', method: 'post' },
      { url: 'https://tikwm.com/api/', method: 'get' }]
    : [{ url: endpoint, method: 'get' }];
  let last;
  for (const variant of variants) {
    if (signal.aborted) throw failure('TT_TIMEOUT', 'Request timed out', 'api');
    try {
      checkMemory();
      const params = isTikwm(endpoint) ? { url, hd: 0 }
        : host(endpoint) === 'api.botcahx.eu.org' ? { url, apikey: BOTCAHX_KEY } : { url };
      const options = { timeout: 15_000, maxContentLength: MB, maxBodyLength: MB,
        maxRedirects: 4, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        headers: headersFor(endpoint, true) };
      let response;
      if (variant.method === 'post') {
        if (typeof http.post !== 'function') continue;
        options.headers['Content-Type'] = 'application/x-www-form-urlencoded';
        response = await http.post(variant.url, new URLSearchParams(params).toString(), options);
      } else response = await http.get(variant.url, { ...options, params });
      const data = response.data;
      if (!data || typeof data !== 'object' || data.success === false || data.status === false ||
          (data.code !== undefined && Number(data.code) !== 0)) {
        throw failure('TT_API', 'API returned no usable result', 'api');
      }
      const result = data.result ?? data.results ?? data.data ?? data.response ?? data;
      const candidates = getTikTokDownloadUrls(result, endpoint);
      if (!candidates.length) throw failure('TT_EMPTY', 'API returned no video URL', 'api');
      return { result, candidates };
    } catch (error) {
      last = normalizeError(error, 'api');
      if (['TT_MEMORY', 'TT_STORAGE'].includes(last.code)) throw last;
    }
  }
  throw last || failure('TT_API', 'API returned no usable result', 'api');
}

async function streamVideoToTempFile(videoUrl, http, endpoint, signal, maxBytes) {
  checkMemory();
  let source;
  const filePath = join(TEMP_DIR, `tiktok-${randomUUID()}.mp4`);
  try {
    const response = await http.get(videoUrl, {
      responseType: 'stream', timeout: 45_000, maxContentLength: maxBytes,
      maxBodyLength: maxBytes, maxRedirects: 4, decompress: false,
      signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
      headers: headersFor(endpoint),
    });
    source = response.data;
    const type = String(response.headers?.['content-type'] || '').toLowerCase();
    if (/text\/|json|image\/|audio\//.test(type)) throw failure('TT_INVALID', 'Media server returned a page instead of an MP4', 'media');
    const declared = Number(response.headers?.['content-length'] || 0);
    if (declared > maxBytes) throw failure('TT_SIZE', 'Video exceeds the 48 MB safety limit', 'media');
    // Some adapters return a Buffer even for stream requests. Do not copy it.
    if (Buffer.isBuffer(source) || source instanceof Uint8Array) source = Readable.from([source]);
    if (!source || typeof source.pipe !== 'function') throw failure('TT_INVALID', 'No media stream returned', 'media');
    mkdirSync(TEMP_DIR, { recursive: true });
    let bytes = 0, prefix = Buffer.alloc(0), checked = false, nextMemoryCheck = 4 * MB;
    const validator = new Transform({
      transform(chunk, _encoding, done) {
        try {
          bytes += chunk.length;
          if (bytes > maxBytes) throw failure('TT_SIZE', 'Video exceeds the 48 MB safety limit', 'media');
          if (!checked) {
            prefix = Buffer.concat([prefix, chunk.subarray(0, Math.max(0, 12 - prefix.length))]);
            if (prefix.length === 12) {
              if (prefix.subarray(4, 8).toString('ascii') !== 'ftyp') {
                throw failure('TT_INVALID', 'Media server returned invalid MP4 bytes', 'media');
              }
              checked = true;
            }
          }
          if (bytes >= nextMemoryCheck) { checkMemory(); nextMemoryCheck = bytes + 4 * MB; }
          done(null, chunk);
        } catch (error) { done(error); }
      },
      flush(done) {
        done(!checked || bytes < 1024 || (declared > 0 && bytes !== declared)
          ? failure('TT_TRUNCATED', 'Incomplete video download', 'media') : null);
      },
    });
    // pipeline handles backpressure, aborted responses and premature close,
    // and waits for file handles to close before cleanup or another provider.
    await pipeline(source, validator, createWriteStream(filePath, { flags: 'wx' }), { signal });
    return { filePath, sizeBytes: bytes, buffer: null };
  } catch (error) {
    source?.destroy?.();
    safeUnlink(filePath);
    throw normalizeError(error, 'media');
  }
}

export async function fetchTikTokVideo(url, http = axios, endpoints = TT_APIS, { maxBytes = MAX_VIDEO_BYTES } = {}) {
  const attempts = [], signal = AbortSignal.timeout(150_000);
  for (const endpoint of endpoints) {
    const provider = providerName(endpoint);
    let phase = 'api';
    try {
      const { result, candidates } = await requestMetadata(endpoint, url, http, signal);
      let last;
      phase = 'media';
      for (const videoUrl of candidates) {
        try {
          const downloaded = await streamVideoToTempFile(videoUrl, http, endpoint, signal, Math.min(maxBytes, MAX_VIDEO_BYTES));
          return { result, videoUrl, ...downloaded, endpoint, provider };
        } catch (error) {
          last = error;
          if (['TT_MEMORY', 'TT_STORAGE'].includes(error.code)) throw error;
          if (signal.aborted) break;
          // Try smaller alternate variants even when the first is too large.
        }
      }
      throw last || failure('TT_EMPTY', 'No video could be downloaded', phase);
    } catch (error) {
      const reason = normalizeError(error, phase);
      if (['TT_MEMORY', 'TT_STORAGE'].includes(reason.code)) throw reason;
      attempts.push({ provider, phase: reason.phase || phase, message: reason.message, status: reason.status });
      console.warn(`[TIKTOK ${BUILD}] ${provider} ${reason.phase || phase}: ${reason.message}`);
      if (signal.aborted) break;
    }
  }
  throw Object.assign(failure('TT_PROVIDERS', 'All TikTok providers failed'), { attempts });
}

function validInput(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        !(url.hostname === 'tiktok.com' || url.hostname.endsWith('.tiktok.com'))) return null;
    url.hash = '';
    return url.href;
  } catch { return null; }
}
function describeFailure(error) {
  if (error.code === 'TT_MEMORY' || error.code === 'TT_STORAGE') return error.message;
  if (error.code === 'TT_PROVIDERS') {
    const detail = error.attempts.map(item => `${item.provider} ${item.phase}: ${item.message}`).join('\n');
    return `${detail}\n\nProviders may be unavailable or block this host. This does not prove the TikTok link is invalid.`;
  }
  return 'Video upload failed after downloading. Check the WhatsApp connection and available host memory.';
}

export async function handleTiktok(sock, msg, args, { http = axios, endpoints = TT_APIS } = {}) {
  const jid = msg.key.remoteJid, url = validInput(args);
  if (!url) return sock.sendMessage(jid, { text: '❌ Send a valid TikTok link with !tiktok or !tt.' }, { quoted: msg });
  if (activeDelivery) return sock.sendMessage(jid, {
    text: '⏳ Another TikTok download/upload is running. Please try again when it finishes.',
  }, { quoted: msg });
  // Reserve before any await and hold through upload + cleanup, across accounts.
  activeDelivery = true;
  let tempFile;
  try {
    const memory = checkMemory();
    console.log(`[TIKTOK ${BUILD}] starting; RSS=${Math.round(memory.rssBytes / MB)}MB; free=${memory.freeBytes === null ? 'unknown' : Math.round(memory.freeBytes / MB) + 'MB'}${memory.limitBytes ? '; limit=' + Math.round(memory.limitBytes / MB) + 'MB' : ''}${memory.reclaimableBytes ? '; cache=' + Math.round(memory.reclaimableBytes / MB) + 'MB' : ''}`);
    await sock.sendMessage(jid, { text: `⬇️ *Downloading TikTok video…* (${BUILD})\nStandard quality • one job at a time • no preview processing` }, { quoted: msg });
    const downloaded = await fetchTikTokVideo(url, http, endpoints);
    tempFile = downloaded.filePath;
    checkMemory();
    const r = downloaded.result;
    const title = String(r.title || r.desc || r.description || 'TikTok Video').slice(0, 1500);
    const caption = `🎵 *${title}*\n📦 ${(downloaded.sizeBytes / MB).toFixed(1)} MB`;
    const media = { url: tempFile };
    const asDocument = downloaded.sizeBytes >= DOCUMENT_THRESHOLD;
    // Explicitly supply an empty thumbnail: Baileys otherwise starts FFmpeg
    // even for local files. Large files are delivered as MP4 documents.
    await sock.sendMessage(jid, {
      ...(asDocument ? { document: media, fileName: 'TikTok.mp4' } : { video: media }),
      mimetype: 'video/mp4', jpegThumbnail: Buffer.alloc(0),
      caption: caption + (asDocument ? '\nSent as a video file to reduce processing.' : ''),
    }, { quoted: msg, mediaUploadTimeoutMs: 60_000 });
    console.log(`[TIKTOK ${BUILD}] delivered ${downloaded.sizeBytes} bytes via ${downloaded.provider}`);
  } catch (error) {
    console.warn(`[TIKTOK ${BUILD}] ${error.code?.startsWith('TT_') ? error.code : 'TT_UPLOAD'}`);
    await sock.sendMessage(jid, {
      text: `❌ *TikTok download/delivery failed* (${BUILD})\n${describeFailure(error)}`,
    }, { quoted: msg });
  } finally {
    safeUnlink(tempFile);
    activeDelivery = false;
  }
}
