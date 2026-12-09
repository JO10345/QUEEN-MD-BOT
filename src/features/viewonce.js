/**
 * View Once Bypass
 *
 * Two modes:
 *  1. Auto-capture: When enabled, any incoming view-once is re-sent automatically
 *  2. Manual (!vv): Reply to a view-once message with !vv to reveal it on demand
 */

import {
  downloadMediaMessage,
  downloadContentFromMessage,
  proto,
} from '@whiskeysockets/baileys';
import { getState, setState, getSessionId } from './state.js';
import { unwrapMessage, messageContext, jidIdentity } from './chatbot.js';

export function isViewOnceEnabled() { return getState('viewonce', false); }
export function setViewOnce(v)      { setState('viewonce', v); }

const silentLogger = {
  info: () => {}, error: () => {}, warn: () => {}, debug: () => {},
  trace: () => {},
  child: () => silentLogger,
};
// Keep only original encrypted-media metadata, not downloaded photos/voices.
// Quoted copies often omit mediaKey/directPath. Never share these across accounts.
const originals = new Map();
const capturedIds = new Map();
const CACHE_TTL = 60 * 60 * 1000;
const MAX_MEDIA_BYTES = 64 * 1024 * 1024;
const scopeFor = sock => getSessionId() || jidIdentity(sock.user?.id || sock.user?.lid);
const cacheKey = (scope, chat, id) => JSON.stringify([scope, jidIdentity(chat), id]);
function pairedJid(value) {
  if (!value) return '';
  const raw = String(value);
  if (raw.includes('@')) {
    const at = raw.lastIndexOf('@');
    return `${raw.slice(0, at).split(':')[0]}@${raw.slice(at + 1)}`;
  }
  const digits = raw.replace(/\D/g, '');
  return digits ? `${digits}@s.whatsapp.net` : '';
}
function pairedOwnerJid(sock) {
  return pairedJid(sock?.user?.phoneNumber) ||
    pairedJid(sock?.user?.id) ||
    pairedJid(sock?.user?.lid) ||
    pairedJid(getSessionId());
}
function mediaKeyLength(value) {
  if (typeof value === 'string') return Buffer.from(value, 'base64').length;
  if (value?.type === 'Buffer' && Array.isArray(value.data)) return value.data.length;
  return value?.length || 0;
}
function metadataScore(message) {
  const media = message?.imageMessage || message?.videoMessage || message?.audioMessage;
  return media ? (mediaKeyLength(media.mediaKey) === 32 ? 10 : 0) +
    (media.directPath || media.url ? 1 : 0) : -1;
}

async function downloadMedia(sock, key, mediaMessageObj, mediaType, report = () => {}) {
  // Restore Buffer/Long protobuf types when context came through a JSON layer.
  const fields = { ...mediaMessageObj };
  for (const name of ['mediaKey', 'fileSha256', 'fileEncSha256', 'jpegThumbnail', 'waveform']) {
    if (fields[name]?.type === 'Buffer' && Array.isArray(fields[name].data)) {
      fields[name] = Buffer.from(fields[name].data);
    }
  }
  let message;
  try { message = proto.Message.fromObject({ [`${mediaType}Message`]: fields }); }
  catch { report('invalid-metadata'); return null; }
  if (message[`${mediaType}Message`]?.mediaKey?.length !== 32) {
    // A quoted placeholder may have mediaKey=Buffer.alloc(0), which is truthy.
    // No URL/API/retry can decrypt media without the actual encryption key.
    report('missing-key');
    return null;
  }
  const original = { key: { ...key }, message };
  let lastFailure = ['unavailable', null];
  const noteFailure = error => {
    const status = Number(error?.status || error?.output?.statusCode || error?.response?.status) || null;
    lastFailure = [/mac mismatch|truncated|malformed/i.test(error?.message || '')
      ? 'integrity-check' : 'request-failed', status];
  };
  let refreshed = false;
  const context = typeof sock.updateMediaMessage === 'function' ? {
    logger: silentLogger,
    reuploadRequest: async candidate => {
      refreshed = true;
      return sock.updateMediaMessage(candidate);
    },
  } : undefined;
  const download = candidate => typeof sock.downloadMediaMessage === 'function'
    ? sock.downloadMediaMessage(candidate, 'buffer', {}, context)
    : downloadMediaMessage(candidate, 'buffer', {}, context);
  const valid = buffer => Buffer.isBuffer(buffer) && buffer.length > 0 && buffer.length <= MAX_MEDIA_BYTES;
  const streamDownload = async candidate => {
    const media = unwrapMessage(candidate.message)?.[`${mediaType}Message`];
    if (!media?.mediaKey || (!media.directPath && !media.url)) return null;
    const stream = await downloadContentFromMessage(media, mediaType);
    const chunks = [];
    let length = 0;
    for await (const chunk of stream) {
      length += chunk.length;
      if (length > MAX_MEDIA_BYTES) throw new Error('Media exceeds size limit');
      chunks.push(chunk);
    }
    // Consume the complete stream before forwarding: Baileys validates its MAC.
    const buffer = Buffer.concat(chunks);
    return valid(buffer) ? buffer : null;
  };
  try {
    const buffer = await download(original);
    if (valid(buffer)) return buffer;
  } catch (error) { noteFailure(error); }
  // Some valid messages have only directPath; the high-level helper requires
  // url and rejects them before reaching its downloader.
  try {
    const buffer = await streamDownload(original);
    if (buffer) return buffer;
  } catch (error) { noteFailure(error); }
  if (context && !refreshed) {
    try {
      const updated = await context.reuploadRequest(original);
      const candidate = updated?.message ? updated : original;
      const buffer = await streamDownload(candidate);
      if (buffer) return buffer;
    } catch (error) { noteFailure(error); }
  }
  if (!mediaMessageObj.directPath && !mediaMessageObj.url && !context) lastFailure = ['missing-path', null];
  report(...lastFailure);
  console.warn(`[ViewOnce] ${mediaType}: ${lastFailure[0]}${lastFailure[1] ? ` (HTTP ${lastFailure[1]})` : ''}.`);
  return null;
}

/**
 * Extract the viewOnce inner message from any nesting layers.
 *
 * Newer WhatsApp versions sometimes strip the viewOnce wrapper from the
 * quoted-message context, leaving just imageMessage/videoMessage directly.
 * We accept that too so !vv still works when the wrapper is absent.
 */
function extractVoMsg(msgObj, allowUnwrapped = false) {
  if (!msgObj) return null;
  let current = msgObj;
  let viewOnce = false;
  for (let depth = 0; depth < 12; depth++) {
    const wrapped = current.viewOnceMessage?.message || current.viewOnceMessageV2?.message ||
      current.viewOnceMessageV2Extension?.message;
    if (wrapped) { viewOnce = true; current = wrapped; continue; }
    const inner = current.ephemeralMessage?.message || current.documentWithCaptionMessage?.message ||
      current.editedMessage?.message || current.deviceSentMessage?.message ||
      current.associatedChildMessage?.message;
    if (!inner) break;
    current = inner;
  }
  const media = current.imageMessage || current.videoMessage || current.audioMessage;
  if (media && (allowUnwrapped || viewOnce || media.viewOnce === true)) return current;
  return null;
}

function pruneOriginals() {
  const cutoff = Date.now() - CACHE_TTL;
  for (const [key, entry] of originals) if (entry.at < cutoff) originals.delete(key);
  for (const [key, at] of capturedIds) if (at < cutoff) capturedIds.delete(key);
}

export function pruneViewOnceCache({ aggressive = false } = {}) {
  const before = originals.size + capturedIds.size;
  pruneOriginals();
  if (aggressive) {
    while (originals.size > 64) originals.delete(originals.keys().next().value);
    while (capturedIds.size > 128) capturedIds.delete(capturedIds.keys().next().value);
  }
  return Math.max(0, before - (originals.size + capturedIds.size));
}

export function cacheViewOnceMessage(sock, msg) {
  const message = extractVoMsg(msg?.message, msg?.key?.isViewOnce === true);
  const scope = scopeFor(sock);
  if (!message || !scope || !msg?.key?.id || !msg.key.remoteJid) return;
  pruneOriginals();
  const type = message.imageMessage ? 'image' : message.videoMessage ? 'video' : 'audio';
  const media = { ...message[`${type}Message`] };
  delete media.contextInfo;
  const senderIds = msg.key.fromMe
    ? [sock.user?.id, sock.user?.lid, sock.user?.phoneNumber, `${scope}@s.whatsapp.net`]
    : [msg.key.participant, msg.key.participantAlt,
      !msg.key.remoteJid.endsWith('@g.us') ? msg.key.remoteJid : '',
      !msg.key.remoteJid.endsWith('@g.us') ? msg.key.remoteJidAlt : ''];
  let entry = { scope, at: Date.now(), key: { ...msg.key },
    message: { [`${type}Message`]: media }, authors: new Set(senderIds.filter(Boolean).map(jidIdentity)) };
  // The first event may be an incomplete stub. Replace it when a decrypt/
  // history/update event later supplies the real key instead of keeping it forever.
  for (const jid of [msg.key.remoteJid, msg.key.remoteJidAlt].filter(Boolean)) {
    const previous = originals.get(cacheKey(scope, jid, msg.key.id));
    if (previous && metadataScore(previous.message) > metadataScore(entry.message)) entry = previous;
    if (previous) for (const author of previous.authors) entry.authors.add(author);
  }
  for (const sender of senderIds.filter(Boolean)) entry.authors.add(jidIdentity(sender));
  for (const jid of [msg.key.remoteJid, msg.key.remoteJidAlt].filter(Boolean)) {
    const key = cacheKey(scope, jid, msg.key.id);
    originals.set(key, entry);
  }
  const ownKeys = [...originals].filter(([, item]) => item.scope === scope).map(([key]) => key);
  while (ownKeys.length > 64) originals.delete(ownKeys.shift());
  while (originals.size > 512) originals.delete(originals.keys().next().value);
}

function findOriginal(sock, msg, ctx) {
  pruneOriginals();
  for (const jid of [msg.key?.remoteJid, msg.key?.remoteJidAlt].filter(Boolean)) {
    const entry = originals.get(cacheKey(scopeFor(sock), jid, ctx.stanzaId));
    const authors = [ctx.participant, ctx.participantAlt].filter(Boolean).map(jidIdentity);
    if (entry && (!authors.length || authors.some(author => entry.authors.has(author)))) return entry;
  }
  return null;
}

// ── Auto-capture (fires on every incoming message) ────────────────────────────

export async function handleViewOnce(sock, msg) {
  cacheViewOnceMessage(sock, msg);
  if (!isViewOnceEnabled()) return false;

  const m = msg?.message;
  if (!m) return false;

  const voMsg = extractVoMsg(m, msg.key?.isViewOnce === true);
  if (!voMsg) return false;

  const jid       = msg.key?.remoteJid;
  const msgId     = msg.key?.id;
  const scope     = scopeFor(sock);
  const dedupeKey = scope && jid && msgId ? cacheKey(scope, jid, msgId) : '';
  if (dedupeKey && capturedIds.has(dedupeKey)) return false;

  const sender    = msg.key?.fromMe
    ? (sock.user?.id || jid)
    : (msg.key?.participant || jid);
  const senderNum = (sender || '').split('@')[0].split(':')[0];
  const isGroup   = Boolean(jid?.endsWith('@g.us'));
  let chatLabel   = isGroup ? jid : 'Private Chat';
  if (isGroup && typeof sock.groupMetadata === 'function') {
    try {
      const meta = await sock.groupMetadata(jid);
      if (meta?.subject) chatLabel = meta.subject;
    } catch {}
  }
  const label     = `👁️ *Anti-View-Once* — from @${senderNum}\n📍 *Chat:* ${chatLabel}`;

  const imgMsg   = voMsg.imageMessage;
  const vidMsg   = voMsg.videoMessage;
  const audMsg   = voMsg.audioMessage;
  const mediaMsg = imgMsg || vidMsg || audMsg;
  if (!mediaMsg) return false;

  const mediaType = imgMsg ? 'image' : vidMsg ? 'video' : 'audio';
  const buffer    = await downloadMedia(sock, msg.key, mediaMsg, mediaType);
  if (!buffer) return false;

  const originalCaption = mediaMsg.caption || '';
  const caption = originalCaption ? `${label}\n\n${originalCaption}` : label;
  const targetJid = pairedOwnerJid(sock) || jid;
  if (!targetJid) return false;

  try {
    if (imgMsg) {
      await sock.sendMessage(targetJid, { image: buffer, caption, mentions: sender ? [sender] : [] });
    } else if (vidMsg) {
      await sock.sendMessage(targetJid, { video: buffer, caption, mentions: sender ? [sender] : [] });
    } else {
      await sock.sendMessage(targetJid, {
        audio: buffer,
        mimetype: mediaMsg.mimetype || (mediaMsg.ptt ? 'audio/ogg; codecs=opus' : 'audio/mp4'),
        ptt: Boolean(mediaMsg.ptt),
      });
      await sock.sendMessage(targetJid, { text: caption, mentions: sender ? [sender] : [] });
    }
    if (dedupeKey) {
      capturedIds.set(dedupeKey, Date.now());
      while (capturedIds.size > 512) capturedIds.delete(capturedIds.keys().next().value);
    }
    return true;
  } catch {
    return false;
  }
}

// ── !vv command — reveal by replying to a view-once message ───────────────────

export async function handleVvCommand(sock, msg) {
  const jid = msg.key?.remoteJid;

  // Get context info from the quoted/replied message
  const ctx = messageContext(msg.message);

  if (!ctx?.stanzaId) {
    return sock.sendMessage(jid, {
      text: `❌ *Reply to a view once photo, video, or voice note* with *!vv* to reveal it.`,
    }, { quoted: msg });
  }

  const saved = findOriginal(sock, msg, ctx);
  const quotedContent = extractVoMsg(ctx.quotedMessage, true);
  const quoted = saved && metadataScore(saved.message) >= metadataScore(quotedContent)
    ? saved.message : quotedContent;
  const author = ctx.participant || (!jid?.endsWith('@g.us') ? jid : '');
  const ownIds = [sock.user?.id, sock.user?.lid, sock.user?.phoneNumber, `${scopeFor(sock)}@s.whatsapp.net`]
    .filter(Boolean).map(jidIdentity);
  const quotedKey = saved?.key || {
    remoteJid:   jid,
    id:          ctx.stanzaId,
    ...(jid?.endsWith('@g.us') && ctx.participant ? { participant: ctx.participant } : {}),
    ...(ctx.participantAlt ? { participantAlt: ctx.participantAlt } : {}),
    fromMe:      ownIds.includes(jidIdentity(author)),
  };

  // Try to find the view-once inner message
  const voMsg = extractVoMsg(quoted, true);

  if (!voMsg) {
    return sock.sendMessage(jid, {
      text: `❌ No downloadable photo, video, or voice note was found. Keep the bot online when the original arrives, then reply to that message with !vv.`,
    }, { quoted: msg });
  }

  const imgMsg    = voMsg.imageMessage;
  const vidMsg    = voMsg.videoMessage;
  const audMsg    = voMsg.audioMessage;
  const mediaMsg  = imgMsg || vidMsg || audMsg;
  if (!mediaMsg) {
    return sock.sendMessage(jid, {
      text: `❌ Unsupported view once media type.`,
    }, { quoted: msg });
  }

  await sock.sendMessage(jid, { text: `⏳ *Revealing view once...*` }, { quoted: msg });

  const mediaType = imgMsg ? 'image' : vidMsg ? 'video' : 'audio';
  let failure = 'unavailable', status = null;
  const buffer = await downloadMedia(sock, quotedKey, mediaMsg, mediaType, (reason, code) => {
    failure = reason;
    status = code;
  });

  if (!buffer || buffer.length === 0) {
    return sock.sendMessage(jid, {
      text: failure === 'missing-key'
        ? `❌ *The media encryption key is missing.*\nThis quote and this session's cached original contain no usable key. WhatsApp can withhold view-once photos, videos and voices from web-linked devices. This placeholder cannot be recovered without the key; open the original on the paired phone or ask for a normal copy.`
        : failure === 'missing-path'
          ? `❌ *The media download address is missing.*\nThe encryption key exists, but WhatsApp supplied no usable download location. Ask the sender for a normal copy.`
          : `❌ *Media download failed${status ? ` (HTTP ${status})` : ''}.*\n${failure === 'integrity-check'
            ? 'The downloaded file failed its integrity check; it was not forwarded.'
            : 'The CDN download or sender re-upload failed. This is not proof that the file expired.'}\nMedia that WhatsApp no longer supplies cannot be recovered.`,
    }, { quoted: msg });
  }

  const senderJid = saved?.key?.participant || (saved?.key?.fromMe ? sock.user?.id : author);
  const senderNum = (senderJid || '').split('@')[0].split(':')[0];
  const label     = `👁️ *View Once revealed*${senderNum ? ` — from @${senderNum}` : ''}`;
  const caption   = mediaMsg.caption ? `${label}\n${mediaMsg.caption}` : label;

  try {
    if (imgMsg) {
      await sock.sendMessage(jid, { image: buffer, caption, mentions: senderJid ? [senderJid] : [] });
    } else if (vidMsg) {
      await sock.sendMessage(jid, { video: buffer, caption, mentions: senderJid ? [senderJid] : [] });
    } else {
      await sock.sendMessage(jid, {
        audio: buffer,
        mimetype: mediaMsg.mimetype || (mediaMsg.ptt ? 'audio/ogg; codecs=opus' : 'audio/mp4'),
        ptt: Boolean(mediaMsg.ptt),
      }, { quoted: msg });
      await sock.sendMessage(jid, {
        text: caption,
        mentions: senderJid ? [senderJid] : [],
      }, { quoted: msg });
    }
  } catch (err) {
    await sock.sendMessage(jid, {
      text: `❌ Failed to send media: ${err.message}`,
    }, { quoted: msg });
  }
}
