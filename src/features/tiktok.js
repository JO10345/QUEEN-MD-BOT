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

function isValidVideoBuffer(buf, contentType = '') {
  if (!Buffer.isBuffer(buf) || buf.length < 1024) return false;
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('text/html') || ct.includes('application/json') || ct.startsWith('image/')) return false;
  const head = buf.subarray(0, 64).toString('utf8').trim().toLowerCase();
  if (head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('{')) return false;
  return true;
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
      const params = endpoint.includes('tikwm.com') ? { url, hd: 1 } : { url };
      const { data } = await http.get(endpoint, {
        params,
        timeout: 30_000,
        headers: { 'User-Agent': 'Mozilla/5.0' },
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
          const res = await http.get(videoUrl, {
            responseType: 'arraybuffer',
            timeout: 120_000,
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            },
          });
          const buf = Buffer.from(res.data);
          if (!isValidVideoBuffer(buf, res.headers?.['content-type'])) {
            throw new Error('Downloaded file is not a valid video');
          }
          return { result, videoUrl, buffer: buf, endpoint, provider: name };
        } catch (dlErr) {
          lastDlErr = dlErr;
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

  try {
    const { result: r, buffer: buf, provider } = await fetchTikTokVideo(url);
    console.log(`[TIKTOK] downloaded via ${provider}`);
    const title = r.title || r.desc || r.description || r.caption || 'TikTok Video';
    const author = r.author?.nickname || r.author?.unique_id || r.author?.uniqueId ||
      r.nickname || r.username || '';
    const likes = cleanStat(r.digg_count ?? r.like_count ?? r.likes ?? r.stats?.likes ?? r.statistics?.likeCount);
    const plays = cleanStat(r.play_count ?? r.plays ?? r.stats?.plays ?? r.statistics?.playCount);
    const rawDuration = cleanStat(r.duration ?? r.video?.duration);
    const duration = rawDuration ? (/^\d+$/.test(rawDuration) ? `${rawDuration}s` : rawDuration) : '';

    const sizeMb = (buf.length / 1024 / 1024).toFixed(1);
    if (buf.length > 50 * 1024 * 1024) {
      return sock.sendMessage(jid, {
        text: `⚠️ *File too large* (${sizeMb} MB). WhatsApp limit is ~50 MB.`,
      }, { quoted: msg });
    }

    let caption = `🎵 *${title}*`;
    if (author) caption += `\n👤 @${author}`;
    if (duration) caption += `  ⏱️ ${duration}`;
    if (plays) caption += `\n▶️ ${plays} plays`;
    if (likes) caption += `  ❤️ ${likes} likes`;
    caption += `\n📦 ${sizeMb} MB  ·  _No watermark_ ✅`;

    await sock.sendMessage(jid, {
      video: buf,
      caption,
      mimetype: 'video/mp4',
    }, { quoted: msg });
  } catch (err) {
    console.error('[TIKTOK] error:', err.message);
    await sock.sendMessage(jid, {
      text: `❌ *Download failed.*\n_${err.message}_\n\nMake sure the link is a valid TikTok URL and try again.`,
    }, { quoted: msg });
  }
}