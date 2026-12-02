/**
 * Use the same unwrapping for text and group context. Disappearing messages
 * often contain multiple wrappers; reading only extendedTextMessage at the
 * top level loses mentions/reply participants.
 */
export function unwrapMessage(message) {
  let current = message || {};
  for (let depth = 0; depth < 8; depth++) {
    const next = current.ephemeralMessage?.message ||
      current.viewOnceMessage?.message || current.viewOnceMessageV2?.message ||
      current.viewOnceMessageV2Extension?.message || current.editedMessage?.message ||
      current.documentWithCaptionMessage?.message;
    if (!next) break;
    current = next;
  }
  return current;
}

export function messageContext(message) {
  const content = unwrapMessage(message);
  for (const value of Object.values(content)) {
    if (value && typeof value === 'object' && value.contextInfo) return value.contextInfo;
  }
  return {};
}

export function jidIdentity(jid) {
  const [local, domain = ''] = String(jid || '').split('@');
  // Phone-number JIDs and LIDs are different namespaces, not interchangeable.
  return local ? `${local.split(':')[0]}@${domain === 'c.us' ? 's.whatsapp.net' : domain}` : '';
}
