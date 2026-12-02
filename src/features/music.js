/**
 * !mp3 / !music / !song — search once, then download the selected YouTube URL.
 * Provider order lives in src/apis/config.js, not in separate alias branches.
 */
import ytSearch from 'yt-search';
import { ytMp3APIs } from '../apis/config.js';
import { downloadAudioFromApi } from '../apis/audio.js';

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
    let videoUrl = youtubeUrl(input);
    let title = input;
    if (!videoUrl) {
      await sock.sendMessage(jid, { text: `🔍 *Searching for:* _${input}_...` });
      const results = await ytSearch(input);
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
