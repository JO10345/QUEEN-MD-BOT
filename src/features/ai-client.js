
/**
 * Shared AI client for !ai and the automatic chatbot.
 *
 * Requested Gemini / Claude endpoints, then Nexray DeepSearch fallback.
 */

import axios from 'axios';

const CUSTOM_URL = (process.env.AI_API_URL || '').trim();
const DAVID_API_KEY = (process.env.DAVID_API_KEY || '').trim();
const DAVID_HEADERS = DAVID_API_KEY ? { 'X-API-Key': DAVID_API_KEY } : undefined;

const ASSISTANT_RULES = [
  'You are the helpful personal assistant inside a WhatsApp bot.',
  'Answer the user directly and naturally, without saying you are an API.',
  'Be accurate, friendly, and concise enough for WhatsApp.',
  'Use plain text unless a short list or code block genuinely helps.',
  'If the request is unclear, ask one focused follow-up question.',
].join(' ');

export function normalizeAssistantReply(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  // Preserve code and normal repeated words. Some proxy APIs concatenate
  // several identical copies of a COMPLETE answer into a single result.
  if (!text || text.includes('```')) return text;
  const compact = text.replace(/\s/g, '');
  if (compact.length < 48) return text;
  // Find the smallest repeating block in linear time (no costly backtracking).
  const prefix = new Uint32Array(compact.length);
  for (let i = 1; i < compact.length; i++) {
    let j = prefix[i - 1];
    while (j && compact[i] !== compact[j]) j = prefix[j - 1];
    if (compact[i] === compact[j]) j++;
    prefix[i] = j;
  }
  const period = compact.length - prefix[compact.length - 1];
  if (period < 24 || period === compact.length || compact.length % period !== 0) return text;
  let count = 0;
  let end = 0;
  while (end < text.length && count < period) {
    if (!/\s/.test(text[end])) count++;
    end++;
  }
  const first = text.slice(0, end).trim();
  if (first.split(/\s+/).length < 4) return text;
  return first;
}

export function textFromResponse(data) {
  if (!data || typeof data !== 'object' || data.error ||
      data.success === false || data.status === false ||
      (typeof data.status === 'number' && data.status >= 400)) return '';
  const contentText = (value) => Array.isArray(value)
    ? value.map(item => typeof item === 'string' ? item : item?.text || item?.content || '')
      .filter(Boolean).join('\n')
    : '';
  const candidates = [
    data?.text,
    data?.response,
    data?.result,
    data?.answer,
    data?.data,
    data?.message?.content,
    data?.message,
    data?.output,
    data?.choices?.[0]?.message?.content,
    data?.data?.response,
    data?.data?.result,
    data?.data?.answer,
    data?.data?.data,
    data?.data?.text,
    data?.data?.message,
    data?.result?.response,
    data?.result?.answer,
    data?.result?.text,
    data?.result?.message,
    data?.result?.content,
    data?.result?.choices?.[0]?.message?.content,
    data?.data?.result?.message,
    data?.data?.result?.content,
    contentText(data?.content),
    contentText(data?.result?.content),
    contentText(data?.data?.content),
  ];

  const value = candidates.find(item => typeof item === 'string' && item.trim());
  const text = value?.trim() || '';
  return /^(?:<!doctype|<html|<head|<body)\b/i.test(text) ? '' : normalizeAssistantReply(text);
}

function buildPrompt(message, history, botName) {
  const recent = Array.isArray(history) ? history.slice(-6) : [];
  const transcript = recent
    .map(item => `${item.role === 'assistant' ? botName : 'User'}: ${
      item.role === 'assistant' ? normalizeAssistantReply(item.content) : item.content}`)
    .join('\n');

  return [
    `${ASSISTANT_RULES} Your name is ${botName}.`,
    transcript,
    `User: ${message}`,
    'Answer the user directly.',
  ].filter(Boolean).join('\n');
}

async function callProvider(name, url, params, headers) {
  let response;
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      response = await axios.get(url, {
        params, timeout: 30_000, maxContentLength: 1024 * 1024,
        headers: { 'User-Agent': 'Queen-MD-Bot/3.1', ...headers },
      });
      break;
    } catch (error) {
      lastError = error;
      const status = error?.response?.status;
      if (attempt === 0 && headers?.['X-API-Key'] && [401, 403].includes(status)) {
        // Verified public access works when a stale saved key is rejected.
        headers = { ...headers };
        delete headers['X-API-Key'];
        continue;
      }
      if (attempt === 0 && (status === 408 || status === 425 || status === 429 || status >= 500)) {
        await new Promise(resolve => setTimeout(resolve, 900));
        continue;
      }
      throw error;
    }
  }
  if (!response) throw lastError || new Error(`${name} request failed`);
  const { data } = response;

  if (data?.success === false || data?.status === false || data?.error ||
      (typeof data?.status === 'number' && data.status >= 400)) {
    throw new Error(`${name} returned an error`);
  }

  const reply = textFromResponse(data);
  if (!reply) throw new Error(`${name} returned an empty response`);
  return reply;
}

export async function getAssistantReply({ message, history = [], botName = 'Queen MD Bot' }) {
  const prompt = buildPrompt(message, history, botName);
  const providers = [
    ...(CUSTOM_URL ? [{
      name: 'configured AI',
      url: CUSTOM_URL,
      params: { prompt },
    }] : []),
    ...[
      {
        name: 'David Gemini 3.1 Pro',
        url: 'https://apis.davidcyriltech.my.id/ai/gemini-3.1-pro',
        params: { prompt },
        headers: DAVID_HEADERS,
      },
      {
        name: 'David Claude Opus 4.5',
        url: 'https://apis.davidcyriltech.my.id/ai/claude-opus-4.5',
        params: { prompt },
        headers: DAVID_HEADERS,
      },
      {
        name: 'David Anonymous Chat',
        url: 'https://apis.davidcyriltech.my.id/ai/anonymous-chat',
        params: { text: prompt },
        headers: DAVID_HEADERS,
      },
      {
        name: 'Siputzx Meta AI',
        url: 'https://api.siputzx.my.id/api/ai/metaai',
        params: { query: prompt },
      },
    ],
    {
      name: 'Nexray DeepSearch',
      url: 'https://api.nexray.eu.cc/ai/deepsearch',
      params: { text: prompt },
    },
    {
      name: 'GPT fallback',
      url: 'https://api.yupra.my.id/api/ai/gpt5',
      params: { text: prompt },
    },
  ];

  const errors = [];
  // Deliberately sequential: a successful provider returns immediately.
  // Never collect/concatenate answers from multiple providers.
  for (const provider of providers) {
    try {
      const reply = await callProvider(provider.name, provider.url, provider.params, provider.headers);
      if (errors.length) {
        console.warn(`[AI] ${provider.name} succeeded after fallback: ${errors.join(', ')}`);
      }
      return reply;
    } catch (error) {
      // Never log Axios configuration, request URLs, keys or chat prompts.
      const messageText = error.response?.status || error.code || 'invalid response';
      errors.push(`${provider.name}: ${messageText}`);
      console.warn(`[AI] ${provider.name} failed: ${messageText}`);
    }
  }

  throw new Error(`All AI providers failed (${errors.join(' | ')})`);
}
