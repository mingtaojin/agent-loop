import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, WSClient, EventDispatcher, Domain, LoggerLevel, defaultHttpInstance, type HttpInstance, type HttpRequestOptions } from '@larksuiteoapi/node-sdk';
import { z } from 'zod';
import { normalizeDecisionContent, stripRecommendationSuffix } from '../decision-content.js';
import { UncertainOperationError, decisionResolutionActionSchema, errorMessage, type ApprovalAction, type Attachment, type DecisionInterrupt, type IncomingMessage, type PendingRequest, type ReplyTarget } from '../domain.js';
import { FeishuApiError, FeishuRateLimitError, GroupCreationRejected, StatusCardUnrecoverableError, TaskGroupUnavailable, TopNoticePermissionError, type FeishuCardDelivery, type FeishuDecisionCallbackAction, type FeishuDecisionCallbackResponse, type FeishuDecisionCardDelivery, type FeishuPort, type FeishuReconnectEvent, type FeishuSendRenderMode, type FeishuStatusCardDelivery } from '../ports.js';
import { sanitizeSecretText } from '../security.js';
import { buildFeishuDecisionCard, buildLegacyFeishuDecisionCard, type FeishuDecisionCardButton, type FeishuDecisionCardSelect } from './feishu-decision-card.js';
import { isRecoverableRichFormatError, planFeishuDelivery, splitPlainTextByBudget } from './feishu-message-format.js';

export class FeishuDecisionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeishuDecisionValidationError';
  }
}

export interface FeishuOptions {
  appId: string;
  appSecret: string;
  userOpenId: string;
  requestTimeoutMs?: number;
  isCollaborativeChat?: (chatId: string) => boolean;
}

export interface ParseFeishuMessageOptions {
  allowNonOwner?: boolean;
}
type FeishuApi = {
  chat: Pick<Client['im']['v1']['chat'], 'list' | 'get' | 'create'> & Partial<Pick<Client['im']['v1']['chat'], 'delete'>>;
  chatTopNotice?: Pick<Client['im']['v1']['chatTopNotice'], 'putTopNotice'>;
  message: Pick<Client['im']['v1']['message'], 'list' | 'create'>;
  messageResource: Pick<Client['im']['v1']['messageResource'], 'get'>;
};
export interface FeishuDependencies {
  api?: FeishuApi;
  cardkit?: {
    card: Pick<Client['cardkit']['v1']['card'], 'create' | 'idConvert'> & Partial<Pick<Client['cardkit']['v1']['card'], 'settings' | 'update'>>;
    cardElement: Pick<Client['cardkit']['v1']['cardElement'], 'patch' | 'delete'> & Partial<Pick<Client['cardkit']['v1']['cardElement'], 'content'>>;
  };
  cardkitNative?: boolean;
  socket?: Pick<WSClient, 'start' | 'close'>;
}
const id = z.string().min(1);
const timestamp = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().safe().nonnegative());
const optionalMessageId = z.preprocess(value => value === null || value === '' ? undefined : value, id.optional());
const eventSchema = z.object({
  sender: z.object({ sender_type: z.string(), sender_id: z.object({ open_id: id.optional() }).optional() }),
  message: z.object({ message_id: id, chat_id: id, chat_type: z.enum(['p2p', 'group']).default('group'), create_time: timestamp, message_type: id, content: z.string(),
    parent_id: optionalMessageId, root_id: optionalMessageId, thread_id: optionalMessageId }),
});
const historySchema = z.object({
  message_id: id, chat_id: id, create_time: timestamp, msg_type: id, deleted: z.boolean().optional(),
  sender: z.object({ sender_type: z.string(), id_type: z.string(), id: id }),
  body: z.object({ content: z.string() }), parent_id: optionalMessageId, root_id: optionalMessageId,
  thread_id: optionalMessageId, upper_message_id: optionalMessageId,
});
const postNode = z.discriminatedUnion('tag', [
  z.object({ tag: z.literal('text'), text: z.string() }),
  z.object({ tag: z.literal('a'), text: z.string(), href: z.string() }),
  z.object({ tag: z.literal('at'), user_id: z.string(), user_name: z.string().optional() }),
  z.object({ tag: z.literal('img'), image_key: id }),
  z.object({ tag: z.literal('file'), file_key: id, file_name: z.string() }),
  z.object({ tag: z.literal('emotion'), emoji_type: z.string() }),
  z.object({ tag: z.literal('hr') }),
  z.object({ tag: z.literal('code_block'), text: z.string() }),
  z.object({ tag: z.literal('md'), text: z.string() }),
]);
const postSchema = z.object({ title: z.string().optional(), content: z.array(z.array(postNode)) });
function replyTarget(parentId: string | undefined, rootId: string | undefined): ReplyTarget | undefined {
  if (!parentId && !rootId) return undefined;
  return { parentId: parentId ?? null, rootId: rootId ?? null };
}
function content(messageType: string, raw: string): Pick<IncomingMessage, 'text' | 'attachments'> {
  const value: unknown = JSON.parse(raw);
  switch (messageType) {
    case 'text': return { text: z.object({ text: z.string() }).parse(value).text, attachments: [] };
    case 'image': return { text: '', attachments: [{ key: z.object({ image_key: id }).parse(value).image_key, name: 'image', kind: 'image' }] };
    case 'file': {
      const file = z.object({ file_key: id, file_name: z.string() }).parse(value);
      return { text: '', attachments: [{ key: file.file_key, name: file.file_name, kind: 'file' }] };
    }
    case 'post': {
      const parsed = postSchema.safeParse(value);
      const localized = parsed.success ? null : z.record(z.string(), postSchema).parse(value);
      const post = parsed.success ? parsed.data : localized?.zh_cn ?? localized?.en_us ?? Object.values(localized ?? {})[0];
      if (!post) throw new Error('Feishu rich post has no readable content');
      const attachments: Attachment[] = [];
      const lines = post.content.map(row => row.map(node => {
        switch (node.tag) {
          case 'text': case 'code_block': case 'md': return node.text;
          case 'a': return `${node.text} (${node.href})`;
          case 'at': return `@${node.user_name ?? node.user_id}`;
          case 'img': attachments.push({ key: node.image_key, name: 'image', kind: 'image' }); return '';
          case 'file': attachments.push({ key: node.file_key, name: node.file_name, kind: 'file' }); return '';
          case 'emotion': return `[${node.emoji_type}]`;
          case 'hr': return '\n';
        }
      }).join(''));
      const title = post.title?.trim() ? [post.title] : [];
      return { text: [...title, ...lines].join('\n'), attachments };
    }
    default: throw new Error(`Unsupported Feishu user message type: ${messageType}`);
  }
}
function parseCollaboratorPost(value: unknown): Pick<IncomingMessage, 'text' | 'attachments'> | null {
  const isPostLike = (candidate: unknown): candidate is { title?: unknown; content: unknown[] } => (
    typeof candidate === 'object'
    && candidate !== null
    && Array.isArray((candidate as { content?: unknown }).content)
  );
  let post: { title?: unknown; content: unknown[] } | null = null;
  if (isPostLike(value)) {
    post = value;
  } else if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const candidate = record.zh_cn ?? record.en_us ?? Object.values(record).find(isPostLike);
    if (isPostLike(candidate)) post = candidate;
  }
  if (!post) return null;
  const attachments: Attachment[] = [];
  const lines: string[] = [];
  for (const row of post.content) {
    if (!Array.isArray(row)) continue;
    const parts: string[] = [];
    for (const rawNode of row) {
      if (typeof rawNode !== 'object' || rawNode === null) continue;
      const node = rawNode as Record<string, unknown>;
      const tag = typeof node.tag === 'string' ? node.tag : '';
      switch (tag) {
        case 'text':
        case 'code_block':
        case 'md':
          if (typeof node.text === 'string') parts.push(node.text);
          break;
        case 'a':
          if (typeof node.text === 'string' && typeof node.href === 'string') {
            parts.push(`${node.text} (${node.href})`);
          }
          break;
        case 'at': {
          const label = typeof node.user_name === 'string'
            ? node.user_name
            : (typeof node.user_id === 'string' ? node.user_id : '');
          if (label) parts.push(`@${label}`);
          break;
        }
        case 'img':
          if (typeof node.image_key === 'string' && node.image_key.length > 0) {
            attachments.push({ key: node.image_key, name: 'image', kind: 'image' });
          }
          break;
        case 'file':
          break;
        case 'emotion':
          if (typeof node.emoji_type === 'string') parts.push(`[${node.emoji_type}]`);
          break;
        case 'hr':
          parts.push('\n');
          break;
        default:
          break;
      }
    }
    lines.push(parts.join(''));
  }
  const title = typeof post.title === 'string' && post.title.trim() ? [post.title] : [];
  const text = [...title, ...lines].join('\n');
  if (text.trim().length === 0 && attachments.length === 0) return null;
  return { text, attachments };
}
function collaboratorContent(messageType: string, raw: string): Pick<IncomingMessage, 'text' | 'attachments'> | null {
  if (messageType !== 'text' && messageType !== 'post' && messageType !== 'image') {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  switch (messageType) {
    case 'text': {
      const parsed = z.object({ text: z.string() }).safeParse(value);
      return parsed.success ? { text: parsed.data.text, attachments: [] } : null;
    }
    case 'image': {
      const parsed = z.object({ image_key: id }).safeParse(value);
      return parsed.success
        ? { text: '', attachments: [{ key: parsed.data.image_key, name: 'image', kind: 'image' }] }
        : null;
    }
    case 'post':
      return parseCollaboratorPost(value);
    default:
      return null;
  }
}
export function parseFeishuEvent(raw: unknown, userOpenId: string, options?: ParseFeishuMessageOptions): IncomingMessage | null {
  const event = eventSchema.parse(raw);
  const senderOpenId = event.sender.sender_id?.open_id;
  if (event.sender.sender_type !== 'user' || !senderOpenId) return null;
  const isOwner = senderOpenId === userOpenId;
  if (!isOwner && (options?.allowNonOwner !== true || event.message.chat_type !== 'group')) return null;
  const parsedContent = isOwner
    ? content(event.message.message_type, event.message.content)
    : collaboratorContent(event.message.message_type, event.message.content);
  if (!parsedContent) return null;
  const replyTo = replyTarget(event.message.parent_id, event.message.root_id);
  return { id: event.message.message_id, chatId: event.message.chat_id, senderId: senderOpenId,
    createdAt: event.message.create_time, chatType: event.message.chat_type, ...parsedContent,
    ...(replyTo ? { replyTo } : {}) };
}
export function parseFeishuHistory(raw: unknown, userOpenId: string, options?: ParseFeishuMessageOptions): IncomingMessage | null {
  const envelope = z.object({ deleted: z.boolean().optional(), sender: z.object({
    sender_type: z.string(), id_type: z.string().optional(), id: z.string().optional(),
  }).optional() }).parse(raw);
  const senderOpenId = envelope.sender?.id;
  if (envelope.deleted || envelope.sender?.sender_type !== 'user' || envelope.sender.id_type !== 'open_id' || !senderOpenId) return null;
  const isOwner = senderOpenId === userOpenId;
  if (!isOwner && options?.allowNonOwner !== true) return null;
  const message = isOwner ? historySchema.parse(raw) : historySchema.safeParse(raw).data;
  if (!message) return null;
  const parsedContent = isOwner
    ? content(message.msg_type, message.body.content)
    : collaboratorContent(message.msg_type, message.body.content);
  if (!parsedContent) return null;
  const replyTo = replyTarget(message.parent_id, message.root_id);
  return { id: message.message_id, chatId: message.chat_id, senderId: senderOpenId,
    createdAt: message.create_time, chatType: 'group', ...parsedContent,
    ...(replyTo ? { replyTo } : {}) };
}
const approvalSchema = z.object({
  id, taskId: id, threadId: id, turnId: id, requestId: id,
  decision: z.enum(['approve', 'reject']), chatId: id, senderId: id, epoch: id,
});
const decisionPayloadSchema = z.object({
  decisionId: id,
  expectedVersion: z.number().int().positive(),
  action: decisionResolutionActionSchema,
  optionId: id.optional(),
  requiresOption: z.boolean().optional(),
  explicitEditsButton: z.boolean().optional(),
  chatId: id,
  senderId: id,
});
type SignedDecisionPayload = z.infer<typeof decisionPayloadSchema>;
const actionEventSchema = z.object({
  operator: z.object({ open_id: id }),
  context: z.object({ open_chat_id: id, open_message_id: id.optional() }).optional(),
  open_chat_id: id.optional(),
  open_message_id: id.optional(),
  action: z.object({ value: z.record(z.string(), z.unknown()).optional(), tag: z.string().optional(),
    form_value: z.record(z.string(), z.unknown()).optional() }),
});
function tokenKey(purpose: 'approval' | 'decision', options: FeishuOptions): Buffer {
  return createHash('sha256').update(`agent-loop:${purpose}:v1:${options.appId}:`).update(options.appSecret).digest();
}
function sealToken(purpose: 'approval' | 'decision', payload: unknown, options: FeishuOptions): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', tokenKey(purpose, options), nonce);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url');
}
function unsealToken<T>(purpose: 'approval' | 'decision', token: unknown, schema: z.ZodType<T>, options: FeishuOptions, label: string): T {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]+$/.test(token)) {
    throw new Error(`Invalid Feishu ${label} action`);
  }
  const bytes = Buffer.from(token, 'base64url');
  if (bytes.length < 29) throw new Error(`Invalid Feishu ${label} action`);
  const decipher = createDecipheriv('aes-256-gcm', tokenKey(purpose, options), bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  const plaintext = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
  return schema.parse(JSON.parse(plaintext.toString('utf8')));
}
function approvalToken(action: ApprovalAction, options: FeishuOptions): string {
  return sealToken('approval', action, options);
}
function decisionToken(payload: SignedDecisionPayload, options: FeishuOptions): string {
  return sealToken('decision', payload, options);
}
function parseApproval(raw: unknown, options: FeishuOptions, includeMessageId = false): ApprovalAction | null {
  const envelope = z.object({ operator: z.object({ open_id: z.string().optional() }).optional() }).parse(raw);
  if (envelope.operator?.open_id !== options.userOpenId) return null;
  const event = actionEventSchema.parse(raw);
  const action = unsealToken('approval', event.action.value?.agent_loop_approval, approvalSchema, options, 'approval');
  const chatId = event.context?.open_chat_id ?? event.open_chat_id;
  if (!chatId || (event.context && event.open_chat_id && event.context.open_chat_id !== event.open_chat_id)
    || action.chatId !== chatId || action.senderId !== event.operator.open_id) {
    throw new Error('Feishu approval actor or chat does not match its request');
  }
  const messageId = event.context?.open_message_id ?? event.open_message_id;
  return includeMessageId && messageId ? { ...action, messageId } : action;
}
export function parseDecisionAction(raw: unknown, options: FeishuOptions): FeishuDecisionCallbackAction | null {
  const envelope = z.object({ operator: z.object({ open_id: z.string().optional() }).optional() }).parse(raw);
  if (envelope.operator?.open_id !== options.userOpenId) return null;
  const event = actionEventSchema.parse(raw);
  const payload = unsealToken('decision', event.action.value?.agent_loop_decision, decisionPayloadSchema, options, 'decision');
  const chatId = event.context?.open_chat_id ?? event.open_chat_id;
  if (!chatId || (event.context && event.open_chat_id && event.context.open_chat_id !== event.open_chat_id)
    || payload.chatId !== chatId || payload.senderId !== event.operator.open_id || payload.senderId !== options.userOpenId) {
    throw new Error('Feishu decision actor or chat does not match its request');
  }
  const rawNote = event.action.form_value?.decision_note;
  const note = typeof rawNote === 'string' && rawNote.trim().length > 0 ? rawNote.trim() : undefined;
  const rawOption = event.action.form_value?.decision_option;
  const selectedOption = typeof rawOption === 'string' && rawOption.trim().length > 0 ? rawOption.trim() : undefined;

  let action: FeishuDecisionCallbackAction['action'];
  let optionId: string | undefined;

  if (payload.action === 'reject') {
    action = 'reject';
  } else if (payload.action === 'approve_with_edits') {
    if (!note) {
      throw new FeishuDecisionValidationError('请先在输入框填写微调意见');
    }
    action = 'approve_with_edits';
    optionId = payload.optionId;
  } else if (payload.action === 'approve' && payload.requiresOption === true) {
    if (!selectedOption) {
      throw new FeishuDecisionValidationError('请先在上方下拉框中选择要采用的方案');
    }
    optionId = selectedOption;
    action = note ? 'approve_with_edits' : 'approve';
  } else if (payload.action === 'approve') {
    if (payload.explicitEditsButton === true && note !== undefined) {
      throw new FeishuDecisionValidationError('检测到你已填写意见，请点「带意见批准」确认');
    }
    action = note ? 'approve_with_edits' : 'approve';
    optionId = payload.optionId;
  } else {
    action = payload.action;
    optionId = payload.optionId;
  }

  const messageId = event.context?.open_message_id ?? event.open_message_id;
  return {
    decisionId: payload.decisionId,
    expectedVersion: payload.expectedVersion,
    action,
    ...(optionId !== undefined ? { optionId } : {}),
    ...(note !== undefined ? { note } : {}),
    chatId,
    senderId: payload.senderId,
    ...(messageId ? { messageId } : {}),
  };
}
function stableUuid(value: string): string {
  const hash = createHash('sha256').update(value).digest('hex').slice(0, 32);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20)}`;
}
const UNRECOVERABLE_STATUS_CARD_CODES = new Set([200740, 200741, 230002, 230011, 230025, 231003]);
const TOP_NOTICE_PERMISSION_CODES = new Set([99991672, 232017]);
const RATE_LIMIT_CODES = new Set([99991400, 11232, 200710]);

function readHeaderValue(headers: unknown, targetName: string): string | null {
  if (!headers || typeof headers !== 'object') return null;
  const getter = (headers as { get?: unknown }).get;
  if (typeof getter === 'function') {
    const val = (getter as (name: string) => unknown).call(headers, targetName);
    if (typeof val === 'string') return val;
    if (typeof val === 'number') return String(val);
  }
  const lower = targetName.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() !== lower) continue;
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return String(value);
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  }
  return null;
}

function parseRateLimitResetMs(headers: unknown): number | null {
  const raw = readHeaderValue(headers, 'x-ogw-ratelimit-reset');
  if (raw === null) return null;
  const seconds = Number(raw.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.round(seconds * 1000);
}

function extractHttpResponseError(error: unknown): { status: number | null; headers: unknown; code: number | null; msg: string | null } | null {
  if (!error || typeof error !== 'object') return null;
  const response = (error as { response?: unknown }).response;
  if (!response || typeof response !== 'object') return null;
  const typed = response as { status?: unknown; headers?: unknown; data?: unknown };
  const status = typeof typed.status === 'number' ? typed.status : null;
  const data = typed.data && typeof typed.data === 'object' ? (typed.data as { code?: unknown; msg?: unknown }) : null;
  const code = typeof data?.code === 'number' ? data.code : null;
  const msg = typeof data?.msg === 'string' ? data.msg : null;
  return { status, headers: typed.headers, code, msg };
}

function isUnrecoverableStatusCard(code: number, msg: string): boolean {
  if (UNRECOVERABLE_STATUS_CARD_CODES.has(code)) return true;
  return /(?:card.*(?:not\s*found|expired|does\s*not\s*exist)|message.*(?:not\s*found|withdrawn|deleted)|卡片.*(?:过期|不存在)|消息.*(?:不存在|已撤回|已删除))/i.test(msg);
}

function translateStatusCardCodeError(code: number, msg: string, retryAfterMs: number | null = null): FeishuApiError {
  if (code === 232009 || code === 232006) return new TaskGroupUnavailable(code, msg);
  if (RATE_LIMIT_CODES.has(code)) return new FeishuRateLimitError(code, msg, retryAfterMs);
  if (isUnrecoverableStatusCard(code, msg)) return new StatusCardUnrecoverableError(code, msg);
  return new FeishuApiError(code, msg);
}

function rethrowTranslatedStatusCardError(error: unknown): never {
  if (error instanceof FeishuApiError || error instanceof UncertainOperationError) throw error;
  const http = extractHttpResponseError(error);
  if (http) {
    const msg = http.msg ?? errorMessage(error);
    if (http.status === 429) {
      throw new FeishuRateLimitError(http.code ?? 429, msg, parseRateLimitResetMs(http.headers));
    }
    if (http.code !== null) {
      throw translateStatusCardCodeError(http.code, msg, parseRateLimitResetMs(http.headers));
    }
  }
  throw new UncertainOperationError(`Feishu status card operation outcome is unknown: ${errorMessage(error)}`);
}

function check<T>(response: { code?: number; msg?: string; data?: T }): T {
  if (response?.code === 232009 || response?.code === 232006) throw new TaskGroupUnavailable(response.code, response.msg ?? 'Task group unavailable');
  if (!response || response.code !== 0) throw new FeishuApiError(response?.code ?? -1, response?.msg ?? 'unknown error');
  if (response.data == null) throw new Error('Feishu API response is missing data');
  return response.data;
}
function checkWrite<T>(response: { code?: number; msg?: string; data?: T }): T {
  if (!response || typeof response.code !== 'number' || (response.code === 0 && response.data == null)) {
    throw new UncertainOperationError('Feishu write returned an incomplete response');
  }
  return check(response);
}
function nextPage(data: { has_more?: boolean; page_token?: string }, seen: Set<string>): string | undefined {
  if (typeof data.has_more !== 'boolean') throw new Error('Feishu pagination is missing has_more');
  if (!data.has_more) return undefined;
  if (!data.page_token || seen.has(data.page_token)) throw new Error('Feishu pagination is incomplete or repeated');
  seen.add(data.page_token);
  return data.page_token;
}
function timeoutTransport(timeout: number): HttpInstance {
  const request = <T = unknown, R = T, D = unknown>(options: HttpRequestOptions<D>): Promise<R> =>
    defaultHttpInstance.request({ ...options, timeout }) as Promise<R>;
  return {
    request,
    get: (url, options) => request({ ...options, url, method: 'get' }),
    post: (url, data, options) => request({ ...options, url, data, method: 'post' }),
    put: (url, data, options) => request({ ...options, url, data, method: 'put' }),
    patch: (url, data, options) => request({ ...options, url, data, method: 'patch' }),
    delete: (url, options) => request({ ...options, url, method: 'delete' }),
    head: (url, options) => request({ ...options, url, method: 'head' }),
    options: (url, options) => request({ ...options, url, method: 'options' }),
  };
}
export class FeishuAdapter implements FeishuPort {
  private apiInstance: FeishuApi | undefined;
  private cardkitInstance: FeishuDependencies['cardkit'];
  private socket: Pick<WSClient, 'start' | 'close'> | undefined;
  private readonly http: HttpInstance;
  private readonly cardkitNative: boolean;
  readonly supportsStatusCards: boolean;
  private nextCardRequestAt = 0;
  constructor(private readonly options: FeishuOptions, dependencies: FeishuDependencies = {}) {
    this.http = timeoutTransport(options.requestTimeoutMs ?? 30_000);
    this.apiInstance = dependencies.api;
    this.cardkitInstance = dependencies.cardkit;
    this.cardkitNative = dependencies.cardkitNative ?? !dependencies.api;
    this.supportsStatusCards = !dependencies.api || Boolean(dependencies.cardkit);
    this.socket = dependencies.socket;
  }
  private get api(): FeishuApi {
    this.apiInstance ??= new Client({ appId: this.options.appId, appSecret: this.options.appSecret,
      domain: Domain.Feishu, httpInstance: this.http, loggerLevel: LoggerLevel.error }).im.v1;
    return this.apiInstance;
  }
  private get cardkit(): NonNullable<FeishuDependencies['cardkit']> {
    this.cardkitInstance ??= new Client({ appId: this.options.appId, appSecret: this.options.appSecret,
      domain: Domain.Feishu, httpInstance: this.http, loggerLevel: LoggerLevel.error }).cardkit.v1;
    return this.cardkitInstance;
  }
  private async paceCardRequest(): Promise<void> {
    const now = Date.now();
    const start = Math.max(now, this.nextCardRequestAt);
    this.nextCardRequestAt = start + 100;
    if (start > now) await delay(start - now);
  }
  async ensureGroup(input: { taskId: string; title: string; sourceUrl?: string; generation?: number; reconcileOnly?: boolean }): Promise<string> {
    const generation = input.generation ?? 0;
    const marker = `agent-loop:v1:${input.taskId}${generation ? `:generation:${generation}` : ''}`;
    const description = `${marker}\n${input.sourceUrl ?? ''}`;
    const matches = new Set<string>();
    const seen = new Set<string>();
    let token: string | undefined;
    try {
      do {
        const page = check(await this.api.chat.list({ params: { page_size: 100, page_token: token, user_id_type: 'open_id' } }));
        if (!page.items) throw new Error('Feishu chat list is missing items');
        for (const chat of page.items) {
          if (chat.description?.split('\n')[0] === marker) matches.add(id.parse(chat.chat_id));
        }
        token = nextPage(page, seen);
      } while (token);
    } catch (error) {
      if (!input.reconcileOnly) throw new GroupCreationRejected(error instanceof FeishuApiError ? error.code : -1, errorMessage(error));
      throw error;
    }
    if (matches.size > 1) throw new Error('Multiple Feishu groups claim the same task');
    const existing = [...matches][0];
    if (existing) { await this.verifyGroup(existing); return existing; }
    if (input.reconcileOnly) throw new UncertainOperationError('Previous group creation could not be reconciled; no replacement group created');
    let response: Awaited<ReturnType<FeishuApi['chat']['create']>>;
    try {
      response = await this.api.chat.create({ params: { user_id_type: 'open_id', uuid: stableUuid(`group:${input.taskId}${generation ? `:${generation}` : ''}`) },
        data: { name: input.title.slice(0, 80), description, owner_id: this.options.userOpenId,
          user_id_list: [this.options.userOpenId], chat_mode: 'group', chat_type: 'private', external: false } });
    } catch (error) {
      throw new UncertainOperationError(`Feishu group creation outcome is unknown: ${errorMessage(error)}`);
    }
    let data: NonNullable<typeof response.data>;
    try { data = checkWrite(response); }
    catch (error) {
      if (error instanceof FeishuApiError) throw new GroupCreationRejected(error.code, error.message);
      throw error;
    }
    const chatId = id.safeParse(data.chat_id);
    if (!chatId.success) throw new UncertainOperationError('Feishu group creation returned no valid chat_id');
    return chatId.data;
  }
  async verifyGroup(chatId: string): Promise<void> {
    const chat = z.object({ chat_status: id, owner_id: id, chat_mode: id, chat_type: id })
      .parse(check(await this.api.chat.get({ path: { chat_id: chatId }, params: { user_id_type: 'open_id' } })));
    if (chat.chat_status !== 'normal' || chat.owner_id !== this.options.userOpenId || chat.chat_mode !== 'group' || chat.chat_type !== 'private') {
      throw new TaskGroupUnavailable(0, 'Feishu task group is unavailable or its owner/privacy changed');
    }
  }
  async dissolveGroup(chatId: string): Promise<void> {
    if (!this.api.chat.delete) throw new Error('Feishu chat delete is unavailable');
    const response = await this.api.chat.delete({ path: { chat_id: chatId } });
    if (typeof response?.code !== 'number') throw new UncertainOperationError('Feishu group deletion returned an incomplete response');
    if (response?.code === 232009) return;
    if (response?.code !== 0) check(response);
  }
  private async sendMessagePayload(chatId: string, msgType: 'text' | 'post' | 'interactive', content: string, uuid: string): Promise<string> {
    let response: Awaited<ReturnType<FeishuApi['message']['create']>>;
    try {
      response = await this.api.message.create({ params: { receive_id_type: 'chat_id' },
        data: { receive_id: chatId, msg_type: msgType, content, uuid } });
    } catch (error) {
      throw new UncertainOperationError(`Feishu message delivery outcome is unknown: ${errorMessage(error)}`);
    }
    const data = checkWrite(response);
    const messageId = id.safeParse(data.message_id);
    if (!messageId.success) throw new UncertainOperationError('Feishu message delivery returned no valid message_id');
    return messageId.data;
  }
  async send(input: { chatId: string; text: string; id: string; renderMode?: FeishuSendRenderMode }): Promise<{ messageId: string }> {
    const plan = planFeishuDelivery(input.text, input.renderMode ?? 'auto');
    let firstMessageId: string | null = null;
    for (let index = 0; index < plan.segments.length; index++) {
      const segment = plan.segments[index]!;
      const uuid = index === 0 ? stableUuid(`message:${input.id}`) : stableUuid(`message:${input.id}:part:${index}`);
      let deliveredId: string;
      try {
        deliveredId = await this.sendMessagePayload(input.chatId, segment.msgType, segment.content, uuid);
      } catch (error) {
        if (segment.msgType !== 'text'
          && error instanceof FeishuApiError
          && !(error instanceof TaskGroupUnavailable)
          && isRecoverableRichFormatError(error.code)) {
          const fallbackChunks = splitPlainTextByBudget(segment.fallbackText);
          let fallbackFirstId: string | null = null;
          for (let subIndex = 0; subIndex < fallbackChunks.length; subIndex++) {
            const fallbackUuid = stableUuid(`message:${input.id}:part:${index}:fallback:text:${subIndex}`);
            const subId = await this.sendMessagePayload(
              input.chatId,
              'text',
              JSON.stringify({ text: fallbackChunks[subIndex]! }),
              fallbackUuid,
            );
            fallbackFirstId ??= subId;
          }
          deliveredId = fallbackFirstId!;
        } else {
          throw error;
        }
      }
      firstMessageId ??= deliveredId;
    }
    if (!firstMessageId) throw new UncertainOperationError('Feishu message delivery returned no valid message_id');
    return { messageId: firstMessageId };
  }
  async sendApproval(input: { chatId: string; id: string; taskId: string; request: PendingRequest }): Promise<FeishuCardDelivery> {
    if (input.request.kind !== 'approval' && input.request.kind !== 'permissions') throw new Error('Only native approvals can create approval cards');
    const approvalValue = (decision: ApprovalAction['decision']) => ({
      agent_loop_approval: approvalToken({
        id: `${input.id}:${decision}`, taskId: input.taskId, chatId: input.chatId, senderId: this.options.userOpenId,
        threadId: input.request.threadId, turnId: input.request.turnId, requestId: input.request.id,
        epoch: input.request.connectionEpoch, decision,
      }, this.options),
    });
    const button = (decision: ApprovalAction['decision'], text: string) => ({
      tag: 'button', text: { tag: 'plain_text', content: text }, type: decision === 'approve' ? 'primary' : 'default',
      value: approvalValue(decision),
    });
    const buttonV2 = (decision: ApprovalAction['decision'], text: string) => ({
      tag: 'button', text: { tag: 'plain_text', content: text }, type: decision === 'approve' ? 'primary' : 'default',
      behaviors: [{ type: 'callback', value: approvalValue(decision) }],
    });
    const legacyCard = { config: { wide_screen_mode: true }, header: { title: { tag: 'plain_text', content: '工具操作请求' } },
      elements: [
        { tag: 'div', text: { tag: 'plain_text', content: input.request.prompt } },
        { tag: 'div', text: { tag: 'plain_text', content: `原生请求 ${input.request.method}` } },
        { tag: 'action', actions: [button('approve', '批准此请求'), button('reject', '拒绝此请求')] },
      ] };
    const uuid = stableUuid(`message:${input.id}`);
    if (this.apiInstance && !this.cardkitNative) {
      let response: Awaited<ReturnType<FeishuApi['message']['create']>>;
      try { response = await this.api.message.create({ params: { receive_id_type: 'chat_id' }, data: {
        receive_id: input.chatId, msg_type: 'interactive', content: JSON.stringify(legacyCard), uuid,
      } }); } catch (error) { throw new UncertainOperationError(`Feishu approval card delivery outcome is unknown: ${errorMessage(error)}`); }
      const data = checkWrite(response); const messageId = id.parse(data.message_id);
      return { kind: 'native_approval', requestId: input.request.id, cardId: messageId, messageId, sequence: 0, uuid };
    }
    const card = { schema: '2.0', config: { update_multi: true }, header: { title: { tag: 'plain_text', content: '工具操作请求' } },
      body: { elements: [
        { tag: 'div', text: { tag: 'plain_text', content: input.request.prompt.slice(0, 8_000) } },
        { tag: 'div', text: { tag: 'plain_text', content: `原生请求 ${input.request.method.slice(0, 512)}` } },
        {
          tag: 'column_set',
          element_id: 'card_actions',
          flex_mode: 'none',
          horizontal_spacing: 'small',
          columns: [
            { tag: 'column', width: 'auto', elements: [buttonV2('approve', '批准此请求')] },
            { tag: 'column', width: 'auto', elements: [buttonV2('reject', '拒绝此请求')] },
          ],
        },
        { tag: 'markdown', element_id: 'card_status', content: '等待处理' },
      ] } };
    let cardResponse: Awaited<ReturnType<NonNullable<FeishuDependencies['cardkit']>['card']['create']>>;
    try { cardResponse = await this.cardkit.card.create({ data: { type: 'card_json', data: JSON.stringify(card) } }); }
    catch (error) { throw new UncertainOperationError(`Feishu approval card creation outcome is unknown: ${errorMessage(error)}`); }
    const cardId = id.parse(checkWrite(cardResponse).card_id);
    let response: Awaited<ReturnType<FeishuApi['message']['create']>>;
    try {
      response = await this.api.message.create({ params: { receive_id_type: 'chat_id' }, data: {
        receive_id: input.chatId, msg_type: 'interactive', content: JSON.stringify({ type: 'card', data: { card_id: cardId } }), uuid,
      } });
    } catch (error) {
      throw new UncertainOperationError(`Feishu approval card delivery outcome is unknown: ${errorMessage(error)}`);
    }
    const data = checkWrite(response);
    const messageId = id.safeParse(data.message_id);
    if (!messageId.success) throw new UncertainOperationError('Feishu approval card delivery returned no valid message_id');
    return { kind: 'native_approval', requestId: input.request.id, cardId, messageId: messageId.data, sequence: 0, uuid };
  }
  async updateCard(input: { cardId: string; sequence: number; uuid: string; content: string; closed?: boolean }): Promise<void> {
    if (this.apiInstance && !this.cardkitInstance) return;
    await this.paceCardRequest();
    checkWrite(await this.cardkit.cardElement.patch({
      path: { card_id: input.cardId, element_id: 'card_status' },
      data: { partial_element: JSON.stringify({ content: input.content.slice(0, 8_000) }), sequence: input.sequence, uuid: input.uuid },
    }));
    if (input.closed) {
      await this.paceCardRequest();
      checkWrite(await this.cardkit.cardElement.delete({
        path: { card_id: input.cardId, element_id: 'card_actions' },
        data: { sequence: input.sequence + 1, uuid: stableUuid(`close:${input.uuid}`) },
      }));
    }
  }
  async sendDecisionCard(input: { chatId: string; decision: DecisionInterrupt; localUrl: string }): Promise<FeishuDecisionCardDelivery> {
    const { chatId, decision, localUrl } = input;
    const useCardKitForm = !(this.apiInstance && !this.cardkitNative);
    const makeValue = (
      action: SignedDecisionPayload['action'],
      optionId?: string,
      flags?: Pick<SignedDecisionPayload, 'requiresOption' | 'explicitEditsButton'>,
    ) => ({
      agent_loop_decision: decisionToken({
        decisionId: decision.id,
        expectedVersion: decision.version,
        action,
        ...(optionId !== undefined ? { optionId } : {}),
        ...(flags?.requiresOption !== undefined ? { requiresOption: flags.requiresOption } : {}),
        ...(flags?.explicitEditsButton !== undefined ? { explicitEditsButton: flags.explicitEditsButton } : {}),
        chatId,
        senderId: this.options.userOpenId,
      }, this.options),
    });

    let select: FeishuDecisionCardSelect | undefined;
    let notePlaceholder: string | undefined;
    let actionButtons: FeishuDecisionCardButton[];

    if (decision.kind === 'review') {
      if (decision.options.length > 0 && useCardKitForm) {
        const content = normalizeDecisionContent(decision);
        const recommendedOptionId = content.recommendedOptionId;
        const suppressRec = content.cognitiveForcing.active;
        select = {
          elementId: 'card_option_select',
          name: 'decision_option',
          placeholder: '请选择要采用的方案…',
          options: decision.options.map((option, idx) => {
            const rawClean = sanitizeSecretText(option.title.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim());
            const cleanTitle = suppressRec ? stripRecommendationSuffix(rawClean) : rawClean;
            const isRec = !suppressRec && option.id === recommendedOptionId;
            const recSuffix = isRec && !cleanTitle.includes('推荐') ? '（推荐）' : '';
            let label: string;
            if (/^选项\s*\d+/.test(cleanTitle)) {
              label = recSuffix ? cleanTitle.replace(/^(选项\s*\d+)/, `$1${recSuffix}`) : cleanTitle;
            } else if (cleanTitle.length > 0) {
              label = `选项 ${idx + 1}${recSuffix}：${cleanTitle}`;
            } else {
              label = `选项 ${idx + 1}${recSuffix}`;
            }
            return { label, value: option.id };
          }),
        };
        notePlaceholder = '可选：补充说明、微调意见或打回原因';
        actionButtons = [
          { name: 'btn_approve', label: '按所选批准', type: 'primary_filled', value: makeValue('approve', undefined, { requiresOption: true }) },
          { name: 'btn_reject', label: '打回', type: 'danger', value: makeValue('reject') },
        ];
      } else if (useCardKitForm) {
        notePlaceholder = '可选：微调意见或打回原因（点「带意见批准」时必填）';
        actionButtons = [
          { name: 'btn_approve', label: '按推荐批准', type: 'primary_filled', value: makeValue('approve', undefined, { explicitEditsButton: true }) },
          { name: 'btn_approve_with_edits', label: '带意见批准', type: 'primary', value: makeValue('approve_with_edits', undefined, { explicitEditsButton: true }) },
          { name: 'btn_reject', label: '打回', type: 'danger', value: makeValue('reject') },
        ];
      } else {
        actionButtons = [
          { name: 'btn_approve', label: '按推荐批准', type: 'primary', value: makeValue('approve') },
          { name: 'btn_reject', label: '打回', type: 'danger', value: makeValue('reject') },
        ];
      }
    } else if (decision.options.length > 0) {
      actionButtons = decision.options.slice(0, 3).map((option, idx) => {
        const cleanTitle = sanitizeSecretText(option.title.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim());
        const label = cleanTitle.length > 0 && Array.from(cleanTitle).length <= 20
          ? cleanTitle
          : `选项 ${idx + 1}`;
        return {
          name: `btn_opt_${idx}`,
          label,
          type: idx === 0 ? 'primary' : 'default',
          value: makeValue('answer', option.id),
        };
      });
    } else {
      actionButtons = [{ name: 'btn_answer', label: '提交答复', type: 'primary', value: makeValue('answer') }];
    }

    const uuid = stableUuid(`decision-card:${decision.id}:v${decision.version}`);
    if (!useCardKitForm) {
      const legacyCard = buildLegacyFeishuDecisionCard({
        decision,
        localUrl,
        mode: 'open',
        buttons: actionButtons,
      });
      let response: Awaited<ReturnType<FeishuApi['message']['create']>>;
      try {
        response = await this.api.message.create({
          params: { receive_id_type: 'chat_id' },
          data: { receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(legacyCard), uuid },
        });
      } catch (error) {
        const http = extractHttpResponseError(error);
        if (http?.status === 429) throw new FeishuRateLimitError(http.code ?? 429, http.msg ?? errorMessage(error), parseRateLimitResetMs(http.headers));
        throw new UncertainOperationError(`Feishu decision card delivery outcome is unknown: ${errorMessage(error)}`);
      }
      const messageId = id.parse(checkWrite(response).message_id);
      return { cardId: messageId, messageId, sequence: 0, uuid };
    }
    const card = buildFeishuDecisionCard({
      decision,
      localUrl,
      mode: 'open',
      buttons: actionButtons,
      ...(select ? { select } : {}),
      ...(notePlaceholder !== undefined ? { notePlaceholder } : {}),
    });
    await this.paceCardRequest();
    let cardResponse: Awaited<ReturnType<NonNullable<FeishuDependencies['cardkit']>['card']['create']>>;
    try {
      cardResponse = await this.cardkit.card.create({ data: { type: 'card_json', data: JSON.stringify(card) } });
    } catch (error) {
      const http = extractHttpResponseError(error);
      if (http?.status === 429) throw new FeishuRateLimitError(http.code ?? 429, http.msg ?? errorMessage(error), parseRateLimitResetMs(http.headers));
      throw new UncertainOperationError(`Feishu decision card creation outcome is unknown: ${errorMessage(error)}`);
    }
    const cardId = id.parse(checkWrite(cardResponse).card_id);
    let msgResponse: Awaited<ReturnType<FeishuApi['message']['create']>>;
    try {
      msgResponse = await this.api.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: chatId, msg_type: 'interactive', content: JSON.stringify({ type: 'card', data: { card_id: cardId } }), uuid },
      });
    } catch (error) {
      const http = extractHttpResponseError(error);
      if (http?.status === 429) throw new FeishuRateLimitError(http.code ?? 429, http.msg ?? errorMessage(error), parseRateLimitResetMs(http.headers));
      throw new UncertainOperationError(`Feishu decision card delivery outcome is unknown: ${errorMessage(error)}`);
    }
    const messageId = id.safeParse(checkWrite(msgResponse).message_id);
    if (!messageId.success) throw new UncertainOperationError('Feishu decision card delivery returned no valid message_id');
    return { cardId, messageId: messageId.data, sequence: 0, uuid };
  }
  async closeDecisionCard(input: { cardId: string; sequence: number; uuid: string; decision: DecisionInterrupt; summaryText: string; localUrl?: string }): Promise<void> {
    if (this.apiInstance && !this.cardkitInstance) return;
    if (!this.cardkit.card.update) {
      throw new Error('Feishu CardKit card.update is unavailable');
    }
    const card = buildFeishuDecisionCard({
      decision: input.decision,
      ...(input.localUrl !== undefined ? { localUrl: input.localUrl } : {}),
      mode: 'closed',
      summaryText: input.summaryText,
    });
    await this.paceCardRequest();
    let response: Awaited<ReturnType<NonNullable<NonNullable<FeishuDependencies['cardkit']>['card']['update']>>>;
    try {
      response = await this.cardkit.card.update({
        path: { card_id: input.cardId },
        data: {
          card: { type: 'card_json', data: JSON.stringify(card) },
          sequence: input.sequence,
          uuid: input.uuid,
        },
      });
    } catch (error) {
      if (error instanceof FeishuRateLimitError || error instanceof FeishuApiError || error instanceof UncertainOperationError) {
        throw error;
      }
      const http = extractHttpResponseError(error);
      if (http?.status === 429) {
        throw new FeishuRateLimitError(http.code ?? 429, http.msg ?? errorMessage(error), parseRateLimitResetMs(http.headers));
      }
      if (http?.code !== null && http?.code !== undefined) {
        throw new FeishuApiError(http.code, http.msg ?? errorMessage(error));
      }
      throw new UncertainOperationError(`Feishu decision card close outcome is unknown: ${errorMessage(error)}`);
    }
    checkWrite(response);
  }
  async createStatusCard(input: { chatId: string; id: string; cardJson: string }): Promise<FeishuStatusCardDelivery> {
    if (!this.supportsStatusCards) {
      throw new Error('Feishu CardKit is unavailable');
    }
    await this.paceCardRequest();
    let cardResponse: Awaited<ReturnType<NonNullable<FeishuDependencies['cardkit']>['card']['create']>>;
    try {
      cardResponse = await this.cardkit.card.create({ data: { type: 'card_json', data: input.cardJson } });
    } catch (error) {
      rethrowTranslatedStatusCardError(error);
    }
    if (!cardResponse || typeof cardResponse.code !== 'number') {
      throw new UncertainOperationError('Feishu status card creation returned an incomplete response');
    }
    if (cardResponse.code !== 0) {
      throw translateStatusCardCodeError(cardResponse.code, cardResponse.msg ?? 'unknown error');
    }
    const cardId = id.parse(checkWrite(cardResponse).card_id);
    const uuid = stableUuid(`status-card:${input.id}`);
    let msgResponse: Awaited<ReturnType<FeishuApi['message']['create']>>;
    try {
      msgResponse = await this.api.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: input.chatId,
          msg_type: 'interactive',
          content: JSON.stringify({ type: 'card', data: { card_id: cardId } }),
          uuid,
        },
      });
    } catch (error) {
      rethrowTranslatedStatusCardError(error);
    }
    if (!msgResponse || typeof msgResponse.code !== 'number') {
      throw new UncertainOperationError('Feishu status card message returned an incomplete response');
    }
    if (msgResponse.code !== 0) {
      throw translateStatusCardCodeError(msgResponse.code, msgResponse.msg ?? 'unknown error');
    }
    const messageId = id.safeParse(checkWrite(msgResponse).message_id);
    if (!messageId.success) throw new UncertainOperationError('Feishu status card message returned no valid message_id');
    return { cardId, messageId: messageId.data, uuid };
  }
  async updateStatusCard(input: { cardId: string; sequence: number; uuid: string; cardJson: string }): Promise<void> {
    if (!this.supportsStatusCards) {
      throw new Error('Feishu CardKit is unavailable');
    }
    if (!this.cardkit.card.update) {
      throw new Error('Feishu CardKit card.update is unavailable');
    }
    await this.paceCardRequest();
    let response: Awaited<ReturnType<NonNullable<NonNullable<FeishuDependencies['cardkit']>['card']['update']>>>;
    try {
      response = await this.cardkit.card.update({
        path: { card_id: input.cardId },
        data: {
          card: { type: 'card_json', data: input.cardJson },
          sequence: input.sequence,
          uuid: input.uuid,
        },
      });
    } catch (error) {
      rethrowTranslatedStatusCardError(error);
    }
    if (!response || typeof response.code !== 'number') {
      throw new UncertainOperationError('Feishu status card update returned an incomplete response');
    }
    if (response.code !== 0) {
      throw translateStatusCardCodeError(response.code, response.msg ?? 'unknown error');
    }
  }
  async putChatTopNotice(input: { chatId: string; messageId: string }): Promise<void> {
    if (!this.api.chatTopNotice?.putTopNotice) {
      throw new Error('Feishu chatTopNotice.putTopNotice is unavailable');
    }
    let response: Awaited<ReturnType<NonNullable<FeishuApi['chatTopNotice']>['putTopNotice']>>;
    try {
      response = await this.api.chatTopNotice.putTopNotice({
        path: { chat_id: input.chatId },
        data: { chat_top_notice: [{ action_type: '1', message_id: input.messageId }] },
      });
    } catch (error) {
      const http = extractHttpResponseError(error);
      if (http) {
        const msg = http.msg ?? errorMessage(error);
        if (http.status === 429) {
          throw new FeishuRateLimitError(http.code ?? 429, msg, parseRateLimitResetMs(http.headers));
        }
        if (http.code !== null && TOP_NOTICE_PERMISSION_CODES.has(http.code)) {
          throw new TopNoticePermissionError(http.code, msg);
        }
        if (http.code !== null) {
          throw translateStatusCardCodeError(http.code, msg, parseRateLimitResetMs(http.headers));
        }
      }
      throw new UncertainOperationError(`Feishu top notice update outcome is unknown: ${errorMessage(error)}`);
    }
    if (!response || typeof response.code !== 'number') {
      throw new UncertainOperationError('Feishu top notice update returned an incomplete response');
    }
    if (response.code === 0) return;
    const msg = response.msg ?? 'unknown error';
    if (TOP_NOTICE_PERMISSION_CODES.has(response.code) || /permission\s*denied|no\s*permission|无权限/i.test(msg)) {
      throw new TopNoticePermissionError(response.code, msg);
    }
    throw translateStatusCardCodeError(response.code, msg);
  }
  async download(input: { messageId: string; attachment: Attachment; destination: string; maxBytes: number }): Promise<void> {
    const resource = await this.api.messageResource.get({ path: { message_id: input.messageId, file_key: input.attachment.key }, params: { type: input.attachment.kind } });
    const stream = resource.getReadableStream();
    const temporary = `${input.destination}.${randomUUID()}.part`;
    let size = 0;
    const limit = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      callback(size > input.maxBytes ? new Error(`Attachment exceeds ${input.maxBytes} bytes`) : null, chunk);
    } });
    try {
      await pipeline(stream, limit, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal: AbortSignal.timeout(this.options.requestTimeoutMs ?? 30_000) });
      await rename(temporary, input.destination);
    } catch (error) {
      stream.destroy();
      await rm(temporary, { force: true });
      throw error;
    }
  }
  async history(input: { chatId: string; since: number }): Promise<IncomingMessage[]> {
    const messages = new Map<string, IncomingMessage>();
    const seen = new Set<string>();
    let token: string | undefined;
    do {
      const page = check(await this.api.message.list({ params: { container_id_type: 'chat', container_id: input.chatId,
        start_time: String(Math.max(0, Math.floor(input.since / 1000) - 1)), sort_type: 'ByCreateTimeAsc', page_size: 50, page_token: token } }));
      if (!page.items) throw new Error('Feishu message history is missing items');
      const allowNonOwner = this.options.isCollaborativeChat?.(input.chatId) === true;
      for (const item of page.items) {
        const message = parseFeishuHistory(item, this.options.userOpenId, { allowNonOwner });
        if (message) {
          if (message.chatId !== input.chatId) throw new Error('Feishu history returned a message from a different group');
          messages.set(message.id, message);
        }
      }
      token = nextPage(page, seen);
    } while (token);
    return [...messages.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }
  async start(
    onMessage: (message: IncomingMessage) => Promise<void>,
    onError: (error: unknown) => void,
    onAction?: (action: ApprovalAction) => Promise<void>,
    onReconnect?: (event: FeishuReconnectEvent) => void,
    onDecisionAction?: (action: FeishuDecisionCallbackAction) => Promise<FeishuDecisionCallbackResponse>,
  ): Promise<void> {
    const eventDispatcher = new EventDispatcher({ loggerLevel: LoggerLevel.error }).register({
      'card.action.trigger': async (raw: unknown) => {
        const receivedAt = Date.now();
        const preview = z.object({
          action: z.object({ value: z.record(z.string(), z.unknown()).optional() }).optional(),
        }).safeParse(raw);
        const isDecisionCallback = preview.success
          && preview.data.action?.value !== undefined
          && Object.prototype.hasOwnProperty.call(preview.data.action.value, 'agent_loop_decision');

        if (isDecisionCallback) {
          let decisionAction: FeishuDecisionCallbackAction | null = null;
          try {
            decisionAction = parseDecisionAction(raw, this.options);
            if (!decisionAction) return { toast: { type: 'warning', content: '此操作仅限项目所有者' } };
            if (!onDecisionAction) throw new Error('Feishu decision actions have no registered handler');
            const result = await onDecisionAction(decisionAction);
            return { toast: { type: result.toastType, content: result.toastContent } };
          } catch (error) {
            if (error instanceof FeishuDecisionValidationError) {
              return { toast: { type: 'warning', content: error.message } };
            }
            const event = z.object({ event_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional() }).safeParse(raw);
            try {
              onError(new Error(`Feishu decision callback failed: ${JSON.stringify({
                receivedAt,
                durationMs: Date.now() - receivedAt,
                eventId: event.success ? event.data.event_id : undefined,
                decisionId: decisionAction?.decisionId,
                expectedVersion: decisionAction?.expectedVersion,
                action: decisionAction?.action,
              })}`));
            } catch {}
            return { toast: { type: 'error', content: '此次操作未被接收，请查看最新待办状态。' } };
          }
        }

        let action: ApprovalAction | null = null;
        try {
          action = parseApproval(raw, this.options, this.cardkitNative);
          if (!action) return { toast: { type: 'warning', content: '此操作仅限任务所有者' } };
          if (!onAction) throw new Error('Feishu approval actions have no registered handler');
          await onAction(action);
          const receipt = `${action.decision === 'approve' ? '批准' : '拒绝'}决定已接收，等待执行器确认`;
          await this.tryUpdateCallbackCard(raw, action, receipt, false, 1);
          if (this.cardkitNative) {
            return { toast: { type: 'info', content: receipt } };
          }
          return {
            toast: { type: 'info', content: receipt },
            card: { type: 'raw', data: {
              config: { wide_screen_mode: true }, header: { title: { tag: 'plain_text', content: '卡片决定已接收' } },
              elements: [
                { tag: 'div', text: { tag: 'plain_text', content: receipt } },
                { tag: 'div', text: { tag: 'plain_text', content: '请查看执行进度，了解后续处理结果。' } },
              ],
            } },
          };
        } catch {
          const event = z.object({ event_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional() }).safeParse(raw);
          try {
            onError(new Error(`Feishu approval callback failed: ${JSON.stringify({
              receivedAt, durationMs: Date.now() - receivedAt, eventId: event.success ? event.data.event_id : undefined,
              taskId: action && 'taskId' in action ? action.taskId : undefined,
              threadId: action && 'threadId' in action ? action.threadId : undefined,
              turnId: action && 'turnId' in action ? action.turnId : undefined,
              requestId: action?.requestId, decision: action && 'decision' in action ? action.decision : undefined,
            })}`));
          } catch {}
          return { toast: { type: 'error', content: '此次点击未被接收，请查看最新审批状态。' } };
        }
      },
      'im.message.receive_v1': async raw => {
        try {
          const preview = z.object({ message: z.object({ chat_id: id }).optional() }).safeParse(raw);
          const chatId = preview.success ? preview.data.message?.chat_id : undefined;
          const allowNonOwner = Boolean(chatId && this.options.isCollaborativeChat?.(chatId) === true);
          const message = parseFeishuEvent(raw, this.options.userOpenId, { allowNonOwner });
          if (message) await onMessage(message);
        } catch (error) { onError(error); throw error; }
      },
    });
    if (this.socket) { await this.socket.start({ eventDispatcher }); return; }
    await new Promise<void>((resolve, reject) => {
      let reconnectAttempt = 0;
      let reconnectStartedAt: number | undefined;
      const timer = setTimeout(() => {
        this.socket?.close({ force: true });
        reject(new Error('Feishu long connection did not become ready before its timeout'));
      }, this.options.requestTimeoutMs ?? 30_000);
      this.socket = new WSClient({ appId: this.options.appId, appSecret: this.options.appSecret,
        domain: Domain.Feishu, httpInstance: this.http, loggerLevel: LoggerLevel.error,
        handshakeTimeoutMs: this.options.requestTimeoutMs ?? 30_000,
        onReady: () => { clearTimeout(timer); resolve(); },
        onError: error => { clearTimeout(timer); onError(error); reject(error); },
        onReconnecting: () => {
          reconnectAttempt++;
          reconnectStartedAt ??= Date.now();
          const event: FeishuReconnectEvent = { state: 'reconnecting', attempt: reconnectAttempt };
          onReconnect?.(event);
          onError(new Error(`Feishu long connection reconnecting: ${JSON.stringify(event)}`));
        },
        onReconnected: () => {
          const event: FeishuReconnectEvent = { state: 'reconnected', attempt: reconnectAttempt, ...(reconnectStartedAt === undefined ? {} : { durationMs: Math.max(0, Date.now() - reconnectStartedAt) }) };
          onReconnect?.(event);
          reconnectAttempt = 0;
          reconnectStartedAt = undefined;
        },
      });
      void this.socket.start({ eventDispatcher }).catch(error => { clearTimeout(timer); reject(error); });
    });
  }
  private async tryUpdateCallbackCard(raw: unknown, action: ApprovalAction, content: string, closed: boolean, sequence: number): Promise<void> {
    if (!this.cardkitNative) return;
    try {
      const event = actionEventSchema.parse(raw);
      const messageId = event.context?.open_message_id;
      if (!messageId) return;
      await this.paceCardRequest();
      const converted = check(await this.cardkit.card.idConvert({ data: { message_id: messageId } }));
      const cardId = id.parse(converted.card_id);
      await this.updateCard({ cardId, sequence, uuid: stableUuid(`callback:${messageId}:${action.requestId}:${sequence}`), content, closed });
    } catch {}
  }
  async close(): Promise<void> { this.socket?.close({ force: true }); }
}
