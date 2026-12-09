import type { IDataObject } from 'n8n-workflow';
import { sleep as n8nSleep } from 'n8n-workflow';
export type Json = Record<string, unknown>;
export type Request = (method: 'GET' | 'POST', path: string, body?: Json, timeoutMs?: number) => Promise<unknown>;
export interface SendInput {
  sessionId: string;
  to: string;
  text: string;
  operation?: 'text' | 'document' | 'check';
  media?: string;
  fileName?: string;
  caption?: string;
  fallbackSessions?: unknown;
  options?: { validationOnly?: boolean; expectedSenderPhone?: string; delayMs?: number; linkPreview?: boolean };
}

type DeliveryFailure = { accepted: boolean; messageId: string; deliveryStatus: 'unconfirmed' | 'failed' };

export class WaxumError extends Error {
  constructor(public readonly code: string, message: string, public readonly uncertain = false, public readonly delivery?: DeliveryFailure) {
    super(message);
    this.name = 'WaxumError';
  }
}

export function object(value: unknown): Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
}

export function fail(code: string, message: string, uncertain = false): never { throw new WaxumError(code, message, uncertain); }

export function httpStatus(error: unknown): number {
  const value = object(error);
  return Number(value.httpCode ?? value.statusCode ?? object(value.response).status);
}

export function sessionPath(sessionId: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) fail('INVALID_SESSION', 'Enter a Waxum session ID containing only ASCII letters, numbers, hyphens, or underscores.');
  return '/sessions/' + encodeURIComponent(sessionId);
}

export function canChangeSender(to: string, replyTo: unknown, sendAt?: unknown): boolean {
  return !to.endsWith('@lid') && !replyTo && !sendAt;
}

interface ReserveTrace {
  nodeName: string;
  priority: number;
  recordSent: (receipt: IDataObject) => void;
}

export interface SenderSelection {
  session: Json;
  sessionId: string;
  fallbackFromSessionId?: string;
  trace?: ReserveTrace;
}

function reserveTrace(value: unknown): ReserveTrace | undefined {
  const {nodeName, priority, recordSent} = object(value);
  if (typeof nodeName === 'string' && typeof priority === 'number' && typeof recordSent === 'function') {
    return {nodeName, priority, recordSent:recordSent as ReserveTrace['recordSent']};
  }
}

export function reportConfirmedSender(selection: SenderSelection, messageId: unknown): IDataObject {
  const {session, sessionId, fallbackFromSessionId, trace} = selection;
  const sentBy = {
    sessionId,
    sessionName: typeof session.name === 'string' && session.name.trim() ? session.name.trim() : sessionId,
    fallbackUsed: Boolean(fallbackFromSessionId),
    ...(trace ? {fallbackNode:trace.nodeName, priority:trace.priority} : {}),
  };
  if (trace) {
    try {
      trace.recordSent({success:true, sendStatus:'sent', deliveryStatus:'unconfirmed',
        messageId: typeof messageId === 'string' ? messageId : null, sentBy});
    } catch {
      // An execution log failure must not turn a confirmed send into a retry.
    }
  }
  return sentBy;
}

/** Resolves an available sender before any send request. */
export async function selectSender(
  primaryId: string, expectedPhone: string | undefined, fallback: unknown,
  check: (id: string, expectedPhone: string | undefined, hasFallback: boolean) => Promise<Json>,
): Promise<SenderSelection> {
  const loadFallback = typeof fallback === 'function' ? fallback as () => Promise<unknown> : undefined;
  const reserves = (configuration: unknown) => {
    const sessions = object(configuration).sessions;
    if (!Array.isArray(sessions)) return [];
    const reserved = new Set([primaryId]);
    return sessions.map(raw => {
      const {sessionId, expectedSenderPhone, trace} = object(raw);
      const id = String(typeof sessionId === 'string' ? sessionId : object(sessionId).value ?? '').trim();
      sessionPath(id);
      if (reserved.has(id)) fail('DUPLICATE_FALLBACK_SESSION', 'Choose different primary and fallback sessions.');
      reserved.add(id);
      return {id, expectedPhone: typeof expectedSenderPhone === 'string' ? expectedSenderPhone.trim() : undefined,
        trace:reserveTrace(trace)};
    });
  };
  const candidates = reserves(fallback);
  const hasFallback = Boolean(loadFallback) || candidates.length > 0;
  // These errors come from checking a session, before a message can be submitted.
  const isUnavailable = (error: unknown) => error instanceof WaxumError
    ? !error.uncertain && (error.code === 'SESSION_DISCONNECTED' || error.code === 'SESSION_NOT_FOUND')
    : httpStatus(error) === 404;
  try {
    return {session: await check(primaryId, expectedPhone, hasFallback), sessionId:primaryId};
  } catch (error) {
    if (!hasFallback || !isUnavailable(error)) throw error;
  }

  for (const candidate of loadFallback ? reserves(await loadFallback()) : candidates) {
    const {id, expectedPhone:phone} = candidate;
    try {
      const session = await check(id, phone, true);
      return {session, sessionId:id, fallbackFromSessionId:primaryId, trace:candidate.trace};
    } catch (error) {
      if (!isUnavailable(error)) throw error;
    }
  }
  return fail('FALLBACK_UNAVAILABLE', 'The primary and fallback sessions are unavailable. No message was sent.');
}

export function loggedIn(session: Json): boolean {
  return session.status === 'logged_in' && session.is_logged_in === true;
}

export function verifySenderPhone(session: Json, expectedPhone?: string): void {
  if (expectedPhone) {
    const expected = recipient(expectedPhone);
    if (expected.group || phoneKey(String(session.phone_number ?? '')) !== phoneKey(expected.to)) {
      fail('SENDER_MISMATCH', 'The connected phone number does not match the expected sender. No message was sent.');
    }
  }
}

export async function checkSession(sessionId: string, expectedPhone: string | undefined, request: Request, requireConnected = true, expectedProvider?: string): Promise<Json> {
  let session: Json;
  try { session = object(await request('GET', sessionPath(sessionId))); }
  catch (error) {
    if (error instanceof WaxumError) throw error;
    if (httpStatus(error) === 404) return fail('SESSION_NOT_FOUND', 'The session was not found. No message was sent.');
    return fail('SESSION_CHECK_FAILED', 'The session check failed. No message was sent.');
  }
  if (expectedProvider && session.provider !== expectedProvider) fail('CHANNEL_MISMATCH', 'The selected session belongs to another channel.');
  if (session.id !== sessionId || (requireConnected && !loggedIn(session))) {
    fail('SESSION_DISCONNECTED', 'The session is disconnected. Connect WhatsApp before sending.');
  }
  if (requireConnected || session.is_logged_in === true) verifySenderPhone(session, expectedPhone);
  return session;
}

export async function resolveTarget(target: { to: string; group: boolean }, path: string, request: Request, allowUnregistered = false): Promise<{ canonicalTo: string; exists: boolean }> {
  if (target.group || target.to.endsWith('@lid')) return { canonicalTo: target.to, exists: true };
  let lookup: Json;
  try { lookup = object(await request('POST', path + '/contacts/check', { phones: [target.to] })); }
  catch { return fail('RECIPIENT_CHECK_FAILED', 'The recipient check failed. No message was sent.'); }
  const hits = lookup.results;
  if (allowUnregistered && Array.isArray(hits) && hits.length === 1 && object(hits[0]).is_registered === false) {
    return { canonicalTo: target.to, exists: false };
  }
  if (!Array.isArray(hits) || hits.length !== 1 || object(hits[0]).is_registered !== true) {
    fail('RECIPIENT_UNREGISTERED', 'WhatsApp did not confirm the recipient. No message was sent.');
  }
  const hit = object(hits[0]);
  const canonicalTo = String(hit.jid || hit.phone || '').replace(/@s\.whatsapp\.net$/, '');
  if (!/^\d{10,15}$/.test(canonicalTo) || phoneKey(canonicalTo) !== phoneKey(target.to)) {
    fail('RECIPIENT_MISMATCH', 'The lookup returned a different recipient. No message was sent.');
  }
  return { canonicalTo, exists: true };
}

export function phoneKey(value: string): string {
  let digits = value.replace(/\D/g, '');
  if (digits.startsWith('55') && digits.length === 13 && digits[4] === '9') {
    digits = digits.slice(0, 4) + digits.slice(5);
  }
  return digits;
}

export function apiBase(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { return fail('INVALID_URL', 'Enter a valid API URL.'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash ||
      !['', '/', '/api/v1', '/api/v1/'].includes(url.pathname)) {
    return fail('INVALID_URL', 'Enter the Waxum HTTPS URL without credentials, query parameters, or extra path segments.');
  }
  return url.origin + '/api/v1';
}

export function recipient(value: string): { to: string; group: boolean } {
  const input = value.trim();
  if (/^\d{5,30}(?:-\d{5,20})?@g\.us$/.test(input)) return { to: input, group: true };
  const phone = input.replace(/@(c\.us|s\.whatsapp\.net)$/, '');
  if (!/^\+?[\d\s().-]+$/.test(phone)) return fail('INVALID_RECIPIENT', 'Enter a phone number with its country code or a group ID.');
  const digits = phone.replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(digits)) return fail('INVALID_RECIPIENT', 'Enter a phone number with a country code and 10 to 15 digits.');
  return { to: digits, group: false };
}

function storedJid(value: string): string | undefined {
  if (/^\d{5,30}(?:-\d{5,20})?@g\.us$/.test(value)) return value;
  if (/^\d{5,30}(?::\d+)?@(?:s\.whatsapp\.net|lid)$/.test(value)) return value;
  if (/^\d{10,15}$/.test(value)) return value + '@s.whatsapp.net';
  return undefined;
}

/** Confirm this send using only an ACK or the original message's stored status. */
export async function confirmSend(
  path: string, canonicalTo: string, response: Json, request: Request, sleep = n8nSleep,
): Promise<void> {
  const id = response.message_id;
  if (typeof id !== 'string' || !id.trim() || id.length > 255) {
    fail('SEND_UNCONFIRMED', 'Waxum did not confirm the send. Check the history before retrying.', true);
  }
  const accepted = response.status === 'sent' && response.server_ack === true;
  const pending = (code: string, message: string, deliveryStatus: DeliveryFailure['deliveryStatus'] = 'unconfirmed') => {
    throw new WaxumError(code, message + ' Message ID: ' + id, true, {accepted, messageId: id, deliveryStatus});
  };
  if (response.status === 'rejected') {
    return pending('SEND_REJECTED', 'WhatsApp rejected the message.', 'failed');
  }
  if (response.status !== 'sent' || response.server_ack === false) {
    return pending('SEND_UNCONFIRMED', 'The WhatsApp server did not confirm the send. Check the history before retrying.');
  }
  const expected = storedJid(canonicalTo);
  const actual = typeof response.to === 'string' ? storedJid(response.to) : expected;
  if (!expected || !actual) return pending('DELIVERY_CHAT_UNKNOWN', 'The receipt chat could not be identified. Check the history before retrying.');
  const group = expected.endsWith('@g.us');
  if (group !== actual.endsWith('@g.us') || (group && actual !== expected) ||
      (expected.endsWith('@lid') && actual.endsWith('@lid') && actual !== expected) ||
      (expected.endsWith('@s.whatsapp.net') && actual.endsWith('@s.whatsapp.net') &&
        phoneKey(expected.split('@')[0]) !== phoneKey(actual.split('@')[0]))) {
    return pending('DELIVERY_CHAT_MISMATCH', 'The receipt chat does not match the recipient. Check the history before retrying.');
  }
  // New gateways return the server ACK directly; older gateways require a bounded receipt lookup.
  if (accepted) return;
  const route = path + '/store/chats/' + encodeURIComponent(actual) + '/messages/' + encodeURIComponent(id);
  const waitMs = 6000;
  const interval = 500;
  const deadline = performance.now() + waitMs;
  const read = async (remaining: number) => {
    try { return object(await request('GET', route, undefined, Math.min(remaining, 2000))); }
    catch { return {}; }
  };
  const attempts = Math.ceil(waitMs / interval) + 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) break;
    const message = await read(remaining);
    if (message.id !== undefined) {
      if (message.id !== id || message.chat_jid !== actual || message.from_me !== true) {
        return pending('DELIVERY_RECEIPT_MISMATCH', 'Waxum returned a receipt record that does not match this outgoing message.');
      }
      if (message.status === 0) {
        return pending('SEND_REJECTED', 'Waxum recorded a failure for this message.', 'failed');
      }
      if ([2, 3, 4, 5].includes(message.status as number)) return;
    }
    const pause = Math.min(interval, Math.floor(deadline - performance.now()));
    if (pause <= 0 || attempt + 1 === attempts) break;
    try { await sleep(pause); }
    catch { return pending('DELIVERY_CHECK_CANCELLED', 'WhatsApp receipt verification stopped. Check the history before retrying.'); }
  }
  return pending('SEND_UNCONFIRMED', 'The WhatsApp server did not confirm the send. Check the history before retrying.');
}

/** No message POST is retried: a lost response can still mean WhatsApp accepted the send. */
export async function sendText(input: SendInput, request: Request, sleep = n8nSleep): Promise<Json> {
  const primaryId = input.sessionId.trim();
  const target = recipient(input.to);
  const operation = input.operation ?? 'text';
  if (!['text', 'document', 'check'].includes(operation)) fail('INVALID_OPERATION', 'Select a valid Waxum operation.');
  if (operation === 'text' && !input.text.trim()) fail('EMPTY_MESSAGE', 'Enter a message.');
  if (operation === 'check' && target.group) fail('INVALID_CHECK_RECIPIENT', 'Checking a number requires an individual phone number.');
  if (operation === 'document') {
    let url: URL;
    try { url = new URL(input.media ?? ''); } catch { return fail('INVALID_DOCUMENT_URL', 'Enter the HTTP or HTTPS URL of the document.'); }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) fail('INVALID_DOCUMENT_URL', 'Enter a valid document URL.');
  }
  const options = input.options ?? {};
  const delayMs = options.delayMs ?? 0;
  if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 10000) fail('INVALID_DELAY', 'Enter a delay from 0 to 10,000 ms.');
  const viableFallback = operation !== 'check' && !options.validationOnly && canChangeSender(target.to, undefined)
    ? input.fallbackSessions : undefined;
  const {sessionId, fallbackFromSessionId} = await selectSender(primaryId, options.expectedSenderPhone, viableFallback,
    (id, phone, hasFallback) => checkSession(id, phone, request, true, hasFallback ? 'whatsapp_web' : undefined));
  const path = sessionPath(sessionId);
  const { canonicalTo, exists } = await resolveTarget(target, path, request, operation === 'check');
  if (operation === 'check') {
    return { success: true, provider: 'waxum', data: [{ exists, jid: canonicalTo + '@s.whatsapp.net', number: target.to }] };
  }
  if (options.validationOnly === true) {
    return { success: true, provider: 'waxum', dryRun: true, messagesSent: 0,
      sessionId, sessionConnected: true, recipientResolved: true,
      preview: { to: target.to, canonicalTo, text: input.text, operation,
        ...(operation === 'document' ? { media: input.media, fileName: input.fileName, caption: input.caption } : {}) } };
  }
  if (delayMs) await sleep(delayMs);
  let response: Json;
  const body = operation === 'document'
    ? { to: canonicalTo, document: { url: input.media }, filename: input.fileName || 'document.pdf', caption: input.caption || '' }
    : { to: canonicalTo, text: input.text, link_preview: options.linkPreview === true };
  try { response = object(await request('POST', path + '/messages/' + operation, body)); }
  catch {
    fail('SEND_UNCERTAIN', 'Waxum did not confirm the send. Check the history and receipts before retrying to avoid duplicates.', true);
  }
  await confirmSend(path, canonicalTo, response, request, sleep);
  return { success: true, provider: 'waxum', accepted: true, sendStatus: 'sent', deliveryStatus: 'unconfirmed',
    data: { key: { id: response.message_id, fromMe: true, remoteJid: target.group ? target.to : target.to + '@s.whatsapp.net' },
      message: operation === 'text' ? { conversation: input.text } : { documentMessage: { fileName: input.fileName, caption: input.caption } }, messageTimestamp: response.timestamp ?? null,
      status: 'PENDING', waxum: response }, waxum: { sessionId, canonicalTo, ...(fallbackFromSessionId ? {fallbackFromSessionId} : {}) } };
}
