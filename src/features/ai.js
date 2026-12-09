import { getAssistantReply } from './ai-client.js';
import { getSessionId } from './state.js';

const histories = new Map(); // sender → { messages, at }
const HISTORY_MAX_SENDERS = 150;
const HISTORY_TTL_MS = 6 * 60 * 60 * 1000;

export function pruneAIHistories({ aggressive = false } = {}) {
  const before = histories.size;
  const cutoff = Date.now() - (aggressive ? 60 * 60 * 1000 : HISTORY_TTL_MS);
  for (const [key, entry] of histories) {
    if (!entry?.at || entry.at < cutoff) histories.delete(key);
  }
  const cap = aggressive ? 50 : HISTORY_MAX_SENDERS;
  while (histories.size > cap) histories.delete(histories.keys().next().value);
  return Math.max(0, before - histories.size);
}

export async function handleAI(sock, msg, text) {
  const jid     = msg.key.remoteJid;
  const sender  = msg.key.participant || jid;
  const botName = process.env.BOT_NAME || 'Queen MD Bot';
  const limit   = parseInt(process.env.AI_HISTORY_LIMIT || '10');

  try {
    const key = `${getSessionId() || sock.user?.id || ''}|${jid}|${sender}`;
    const history = [...(histories.get(key)?.messages || [])];

    await sock.sendMessage(jid, { react: { text: '🤔', key: msg.key } });

    const reply = await getAssistantReply({
      message: text,
      history,
      botName,
    });

    history.push({ role: 'user', content: text });
    history.push({ role: 'assistant', content: reply });
    histories.delete(key);
    histories.set(key, { messages: history.slice(-limit), at: Date.now() });
    if (histories.size > HISTORY_MAX_SENDERS) pruneAIHistories();

    await sock.sendMessage(jid, {
      text: `🤖 *${botName}*\n\n${reply}`,
    }, { quoted: msg });

  } catch (err) {
    console.error('AI error:', err.message);
    await sock.sendMessage(jid, {
      text: `❌ AI is temporarily unavailable. Please try again later.`,
    }, { quoted: msg });
  }
}

export function clearAIHistory(sender) {
  const session = getSessionId();
  for (const key of histories.keys()) {
    if ((!session || key.startsWith(`${session}|`)) && key.endsWith(`|${sender}`)) histories.delete(key);
  }
}