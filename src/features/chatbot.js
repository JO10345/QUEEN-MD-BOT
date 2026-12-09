/**
 * Chatbot Feature — auto-replies to non-command messages.
 *
 * - Shows typing indicator while AI works
 * - In enabled groups: replies to messages (CHATBOT_GROUP_MODE=mentions
 *   restores mention/reply-only behaviour)
 * - In PMs: replies to every non-command message
 * - Per-sender conversation history
 */

import { getState, setState, getSessionId } from './state.js';
import { getAssistantReply } from './ai-client.js';

export function unwrapMessage(message) {
  let current = message || {};
  for (let depth = 0; depth < 8; depth++) {
    const next = current.ephemeralMessage?.message || current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message || current.viewOnceMessageV2Extension?.message ||
      current.editedMessage?.message || current.documentWithCaptionMessage?.message;
    if (!next) break;
    current = next;
  }
  return current;
}

export function messageContext(message) {
  for (const value of Object.values(unwrapMessage(message))) {
    if (value && typeof value === 'object' && value.contextInfo) return value.contextInfo;
  }
  return {};
}

export function jidIdentity(jid) {
  const [local, domain = ''] = String(jid || '').split('@');
  return local ? `${local.split(':')[0]}@${domain === 'c.us' ? 's.whatsapp.net' : domain}` : '';
}

const histories = new Map();
const historyTimestamps = new Map();
const inflight  = new Set();
const HISTORY_MAX_SENDERS = 200;
const HISTORY_TTL_MS = 6 * 60 * 60 * 1000;

function pruneHistories() {
  if (histories.size > HISTORY_MAX_SENDERS) {
    const toDelete = histories.size - Math.floor(HISTORY_MAX_SENDERS * 0.75);
    let i = 0;
    for (const key of histories.keys()) {
      if (i++ >= toDelete) break;
      histories.delete(key);
      historyTimestamps.delete(key);
    }
  }
}

export function pruneChatbotHistories({ aggressive = false } = {}) {
  const before = histories.size;
  const cutoff = Date.now() - (aggressive ? 60 * 60 * 1000 : HISTORY_TTL_MS);
  for (const [key, at] of historyTimestamps) {
    if (at < cutoff) {
      histories.delete(key);
      historyTimestamps.delete(key);
    }
  }
  const cap = aggressive ? 50 : HISTORY_MAX_SENDERS;
  while (histories.size > cap) {
    const oldest = histories.keys().next().value;
    histories.delete(oldest);
    historyTimestamps.delete(oldest);
  }
  return Math.max(0, before - histories.size);
}

export function isChatbotPmEnabled()    { return getState('chatbot_pm', process.env.CHATBOT_PM_ENABLED === 'true'); }
export function isChatbotGroupEnabled() { return getState('chatbot_group', process.env.CHATBOT_GROUP_ENABLED === 'true'); }
export function setChatbotPm(v)    { setState('chatbot_pm', Boolean(v)); }
export function setChatbotGroup(v) { setState('chatbot_group', Boolean(v)); }

function cleanReply(text) {
  if (!text) return '';
  return text.replace(/^\s*(Bot|Assistant)\s*:\s*/i, '').trim();
}

async function startTyping(sock, jid) {
  try { await sock.sendPresenceUpdate('composing', jid); } catch {}
  const iv = setInterval(async () => {
    try { await sock.sendPresenceUpdate('composing', jid); } catch {}
  }, 8000);
  return async function stopTyping() {
    clearInterval(iv);
    try { await sock.sendPresenceUpdate('paused', jid); } catch {}
  };
}

function typingFinishDelay(text) {
  const ms = Math.min(Math.max((text || '').length * 30, 1500), 5000);
  return new Promise(r => setTimeout(r, ms));
}

export function shouldHandleChatbot(sock, msg, body, botJid) {
  const jid = msg.key?.remoteJid;
  if (!jid) return false;
  const text = String(body || '').trim();
  if (!text || text.startsWith(process.env.PREFIX || '!')) return false;
  if (msg.key.fromMe) {
    const ownIds = [botJid, sock.user?.id, sock.user?.lid, sock.user?.phoneNumber]
      .map(jidIdentity).filter(Boolean);
    // Allow "message yourself", but never answer outgoing group/other-PM text.
    if (jid.endsWith('@g.us') || !ownIds.includes(jidIdentity(jid))) return false;
  }

  const isGroup = jid.endsWith('@g.us');
  const isPm    = jid.endsWith('@s.whatsapp.net') ||
    jid.endsWith('@c.us') || jid.endsWith('@lid');

  if (isGroup && !isChatbotGroupEnabled()) return false;
  if (isPm    && !isChatbotPmEnabled())    return false;
  if (!isGroup && !isPm)        return false;

  if (isGroup && process.env.CHATBOT_GROUP_MODE?.toLowerCase() === 'mentions') {
    const ctx       = messageContext(msg.message);
    const mentioned = ctx.mentionedJid || [];
    const repliedTo = ctx.participant  || '';
    const botIds = new Set([botJid, sock.user?.id, sock.user?.lid, sock.user?.phoneNumber]
      .map(jidIdentity).filter(Boolean));

    const isMentioned  = mentioned.some(m => botIds.has(jidIdentity(m)));
    const isReplyToBot = botIds.has(jidIdentity(repliedTo));

    if (!isMentioned && !isReplyToBot) return false;
    if (!text.replace(/@\d+/g, '').trim()) return false;
  }
  return true;
}

export async function handleChatbot(sock, msg, body, botJid) {
  if (!shouldHandleChatbot(sock, msg, body, botJid)) return false;
  const jid = msg.key.remoteJid;
  const cleanBody = (jid.endsWith('@g.us')
    ? String(body || '').replace(/@\d+/g, '')
    : String(body || '')).trim();
  if (!cleanBody) return false;

  const sender = msg.key.participant || jid;
  const historyKey = `${getSessionId() || jidIdentity(sock.user?.id || botJid)}|${jid}|${sender}`;
  if (inflight.has(historyKey)) return false;
  inflight.add(historyKey);

  const histLimit = Math.max(1, Math.min(20, parseInt(process.env.AI_HISTORY_LIMIT || '6') || 6));
  const botName   = process.env.BOT_NAME || 'Queen MD Bot';
  let stopTyping = async () => {};

  try {
    stopTyping = await startTyping(sock, jid);
    let history = [...(histories.get(historyKey) || [])];
    const rawReply = await getAssistantReply({
      message: cleanBody,
      history,
      botName,
    });
    const reply = cleanReply(rawReply);
    if (!reply) throw new Error('AI returned an empty reply');

    history.push({ role: 'user', content: cleanBody });
    history.push({ role: 'assistant', content: reply });
    if (history.length > histLimit * 2) history = history.slice(-histLimit * 2);
    histories.delete(historyKey);
    histories.set(historyKey, history);
    historyTimestamps.set(historyKey, Date.now());
    pruneHistories();

    await typingFinishDelay(reply);
    await stopTyping();
    await sendWithFallback(sock, jid, reply, msg);
    return true;

  } catch (err) {
    console.error('[CHATBOT] all APIs failed:', err.message);
    await stopTyping();
    await sendWithFallback(
      sock, jid,
      `⚠️ *${botName}* couldn't respond right now. All AI services are busy — try again in a moment.`,
      msg,
    );
    return false;
  } finally {
    inflight.delete(historyKey);
  }
}

async function sendWithFallback(sock, jid, text, quotedMsg) {
  try {
    await sock.sendMessage(jid, { text }, { quoted: quotedMsg });
  } catch (err) {
    console.error('[CHATBOT] send with quote failed, retrying without quote:', err.message);
    try {
      await sock.sendMessage(jid, { text });
    } catch (err2) {
      console.error('[CHATBOT] send without quote also failed:', err2.message);
    }
  }
}

export function clearChatbotHistory(sender) {
  const session = getSessionId();
  for (const key of histories.keys()) {
    if (session && !key.startsWith(`${session}|`)) continue;
    if (!sender || key.endsWith(`|${sender}`)) {
      histories.delete(key);
      historyTimestamps.delete(key);
    }
  }
}