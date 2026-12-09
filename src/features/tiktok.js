/**
 * TikTok Downloader
 *
 * Providers (in fallback order):
 *   1. Nexray TikTok downloader (api.nexray.eu.cc/downloader/tiktok)
 *   2. David Cyril TikTok V2 (apis.davidcyriltech.my.id/download/tiktokv2)
 *   3. David Cyril TikTok Downloader (apis.davidcyriltech.my.id/download/tiktok)
 *   4. TikWM /api fallback
 *
 * Commands:
 *   !tiktok <url>  — download TikTok video without watermark
 *   !tt <url>      — alias
 */

import axios from 'axios';
import { createWriteStream, mkdirSync, unlinkSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMP_DIR = join(__dirname, '..', '..', 'temp');
const MAX_VIDEO_BYTES = 48 * 1024 * 1024; // stay safely under WhatsApp's 50 MB limit
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const TT_APIS = [
  process.env.TIKTOK_API_URL,
  'https://api.nexray.eu.cc/downloader/tiktok',
  'https://apis.davidcyriltech.my.id/download/tiktokv2',
  'https://apis.davidcyriltech.my.id/download/tiktok',
  'https://tikwm.com/api/',
].filter((value, index, values) => value && values.indexOf(value) === index);

const NON_VIDEO_KEYS = new Set([
  'author', 'music', 'music_info', 'audio', 'cover', 'origin_cover',
  'ai_dynamic_cover', 'thumbnail', 'avatar', 'statistics', 'stats',
]);

function isLikelyVideoUrl(value) {
  if (typeof value !== 'string') return false;
  if (!/^(?:https?:\/\/|\/video\/)/i.test(value)) return false;
  if (/\.(?:jpe?g|png|webp|gif|mp3|m4a|wav)(?:$|\?)/i.test(value)) return false;
  return true;
}

function resolveCandidateUrl(url, endpoint = '') {
  if (typeof url === 'string' && url.startsWith('/') && endpoint.includes('tikwm.com')) {
    return `https://www.tikwm.com${url}`;
  }
  return url;
}

export function getTikTokDownloadUrls(result, endpoint = '') {
  if (!result || typeof result !== 'object') return [];
  const found = [];
  const add = url => {
    if (!isLikelyVideoUrl(url)) return;
    const resolved = resolveCandidateUrl(url, endpoint);
    if (!found.includes(resolved)) found.push(resolved);
  };

  // Nexray puts HD/SD under result.alternatives and default video under result.data
  if (result.alternatives && typeof result.alternatives === 'object') {
    add(result.alternatives.hd);
    add(result.alternatives.sd);
    add(result.alternatives.nowm);
  }

  const preferredKeys = [
    'nowm', 'no_watermark', 'noWatermark', 'nowatermark',
    'hdplay', 'hdPlay', 'hd', 'video_no_watermark', 'videoUrl',
    'download_url', 'downloadUrl', 'video', 'play', 'sd', 'data', 'url',
  ];
  for (const key of preferredKeys) {
    const val = result[key];
    if (typeof val === 'string') add(val);
    else if (val && typeof val === 'object' && !Array.isArray(val) && !NON_VIDEO_KEYS.has(key)) {
      for (const nested of getTikTokDownloadUrls(val, endpoint)) add(nested);
    }
  }

  if (Array.isArray(result)) {
    for (const item of result) {
      if (typeof item === 'string') add(item);
      else for (const nested of getTikTokDownloadUrls(item, endpoint)) add(nested);
    }
  } else {
    for (const [key, value] of Object.entries(result)) {
      if (NON_VIDEO_KEYS.has(key) || preferredKeys.includes(key)) continue;
      if (value && typeof value === 'object') {
        for (const nested of getTikTokDownloadUrls(value, endpoint)) add(nested);
      }
    }
  }

  return found;
}

function extractResult(data) {
  const candidate = data?.result ?? data?.results ?? data?.data ?? data?.response ?? data;
  return candidate && typeof candidate === 'object' ? candidate : null;
}

function isBadHead(buf) {
  const head = buf.subarray(0, 64).toString('utf8').trim().toLowerCase();
  return head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('{');
}

function isBadContentType(contentType = '') {
  const ct = String(contentType || '').toLowerCase();
  return ct.includes('text/html') || ct.includes('application/json') || ct.startsWith('image/');
}

function isValidVideoBuffer(buf, contentType = '') {
  if (!Buffer.isBuffer(buf) || buf.length < 1024) return false;
  if (isBadContentType(contentType)) return false;
  if (isBadHead(buf)) return false;
  return true;
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try { unlinkSync(filePath); } catch {}
}

async function streamVideoToTempFile(videoUrl, http, endpoint = '') {
  mkdirSync(TEMP_DIR, { recursive: true });
  const filePath = join(TEMP_DIR, `tiktok-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`);
  const headers = {
    'User-Agent': BROWSER_UA,
    ...(endpoint.includes('tikwm.com') ? { Referer: 'https://www.tikwm.com/' } : {}),
  };

  const res = await http.get(videoUrl, {
    responseType: 'stream',
    timeout: 120_000,
    maxContentLength: MAX_VIDEO_BYTES,
    maxBodyLength: MAX_VIDEO_BYTES,
    headers,
  });

  const contentType = res.headers?.['content-type'] || '';
  if (isBadContentType(contentType)) {
    res.data?.destroy?.();
    throw new Error('Downloaded file is not a valid video');
  }
  const declaredLen = Number(res.headers?.['content-length'] || 0);
  if (declaredLen > MAX_VIDEO_BYTES) {
    res.data?.destroy?.();
    const err = new Error(`File too large (${(declaredLen / 1024 / 1024).toFixed(1)} MB)`);
    err.tooLarge = true;
    throw err;
  }

  // Support both Node Readable streams (real axios) and Buffer/Uint8Array (unit tests)
  if (!res.data || typeof res.data.pipe !== 'function') {
    const buf = Buffer.from(res.data || []);
    if (buf.length > MAX_VIDEO_BYTES) {
      const err = new Error(`File too large (${(buf.length / 1024 / 1024).toFixed(1)} MB)`);
      err.tooLarge = true;
      throw err;
    }
    if (!isValidVideoBuffer(buf, contentType)) {
      throw new Error('Downloaded file is not a valid video');
    }
    return { buffer: buf, sizeBytes: buf.length, filePath: null };
  }

  let total = 0;
  let checkedHead = false;
  try {
    await new Promise((resolve, reject) => {
      const out = createWriteStream(filePath);
      const fail = err => {
        res.data.destroy?.();
        out.destroy();
        reject(err);
      };
      res.data.on('data', chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (!checkedHead) {
          checkedHead = true;
          if (isBadHead(buf)) return fail(new Error('Downloaded file is not a valid video'));
        }
        total += buf.length;
        if (total > MAX_VIDEO_BYTES) {
          const err = new Error(`File too large (> ${(MAX_VIDEO_BYTES / 1024 / 1024).toFixed(0)} MB)`);
          err.tooLarge = true;
          return fail(err);
        }
      });
      res.data.on('error', fail);
      out.on('error', fail);
      out.on('finish', resolve);
      res.data.pipe(out);
    });

    const finalSize = statSync(filePath).size;
    if (finalSize < 1024) {
      throw new Error('Downloaded file is not a valid video');
    }
    return { filePath, sizeBytes: finalSize, buffer: null };
  } catch (err) {
    safeUnlink(filePath);
    throw err;
  }
}

function providerName(endpoint) {
  if (endpoint.includes('nexray')) return 'nexray-tiktok';
  if (endpoint.includes('davidcyril')) return `davidcyril-${endpoint.split('/').pop() || 'tiktok'}`;
  if (endpoint.includes('tikwm.com')) return 'tikwm';
  return endpoint.split('/').pop() || 'provider';
}

export async function fetchTikTokVideo(url, http = axios, endpoints = TT_APIS) {
  const errors = [];
  for (const endpoint of endpoints) {
    const name = providerName(endpoint);
    try {
      const isTikwm = endpoint.includes('tikwm.com');
      const params = isTikwm ? { url, hd: 1 } : { url };
      const headers = {
        'User-Agent': BROWSER_UA,
        Accept: 'application/json, text/plain, */*',
        ...(isTikwm ? { Referer: 'https://www.tikwm.com/', Origin: 'https://www.tikwm.com' } : {}),
      };
      const { data } = await http.get(endpoint, {
        params,
        timeout: 30_000,
        headers,
      });
      if (data?.success === false || data?.status === false || (typeof data?.code === 'number' && data.code !== 0)) {
        throw new Error(data?.msg || data?.message || 'API returned an error');
      }
      const result = extractResult(data);
      const candidates = getTikTokDownloadUrls(result, endpoint);
      if (!candidates.length) throw new Error('API returned no video URL');

      let lastDlErr = null;
      for (const videoUrl of candidates) {
        try {
          const downloaded = await streamVideoToTempFile(videoUrl, http, endpoint);
          return { result, videoUrl, ...downloaded, endpoint, provider: name };
        } catch (dlErr) {
          lastDlErr = dlErr;
          if (dlErr.tooLarge) break;
        }
      }
      throw lastDlErr || new Error('Video download failed');
    } catch (error) {
      errors.push(`${name}: ${error?.message || error}`);
      console.warn(`[TIKTOK] ${name} failed: ${error?.message || error}`);
    }
  }
  throw new Error(`TikTok providers failed (${errors.join(' | ')})`);
}

function cleanStat(value) {
  if (value === null || value === undefined) return '';
  const text = String(value).trim();
  if (!text || /^n\/a$/i.test(text)) return '';
  return text;
}

export async function handleTiktok(sock, msg, args) {
  const jid = msg.key.remoteJid;
  const url = (args || '').trim();

  if (!url) {
    return sock.sendMessage(jid, {
      text:
        `❌ *Usage:* !tiktok <tiktok link>\n\n` +
        `Example:\n` +
        `!tiktok https://vt.tiktok.com/ZSeJ7P56G/\n\n` +
        `Supports: TikTok videos (no watermark)`,
    }, { quoted: msg });
  }

  if (!/tiktok\.com|vm\.tiktok\.com|vt\.tiktok\.com/i.test(url)) {
    return sock.sendMessage(jid, {
      text: `❌ *Invalid URL.*\nPlease send a valid TikTok link.\n\nExample: https://vt.tiktok.com/ZSeJ7P56G/`,
    }, { quoted: msg });
  }

  await sock.sendMessage(jid, { text: `⬇️ *Downloading TikTok video...*\n_Please wait..._` }, { quoted: msg });

  let tempFile = null;
  try {
    const { result: r, filePath, buffer, sizeBytes, provider } = await fetchTikTokVideo(url);
    tempFile = filePath;
    console.log(`[TIKTOK] downloaded via ${provider} (${(sizeBytes / 1024 / 1024).toFixed(1)} MB)`);
    const title = r.title || r.desc || r.description || r.caption || 'TikTok Video';
    const author = r.author?.nickname || r.author?.unique_id || r.author?.uniqueId ||
      r.nickname || r.username || '';
    const likes = cleanStat(r.digg_count ?? r.like_count ?? r.likes ?? r.stats?.likes ?? r.statistics?.likeCount);
    const plays = cleanStat(r.play_count ?? r.plays ?? r.stats?.plays ?? r.statistics?.playCount);
    const rawDuration = cleanStat(r.duration ?? r.video?.duration);
    const duration = rawDuration ? (/^\d+$/.test(rawDuration) ? `${rawDuration}s` : rawDuration) : '';

    const sizeMb = (sizeBytes / 1024 / 1024).toFixed(1);
    let caption = `🎵 *${title}*`;
    if (author) caption += `\n👤 @${author}`;
    if (duration) caption += `  ⏱️ ${duration}`;
    if (plays) caption += `\n▶️ ${plays} plays`;
    if (likes) caption += `  ❤️ ${likes} likes`;
    caption += `\n📦 ${sizeMb} MB  ·  _No watermark_ ✅`;

    await sock.sendMessage(jid, {
      video: filePath ? { url: filePath } : buffer,
      caption,
      mimetype: 'video/mp4',
    }, { quoted: msg });
  } catch (err) {
    console.error('[TIKTOK] error:', err.message);
    await sock.sendMessage(jid, {
      text: `❌ *Download failed.*\n_${err.message}_\n\nMake sure the link is a valid TikTok URL and try again.`,
    }, { quoted: msg });
  } finally {
    safeUnlink(tempFile);
  }
}