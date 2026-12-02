import axios from 'axios';

export const MAX_AUDIO_BYTES = 50 * 1024 * 1024;
const UA = 'Mozilla/5.0 Queen-MD-Bot/3.1';

function httpUrl(value) {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value.trim());
    if (!['https:', 'http:'].includes(url.protocol)) return '';
    // A track/watch page is metadata, not a downloadable audio file.
    if (/(^|\.)(spotify\.com|scdn\.co|youtube\.com|youtu\.be)$/i.test(url.hostname)) return '';
    return url.href;
  } catch { return ''; }
}

export function parseAudioDownload(data) {
  if (data?.success === false || data?.status === false ||
      (typeof data?.status === 'number' && data.status >= 400) || data?.error) {
    throw new Error('Audio provider reported a failed request');
  }
  // Prefer download fields over metadata URLs. Do not scan arbitrary fields:
  // cover/thumbnail/source URLs used to be mistaken for the audio file.
  function find(value, depth = 0) {
    if (!value || depth > 6) return '';
    if (typeof value === 'string') return httpUrl(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = find(item, depth + 1);
        if (found) return found;
      }
      return '';
    }
    if (typeof value !== 'object') return '';
    const fields = [
      'downloadlink', 'download_link', 'downloadurl', 'download_url',
      'audiourl', 'audio_url', 'streamurl', 'stream_url',
      'mp3', 'audio', 'download', 'downloads', 'result', 'data', 'url', 'link',
    ];
    for (const field of fields) {
      for (const [key, child] of Object.entries(value)) {
        if (key.toLowerCase() !== field) continue;
        const found = find(child, depth + 1);
        if (found) return found;
      }
    }
    return '';
  }
  const downloadUrl = find(data);
  if (!downloadUrl) throw new Error('Provider returned no audio download URL');
  return {
    downloadUrl,
    title: data?.result?.title || data?.data?.title || data?.title || '',
  };
}

export function inspectAudio(buffer, contentType = '') {
  if (!Buffer.isBuffer(buffer) || buffer.length < 5_000) {
    throw new Error('Audio file was empty or too small');
  }
  if (buffer.length > MAX_AUDIO_BYTES) throw new Error('Audio exceeds the 50 MB bot limit');
  const head = buffer.subarray(0, 300).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (/^(?:<|\{|\[)/.test(head)) throw new Error('Provider returned HTML/JSON instead of audio');
  const mime = String(contentType).split(';')[0].trim().toLowerCase();
  let detected = '';
  if (buffer.subarray(0, 3).toString() === 'ID3' ||
      (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)) detected = 'audio/mpeg';
  if (buffer.subarray(4, 8).toString() === 'ftyp') detected = 'audio/mp4';
  if (buffer.subarray(0, 4).toString() === 'OggS') detected = 'audio/ogg';
  if (buffer.subarray(0, 4).toString() === 'fLaC') detected = 'audio/flac';
  if (buffer.subarray(0, 4).toString() === 'RIFF' &&
      buffer.subarray(8, 12).toString() === 'WAVE') detected = 'audio/wav';
  if (!detected && !mime.startsWith('audio/')) throw new Error('Provider returned an invalid audio file');
  return mime.startsWith('audio/') ? mime : detected;
}

export function davidHeaders() {
  const key = (process.env.DAVID_API_KEY || '').trim();
  // Public requests currently work too. A missing key must not disable them.
  return key ? { 'X-API-Key': key } : {};
}

export async function downloadAudioFromApi(api, input) {
  const response = await axios.get(api.url, {
    params: api.params(input),
    headers: { 'User-Agent': UA, ...(api.david ? davidHeaders() : {}) },
    responseType: 'arraybuffer',
    timeout: 45_000,
    maxContentLength: MAX_AUDIO_BYTES,
    maxBodyLength: MAX_AUDIO_BYTES,
  });
  const raw = Buffer.from(response.data);
  const contentType = response.headers?.['content-type'] || '';
  // Some documented endpoints return binary audio, others a JSON link.
  let parsed;
  const text = raw.toString('utf8').replace(/^\uFEFF/, '').trim();
  if (/^[{[]/.test(text)) {
    let payload;
    try { payload = JSON.parse(text); } catch { throw new Error('Provider returned invalid JSON'); }
    parsed = (api.parse || parseAudioDownload)(payload);
  } else if (/^https?:\/\/\S+$/i.test(text)) {
    parsed = parseAudioDownload(text);
  } else {
    return { buf: raw, title: '', mimetype: inspectAudio(raw, contentType) };
  }
  if (!httpUrl(parsed.downloadUrl)) throw new Error('Provider returned an invalid download URL');
  const audio = await axios.get(parsed.downloadUrl, {
    headers: { 'User-Agent': UA },
    responseType: 'arraybuffer',
    timeout: 120_000,
    maxContentLength: MAX_AUDIO_BYTES,
    maxBodyLength: MAX_AUDIO_BYTES,
  });
  const buf = Buffer.from(audio.data);
  return { buf, title: parsed.title || '', mimetype: inspectAudio(buf, audio.headers?.['content-type']) };
}
