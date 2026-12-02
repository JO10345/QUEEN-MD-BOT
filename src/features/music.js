/**
 * !mp3 / !music / !song — search once, then download the selected YouTube URL.
 * Provider order lives in src/apis/config.js, not in separate alias branches.
 */
import ytSearch from 'yt-search';
import axios from 'axios';
import { ytMp3APIs, ytSearchAPIs, downloadAudioFromApi } from '../apis/config.js';

export async function searchMusic(query) {
  // Keep the original search first; only recover if it errors or returns empty.
  try {
    const results = await ytSearch(query);
    if (results?.videos?.length) return results;
  } catch (error) {
    console.warn(`[Music search] original search failed (${error.code || 'search/parse error'}); trying fallback`);
  }
  // This verified endpoint returns search metadata as well as a download link.
  // Use only its selected video's title/URL here; downloading stays separate.
  try {
    const { data } = await axios.get('https://api.nexray.eu.cc/downloader/ytplay', {
      params: { q: query }, timeout: 30_000,
    });
    const result = data?.result || data?.data;
    const url = youtubeUrl(result?.url || (result?.id ? `https://youtu.be/${result.id}` : ''));
    if (data?.status !== false && result?.title && url) {
      return { videos: [{ title: result.title, url }] };
    }
  } catch (error) {
    console.warn(`[Music search] nexray failed (${error.response?.status || error.code || 'invalid response'})`);
  }
  const backups = ytSearchAPIs.filter(api => api.enabled)
    .sort((a, b) => Number(b.name === 'hector') - Number(a.name === 'hector'));
  for (const api of backups) {
    try {
      const { data } = await axios.get(api.url, { params: api.params(query), timeout: 20_000 });
      const videos = api.parse(data);
      if (videos.length) return { videos };
    } catch (error) {
      console.warn(`[Music search] ${api.name} failed (${error.response?.status || error.code || 'invalid response'})`);
    }
  }
  throw new Error('Song search is temporarily unavailable');
}

export function youtubeUrl(input) {
  try {
    const url = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
    const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
    const id = host === 'youtu.be' ? url.pathname.split('/')[1] :
      host === 'youtube.com' ? url.searchParams.get('v') ||
        url.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/)?.[1] : '';
    return /^[\w-]{11}$/.test(id || '') ? `https://www.youtube.com/watch?v=${id}` : '';
  } catch { return ''; }
}

export async function downloadMusicAudio(videoUrl, searchQuery = videoUrl) {
  for (const api of ytMp3APIs.filter(provider => provider.enabled)) {
    try {
      const result = await downloadAudioFromApi(api, api.input === 'query' ? searchQuery : videoUrl);
      console.log(`[Music] Downloaded via ${api.name}`);
      return result;
    } catch (error) {
      console.warn(`[Music] ${api.name} failed (${error.response?.status || error.code || 'invalid response'})`);
    }
  }
  throw new Error('All configured audio download providers failed');
}

export async function handleMusic(sock, msg, query, command = 'mp3') {
  const jid = msg.key.remoteJid;
  const input = String(query || '').trim();
  if (input.length < 2) {
    return sock.sendMessage(jid, {
      text: `❌ Usage: *!${command} <song name or YouTube link>*\nExample: *!${command} shape of you*`,
    }, { quoted: msg });
  }
  try {
    // Same search -> selected song title -> download flow as the original bot.
    let videoUrl = youtubeUrl(input);
    let title = input;
    if (!videoUrl) {
      await sock.sendMessage(jid, { text: `🔍 *Searching for:* _${input}_...` });
      const results = await searchMusic(input);
      const video = results?.videos?.[0];
      if (!video) {
        return sock.sendMessage(jid, { text: `❌ No results found for *"${input}"*.` }, { quoted: msg });
      }
      videoUrl = video.url;
      title = video.title;
    }
    await sock.sendMessage(jid, { text: `🎵 *${title}*\n📥 _Downloading audio..._` }, { quoted: msg });
    // All aliases pass the resolved URL, never the original search phrase,
    // to URL-based downloaders.
    const { buf, title: dlTitle, mimetype } = await downloadMusicAudio(videoUrl, videoUrl);
    await sock.sendMessage(jid, { audio: buf, mimetype, ptt: false }, { quoted: msg });
    await sock.sendMessage(jid, {
      text: `✅ *${dlTitle || title}*\n📦 ${(buf.length / 1024 / 1024).toFixed(1)} MB · 🎶 _Enjoy!_`,
    });
  } catch (error) {
    console.error(`[Music] failed (${error.response?.status || error.code || 'download/send error'})`);
    await sock.sendMessage(jid, {
      text: `❌ *Could not download audio for:* _${input}_\n\nTry another track or a direct YouTube link. Providers may be temporarily unavailable.`,
    }, { quoted: msg });
  }
}
