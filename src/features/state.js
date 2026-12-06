/**
 * Per-paired-account JSON settings, with async-safe context for each event.
 * File: bot/state.json
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { AsyncLocalStorage } from 'node:async_hooks';

const __dirname  = dirname(fileURLToPath(import.meta.url));
const STATE_FILE = join(__dirname, '../../state.json');

let cache = null;
const context = new AsyncLocalStorage();
const SESSIONS_KEY = 'sessionSettings';

export function normalizeSessionId(value) {
  const raw = String(value || '').trim();
  const [local, domain] = raw.split('@');
  const id = local.split(':')[0].replace(/\D/g, '');
  if (!id) return '';
  return !domain || domain === 's.whatsapp.net' || domain === 'c.us' ? id : `${id}@${domain}`;
}

export function getSessionId() { return context.getStore() || ''; }

export function runWithSession(sessionId, callback, ...args) {
  return context.run(normalizeSessionId(sessionId), callback, ...args);
}

function load() {
  if (cache) return cache;
  if (!existsSync(STATE_FILE)) {
    cache = {};
    return cache;
  }
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    cache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    cache = {};
  }
  return cache;
}

function save() {
  try {
    writeFileSync(STATE_FILE, JSON.stringify(cache || {}, null, 2));
  } catch (err) {
    console.error('state.save error:', err.message);
  }
}

export function initializeSessionState(sessionId) {
  const id = normalizeSessionId(sessionId);
  const root = load();
  if (!id) return root;
  if (!root[SESSIONS_KEY] || typeof root[SESSIONS_KEY] !== 'object') root[SESSIONS_KEY] = {};
  if (!Object.hasOwn(root[SESSIONS_KEY], id)) {
    // Snapshot old shared values once. Never read another account's live
    // settings, and never erase a legacy default when one account changes it.
    const legacy = Object.fromEntries(Object.entries(root).filter(([key]) => key !== SESSIONS_KEY));
    const settings = JSON.parse(JSON.stringify(legacy));
    if (Object.hasOwn(root, `antidelete:${id}`)) settings.antidelete = Boolean(root[`antidelete:${id}`]);
    root[SESSIONS_KEY][id] = settings;
    save();
  }
  return root[SESSIONS_KEY][id];
}

export function getState(key, fallback, sessionId = getSessionId()) {
  const s = initializeSessionState(sessionId);
  return Object.hasOwn(s, key) ? s[key] : fallback;
}

export function setState(key, value, sessionId = getSessionId()) {
  const s = initializeSessionState(sessionId);
  s[key] = value;
  save();
}
