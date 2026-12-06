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
const CACHE_TTL = 60 * 60 * 1000;
const MAX_MEDIA_BYTES = 64 * 1024 * 1024;
const scopeFor = sock => getSessionId() || jidIdentity(sock.user?.id || sock.user?.lid);
const cacheKey = (scope, chat, id) => JSON.stringify([scope, jidIdentity(chat), id]);

async function downloadMedia(sock, key, mediaMessageObj, mediaType) {
  // Restore Buffer/Long protobuf types when context came through a JSON layer.
  const fields = { ...mediaMessageObj };
  for (const name of ['mediaKey', 'fileSha256', 'fileEncSha256', 'jpegThumbnail', 'waveform']) {
    if (fields[name]?.type === 'Buffer' && Array.isArray(fields[name].data)) {
      fields[name] = Buffer.from(fields[name].data);
    }
  }
  let message;
  try { message = proto.Message.fromObject({ [`${mediaType}Message`]: fields }); }
  catch { return null; }
  const original = { key: { ...key }, message };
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
  } catch {}
  // Some valid messages have only directPath; the high-level helper requires
  // url and rejects them before reaching its downloader.
  try {
    const buffer = await streamDownload(original);
    if (buffer) return buffer;
  } catch {}
  if (context && !refreshed) {
    try {
      const updated = await context.reuploadRequest(original);
      const candidate = updated?.message ? updated : original;
      const buffer = await streamDownload(candidate);
      if (buffer) return buffer;
    } catch {}
  }
  console.warn(`[ViewOnce] ${mediaType} download unavailable; original metadata or sender re-upload is required.`);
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
      current.editedMessage?.message;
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
}

export function cacheViewOnceMessage(sock, msg) {
  const message = extractVoMsg(msg?.message);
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
  const entry = { scope, at: Date.now(), key: { ...msg.key },
    message: { [`${type}Message`]: media }, authors: new Set(senderIds.filter(Boolean).map(jidIdentity)) };
  for (const jid of [msg.key.remoteJid, msg.key.remoteJidAlt].filter(Boolean)) {
    const key = cacheKey(scope, jid, msg.key.id);
    if (!originals.has(key)) originals.set(key, entry);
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

  const voMsg = extractVoMsg(m);
  if (!voMsg) return false;

  const jid       = msg.key?.remoteJid;
  const sender    = msg.key?.fromMe
    ? (sock.user?.id || jid)
    : (msg.key?.participant || jid);
  const senderNum = sender.split('@')[0].split(':')[0];
  const label     = `👁️ *View Once* — from @${senderNum}`;

  const imgMsg   = voMsg.imageMessage;
  const vidMsg   = voMsg.videoMessage;
  const audMsg   = voMsg.audioMessage;
  const mediaMsg = imgMsg || vidMsg || audMsg;
  if (!mediaMsg) return false;

  const mediaType = imgMsg ? 'image' : vidMsg ? 'video' : 'audio';
  const buffer    = await downloadMedia(sock, msg.key, mediaMsg, mediaType);
  if (!buffer) return false;

  const originalCaption = mediaMsg.caption || '';
  const caption = originalCaption ? `${label}\n${originalCaption}` : label;

  try {
    if (imgMsg) {
      await sock.sendMessage(jid, { image: buffer, caption, mentions: [sender] });
    } else if (vidMsg) {
      await sock.sendMessage(jid, { video: buffer, caption, mentions: [sender] });
    } else {
      await sock.sendMessage(jid, {
        audio: buffer,
        mimetype: mediaMsg.mimetype || (mediaMsg.ptt ? 'audio/ogg; codecs=opus' : 'audio/mp4'),
        ptt: Boolean(mediaMsg.ptt),
      });
      await sock.sendMessage(jid, { text: caption, mentions: [sender] });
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
  const quoted = saved?.message || ctx.quotedMessage;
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
  const buffer    = await downloadMedia(sock, quotedKey, mediaMsg, mediaType);

  if (!buffer || buffer.length === 0) {
    return sock.sendMessage(jid, {
      text: `❌ *WhatsApp did not provide downloadable media.*\nKeep the bot online when a new view-once message arrives, then reply with !vv. Already-consumed or expired media that WhatsApp no longer supplies cannot be recovered.`,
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
