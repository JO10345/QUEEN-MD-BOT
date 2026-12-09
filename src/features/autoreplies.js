/**
 * Auto-reply rules — edit this file to add your own.
 *
 * matchType options:
 *   "exact"      — message must match exactly
 *   "contains"   — message must contain the trigger as a whole word/phrase
 *   "startsWith" — message must start with the trigger as a whole word/phrase
 */

export const AUTOREPLIES = [
  {
    trigger: 'hello',
    response: '👋 Hello! I am *{BOT_NAME}*. Send *!help* to see what I can do!',
    matchType: 'contains',
  },
  {
    trigger: 'hi',
    response: '👋 Hi there! Type *!help* to see all my commands.',
    matchType: 'startsWith',
  },
  {
    trigger: 'thanks',
    response: "You're welcome! 😊 Let me know if you need anything else.",
    matchType: 'contains',
  },
  {
    trigger: 'good morning',
    response: '☀️ Good morning! Hope you have an amazing day!',
    matchType: 'contains',
  },
  {
    trigger: 'good afternoon',
    response: '🌤️ Good afternoon! Hope your day is going great!',
    matchType: 'contains',
  },
  {
    trigger: 'good evening',
    response: '🌆 Good evening! Hope you had a wonderful day!',
    matchType: 'contains',
  },
  {
    trigger: 'good night',
    response: '🌙 Good night! Sleep well!',
    matchType: 'contains',
  },
  {
    trigger: 'bye',
    response: '👋 Goodbye! Come back anytime!',
    matchType: 'contains',
  },
];

// Reply at most once per (session, chat, sender, trigger) within 12 hours
// so the same number never gets repeated greeting replies, while different
// numbers still get their own one-time reply for each situation.
const AUTOREPLY_COOLDOWN_MS = 12 * 60 * 60 * 1000;
const MAX_HISTORY_ENTRIES = 2000;
const sentHistory = new Map();

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeSenderKey(value) {
  if (!value) return '';
  const raw = String(value).trim().toLowerCase();
  const at = raw.lastIndexOf('@');
  if (at < 0) return raw.replace(/\D/g, '') || raw;
  const local = raw.slice(0, at).split(':')[0];
  const server = raw.slice(at + 1);
  if (server === 's.whatsapp.net' || server === 'c.us') return local.replace(/\D/g, '') || local;
  return `${local}@${server}`;
}

export function isBotAutoreplyText(messageText, botName = '') {
  const normalized = String(messageText || '').trim().toLowerCase();
  if (!normalized) return false;
  return AUTOREPLIES.some(rule => {
    const rendered = rule.response.replace('{BOT_NAME}', botName || '').trim().toLowerCase();
    if (normalized === rendered) return true;
    // Also match when another bot instance uses a different BOT_NAME
    if (rule.response.includes('{BOT_NAME}')) {
      const pattern = new RegExp(
        `^${escapeRegex(rule.response.toLowerCase()).replace('\\{bot_name\\}', '.+')}$`
      );
      return pattern.test(normalized);
    }
    return false;
  });
}

export function matchAutoreply(messageText, botName) {
  const raw = String(messageText || '').trim();
  if (!raw || isBotAutoreplyText(raw, botName)) return null;
  const text = raw.toLowerCase();

  for (const rule of AUTOREPLIES) {
    const trigger = rule.trigger.toLowerCase();
    const escaped = escapeRegex(trigger);
    let matched = false;

    if (rule.matchType === 'exact') {
      matched = text === trigger;
    } else if (rule.matchType === 'contains') {
      matched = new RegExp(`(?:^|\\b)${escaped}(?:\\b|$)`, 'i').test(text);
    } else if (rule.matchType === 'startsWith') {
      matched = new RegExp(`^${escaped}(?:\\b|$)`, 'i').test(text);
    }

    if (matched) {
      return {
        trigger,
        response: rule.response.replace('{BOT_NAME}', botName),
      };
    }
  }

  return null;
}

export function claimAutoreplySlot(sessionScope, chatJid, senderId, trigger, now = Date.now()) {
  const scope = normalizeSenderKey(sessionScope) || 'default';
  const chat = normalizeSenderKey(chatJid) || 'chat';
  const sender = normalizeSenderKey(senderId) || chat;
  const key = `${scope}|${chat}|${sender}|${String(trigger || '').toLowerCase()}`;

  const lastAt = sentHistory.get(key);
  if (lastAt && now - lastAt < AUTOREPLY_COOLDOWN_MS) return false;

  // Prune expired entries occasionally and keep memory bounded
  if (sentHistory.size >= MAX_HISTORY_ENTRIES) {
    const cutoff = now - AUTOREPLY_COOLDOWN_MS;
    for (const [k, ts] of sentHistory) {
      if (ts < cutoff) sentHistory.delete(k);
    }
    while (sentHistory.size >= MAX_HISTORY_ENTRIES) {
      sentHistory.delete(sentHistory.keys().next().value);
    }
  }
  sentHistory.set(key, now);
  return true;
}

export function pruneAutoReplyHistory({ aggressive = false } = {}) {
  const before = sentHistory.size;
  const cutoff = Date.now() - AUTOREPLY_COOLDOWN_MS;
  for (const [k, ts] of sentHistory) {
    if (ts < cutoff) sentHistory.delete(k);
  }
  if (aggressive) {
    while (sentHistory.size > 500) sentHistory.delete(sentHistory.keys().next().value);
  }
  return Math.max(0, before - sentHistory.size);
}

export function findAutoreply(messageText, botName) {
  return matchAutoreply(messageText, botName)?.response || null;
}
