import { normalizeCavalryAssistantReferences } from './cavalry-assistant-references.js';
import { projectLegacyAssistantText } from './cavalry-assistant-runtime-content.js';
import { sanitizeCavalryAssistantPublicMessage } from './cavalry-assistant-action-results.js';
import {
  COMPANION_IMAGE_ATTACHMENT_MAX_COUNT,
  COMPANION_IMAGE_ATTACHMENT_MAX_PROCESSED_BYTES
} from './companion-image-attachments.js';

const STORAGE_PREFIX = 'cavalry.assistant.conversations.v1.';
const STORAGE_VERSION = 2;
// A literal colon cannot occur inside an encoded workbook ID. The old dot separator
// could overwrite another workbook whose ID ended in ".activity.v1".
const ACTIVITY_STORAGE_SUFFIX = ':activity.v1';
const LEGACY_ACTIVITY_STORAGE_SUFFIX = '.activity.v1';
const TITLE_LIMIT = 48;
const MAX_STORED_CONVERSATIONS = 24;
const MAX_STORED_MESSAGES_PER_CONVERSATION = 160;
const QUOTA_LIMITS = [
  [MAX_STORED_CONVERSATIONS, 80],
  [8, 80],
  [8, 20],
  [8, 2],
  [1, 2]
];
const FILE_KINDS = new Set(['file', 'audio', 'video', 'text', 'document']);
const INTERRUPTED_TURN_MESSAGE =
  'This request was interrupted before Cavalry completed it. No completion was confirmed.';

export const CAVALRY_ASSISTANT_CONVERSATIONS_EVENT = 'cavalry-assistant-conversations-changed';

function notifyConversationsChanged(scopeKey, hasUserMessage) {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      const detail = { scopeKey: asText(scopeKey), hasUserMessage: hasUserMessage === true };
      if (typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent(CAVALRY_ASSISTANT_CONVERSATIONS_EVENT, { detail }));
      } else {
        const event = new Event(CAVALRY_ASSISTANT_CONVERSATIONS_EVENT);
        event.detail = detail;
        window.dispatchEvent(event);
      }
    }
  } catch (_error) {
    // Listeners are an enhancement; a blocked event must never break saving.
  }
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function asText(value) {
  if (typeof value === 'string') return value.trim();
  return Number.isFinite(value) ? String(value) : '';
}

function optionalNumber(value) {
  const text = asText(value);
  return text && Number.isFinite(Number(text)) ? Number(text) : null;
}

function plain(value, fallback) {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch (_error) {
    return fallback;
  }
}

function encodeScope(value) {
  return encodeURIComponent((asText(value) || 'workbook').toWellFormed());
}

function defaultStorage() {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch (_error) {
    return null;
  }
}

function normalizeAttachment(attachment, index, options = {}) {
  const source = asObject(attachment);
  const kind = asText(source.kind).toLowerCase();
  const mimeType = asText(source.mimeType || source.mime_type);
  const name = asText(source.name || source.filename);
  if (!name && !mimeType && !asText(source.id) && !source.dataUrl) return null;
  const id = asText(source.id) || `assistant_attachment_${index + 1}`;
  if (kind ? kind !== 'image' : mimeType && !/^image\//i.test(mimeType)) {
    // A transcript can describe arbitrary files without holding their bytes or extracted contents.
    const sizeBytes = optionalNumber(source.sizeBytes ?? source.size ?? source.byteSize);
    return {
      id,
      name: name || `File ${index + 1}`,
      kind: FILE_KINDS.has(kind) ? kind : 'file',
      mimeType,
      ...(Number.isSafeInteger(sizeBytes) && sizeBytes >= 0 ? { sizeBytes } : {})
    };
  }
  const dataUrl = typeof source.dataUrl === 'string' ? source.dataUrl : '';
  const keepPreview = options.includeImageData !== false && dataUrl.startsWith('data:image/');
  const normalized = {
    id,
    name: name || `Image ${index + 1}`,
    kind: 'image',
    mimeType,
    dataUrl: keepPreview ? dataUrl : ''
  };
  if (keepPreview && typeof source.visionSession === 'symbol') {
    normalized.visionSession = source.visionSession;
  }
  ['size', 'width', 'height'].forEach((field) => {
    const number = optionalNumber(source[field]);
    if (number !== null && number >= 0) normalized[field] = number;
  });
  if (source.storageUnavailable === true || !keepPreview) {
    normalized.storageUnavailable = true;
  }
  return normalized;
}

function normalizeReceipt(value) {
  const source = asObject(value);
  if (asText(source.kind) !== 'action_receipt' && !asText(source.lifecycle)) return null;
  const normalizeAccounts = (accounts) =>
    asArray(accounts).map((account) => ({
      id: asText(asObject(account).id),
      name: asText(asObject(account).name),
      role: asText(asObject(account).role)
    }));
  const persistenceSource = asObject(source.persistence);
  const persistence = {
    status: asText(persistenceSource.status),
    durable: persistenceSource.durable === true,
    ...(asText(persistenceSource.savedAt || persistenceSource.saved_at)
      ? { savedAt: asText(persistenceSource.savedAt || persistenceSource.saved_at) }
      : {}),
    ...(asText(persistenceSource.revision) ? { revision: asText(persistenceSource.revision) } : {})
  };
  const receipt = {
    kind: 'action_receipt',
    actionId: asText(source.actionId),
    toolName: asText(source.toolName),
    title: asText(source.title),
    actionVerb: asText(source.actionVerb),
    access: asText(source.access) === 'read' ? 'read' : 'write',
    lifecycle: asText(source.lifecycle),
    commitStatus: asText(source.commitStatus),
    verificationStatus: asText(source.verificationStatus),
    changed: source.changed === true,
    entity: {
      id: asText(asObject(source.entity).id),
      type: asText(asObject(source.entity).type),
      label: asText(asObject(source.entity).label)
    },
    amount: optionalNumber(source.amount),
    currency: asText(source.currency).toUpperCase(),
    date: asText(source.date),
    accounts: normalizeAccounts(source.accounts),
    items: asArray(source.items)
      .map((item) => {
        const itemSource = asObject(item);
        return {
          id: asText(itemSource.id),
          label: asText(itemSource.label),
          amount: optionalNumber(itemSource.amount),
          currency: asText(itemSource.currency).toUpperCase(),
          date: asText(itemSource.date),
          accounts: normalizeAccounts(itemSource.accounts)
        };
      })
      .filter((item) => item.id || item.label),
    persistence
  };
  const normalizeIssues = (issues, fallback) =>
    asArray(issues).map((issue) => ({
      code: asText(asObject(issue).code),
      message: sanitizeCavalryAssistantPublicMessage(asText(asObject(issue).message), fallback),
      ...(asText(asObject(issue).field) ? { field: asText(asObject(issue).field) } : {})
    }));
  receipt.warnings = normalizeIssues(source.warnings, 'Cavalry omitted an unsafe warning message.');
  receipt.errors = normalizeIssues(source.errors, 'Cavalry could not complete that action.');
  return receipt;
}

function normalizeClarification(value) {
  const source = asObject(value);
  const id = asText(source.id);
  if (!id) return null;
  return {
    id,
    question: asText(source.question).slice(0, 500),
    options: asArray(source.options)
      .map((option) => ({
        id: asText(asObject(option).id),
        label: asText(asObject(option).label).slice(0, 80),
        description: asText(asObject(option).description).slice(0, 160)
      }))
      .filter((option) => option.label)
      .slice(0, 5),
    allowFreeText: source.allowFreeText !== false
  };
}

function uniqueRecords(records) {
  if (records.length < 2) return records;
  const reserved = new Set(records.map((record) => record.id));
  const nextSuffix = new Map();
  return records.map((record) => {
    const id = record.id;
    if (!nextSuffix.has(id)) {
      nextSuffix.set(id, 2);
      return record;
    }
    let suffix = nextSuffix.get(id);
    while (reserved.has(`${id}_${suffix}`)) suffix += 1;
    nextSuffix.set(id, suffix + 1);
    const uniqueId = `${id}_${suffix}`;
    reserved.add(uniqueId);
    return { ...record, id: uniqueId };
  });
}

function normalizeMessage(message, index, options = {}) {
  const source = asObject(message);
  const role = source.role === 'user' ? 'user' : source.role === 'assistant' ? 'assistant' : '';
  if (!role) return null;
  const technicalType = asText(source.type || source.kind || source.phase).toLocaleLowerCase();
  if (
    role === 'assistant' &&
    [
      'activity',
      'delta',
      'progress',
      'status',
      'stream',
      'technical',
      'tool',
      'tool_result'
    ].includes(technicalType)
  ) {
    return null;
  }
  const rawText = source.text || source.content;
  const text = role === 'assistant' ? projectLegacyAssistantText(rawText) : asText(rawText);
  const attachments = asArray(source.attachments)
    .map((attachment, attachmentIndex) => normalizeAttachment(attachment, attachmentIndex, options))
    .filter(Boolean);
  if (!text && !attachments.length) return null;
  const normalized = {
    id: asText(source.id) || `assistant_message_${index + 1}`,
    role,
    recordType: role === 'user' ? 'user' : 'final',
    text,
    createdAt: asText(source.createdAt || source.created_at),
    attachments: uniqueRecords(attachments),
    references: [],
    receipts:
      role === 'assistant' ? asArray(source.receipts).map(normalizeReceipt).filter(Boolean) : []
  };
  if (role === 'assistant') {
    try {
      normalized.references = normalizeCavalryAssistantReferences(source.references);
    } catch (_error) {
      // Corrupt optional references must not hide a readable transcript.
    }
  }
  const clarification = role === 'assistant' ? normalizeClarification(source.clarification) : null;
  if (clarification) normalized.clarification = clarification;
  if (options.includeRuntimeFields !== false) {
    normalized.activities = plain(asArray(source.activities), []);
  }
  return normalized;
}

export function getCavalryAssistantConversationTitle(messages = []) {
  const firstQuestion = asArray(messages).find(
    (message) => message?.role === 'user' && asText(message?.text || message?.content)
  );
  const subject =
    firstQuestion?.text ||
    firstQuestion?.content ||
    asArray(messages).find((message) => message?.role === 'user' && message.attachments?.[0]?.name)
      ?.attachments[0].name;
  const text = asText(subject).replace(/\s+/g, ' ');
  if (!text) return 'New chat';
  return text.length > TITLE_LIMIT ? `${text.slice(0, TITLE_LIMIT - 1).trimEnd()}…` : text;
}

function normalizeConversation(conversation, index) {
  const source = asObject(conversation);
  const messages = uniqueRecords(
    asArray(source.messages).map(normalizePersistedMessage).filter(Boolean)
  );
  if (!messages.length) return null;
  const createdAt = asText(source.createdAt || source.created_at || messages[0]?.createdAt);
  const updatedAt = asText(
    source.updatedAt || source.updated_at || messages.at(-1)?.createdAt || createdAt
  );
  return {
    id: asText(source.id) || `assistant_conversation_${index + 1}`,
    title: asText(source.title) || getCavalryAssistantConversationTitle(messages),
    createdAt,
    updatedAt,
    messages
  };
}

export function getCavalryAssistantConversationScope(workbook = {}) {
  const source = asObject(workbook);
  const workbookId = asText(source.id);
  if (workbookId) return `workbook-${encodeScope(workbookId)}`;
  return `workbook-${encodeScope(
    [source.name, source.year, source.createdAt || source.created_at].map(asText).join('|')
  )}`;
}

export function getCavalryAssistantConversationStorageKey(workbook = {}) {
  return `${STORAGE_PREFIX}${getCavalryAssistantConversationScope(workbook)}`;
}

export function getCavalryAssistantConversationActivityStorageKey(workbook = {}) {
  return `${getCavalryAssistantConversationStorageKey(workbook)}${ACTIVITY_STORAGE_SUFFIX}`;
}

export function createCavalryAssistantConversationState(workbook = {}) {
  return {
    scopeKey: getCavalryAssistantConversationStorageKey(workbook),
    activeConversationId: '',
    conversations: []
  };
}

function normalizeState(source) {
  const raw = asObject(source);
  return {
    activeConversationId:
      raw.activeConversationId === '' ? '' : asText(raw.activeConversationId) || null,
    conversations: uniqueRecords(
      asArray(raw.conversations).map(normalizeConversation).filter(Boolean)
    )
  };
}

function reconcileInterruptedTurn(conversation) {
  const { messages } = conversation;
  const trailingUser = messages.at(-1);
  if (trailingUser?.role !== 'user') return conversation;
  const usedIds = new Set(messages.map((message) => message.id));
  const baseId = `${trailingUser.id}_interrupted`;
  let interruptedId = baseId;
  let suffix = 2;
  while (usedIds.has(interruptedId)) interruptedId = `${baseId}_${suffix++}`;
  return {
    ...conversation,
    messages: messages.concat({
      id: interruptedId,
      role: 'assistant',
      recordType: 'final',
      text: INTERRUPTED_TURN_MESSAGE,
      createdAt: trailingUser.createdAt,
      attachments: [],
      references: [],
      receipts: []
    })
  };
}

function mergeConversationStates(localState, legacyState) {
  if (!legacyState?.conversations?.length) return localState;
  if (!localState.conversations.length) return legacyState;
  const legacyById = new Map(
    legacyState.conversations.map((conversation) => [conversation.id, conversation])
  );
  const conversations = localState.conversations.map((localConversation) => {
    const legacyConversation = legacyById.get(localConversation.id);
    if (!legacyConversation) return localConversation;
    legacyById.delete(localConversation.id);
    const messageIds = new Set(localConversation.messages.map((message) => message.id));
    const messages = localConversation.messages.concat(
      legacyConversation.messages.filter((message) => !messageIds.has(message.id))
    );
    return {
      ...legacyConversation,
      ...localConversation,
      title:
        localConversation.title === 'New chat' ? legacyConversation.title : localConversation.title,
      createdAt: localConversation.createdAt || legacyConversation.createdAt,
      updatedAt: [localConversation.updatedAt, legacyConversation.updatedAt].sort().at(-1) || '',
      messages
    };
  });
  return {
    ...localState,
    conversations: conversations.concat([...legacyById.values()])
  };
}

export function loadCavalryAssistantConversationState(workbook = {}, options = {}) {
  const storage = options.storage || defaultStorage();
  const scopeKey = getCavalryAssistantConversationStorageKey(workbook);
  const legacy = normalizeState({
    conversations: workbook?.advisorThreads,
    activeConversationId: asText(workbook?.settings?.activeAdvisorThreadId) || null
  });
  let state = legacy;
  if (storage && typeof storage.getItem === 'function') {
    try {
      const serialized = storage.getItem(scopeKey);
      if (serialized)
        state = mergeConversationStates(normalizeState(JSON.parse(serialized)), legacy);
    } catch (_error) {
      // A damaged or inaccessible local entry must not prevent the assistant from opening.
    }
  }
  // Resolve the selection and any missing replies only after considering both history sources.
  // An explicit empty ID means New chat. A stale ID should reopen the newest usable chat.
  let { activeConversationId } = state;
  const { conversations } = state;
  if (
    activeConversationId !== '' &&
    !conversations.some((item) => item.id === activeConversationId)
  ) {
    const newest = conversations.reduce(
      (latest, item) => (!latest || item.updatedAt > latest.updatedAt ? item : latest),
      null
    );
    activeConversationId = newest?.id || '';
  }
  return {
    scopeKey,
    activeConversationId,
    conversations: conversations.map(reconcileInterruptedTurn)
  };
}

function stateHasUserMessage(state) {
  return asArray(state?.conversations).some((conversation) =>
    asArray(conversation?.messages).some((message) => message?.role === 'user')
  );
}

function normalizePersistedMessage(message, index) {
  const source = asObject(message);
  if (
    source.transient === true ||
    source.final === false ||
    (asText(source.recordType) && !['user', 'final'].includes(asText(source.recordType)))
  ) {
    return null;
  }
  try {
    return normalizeMessage(source, index, {
      includeImageData: false,
      includeRuntimeFields: false
    });
  } catch (_error) {
    // Isolate malformed legacy content to this message when reading or writing a workbook.
    return null;
  }
}

function recentConversations(source, activeId, limit) {
  if (source.length <= limit) return source;
  const newest = source
    .slice()
    .sort((left, right) => asText(right.updatedAt).localeCompare(asText(left.updatedAt)));
  const retained = newest.slice(0, limit);
  const active = source.find((conversation) => asText(conversation.id) === activeId);
  if (active && !retained.includes(active)) retained[limit - 1] = active;
  return source.filter((conversation) => retained.includes(conversation));
}

function prepareHistory(state) {
  const activeConversationId = asText(state.activeConversationId);
  const source = asArray(state.conversations).filter(
    (conversation) => asArray(conversation?.messages).length
  );
  let degraded = source.length > MAX_STORED_CONVERSATIONS;
  const conversations = recentConversations(source, activeConversationId, MAX_STORED_CONVERSATIONS)
    .map((conversation, index) => {
      // Work backwards so old receipts and attachments outside the retention window are never cloned.
      const messages = [];
      for (let i = conversation.messages.length - 1; i >= 0; i -= 1) {
        if (messages.length === MAX_STORED_MESSAGES_PER_CONVERSATION) {
          degraded = true;
          break;
        }
        const message = conversation.messages[i];
        const stored = normalizePersistedMessage(message, i);
        if (!stored) continue;
        if (asArray(message.attachments).some((attachment) => attachment?.dataUrl)) degraded = true;
        messages.push(stored);
      }
      return {
        id: asText(conversation.id) || `assistant_conversation_${index + 1}`,
        title:
          asText(conversation.title) || getCavalryAssistantConversationTitle(conversation.messages),
        createdAt: asText(conversation.createdAt || conversation.created_at),
        updatedAt: asText(conversation.updatedAt || conversation.updated_at),
        messages: messages.reverse()
      };
    })
    .filter((conversation) => conversation.messages.length);
  return {
    payload: { version: STORAGE_VERSION, activeConversationId, conversations },
    degraded
  };
}

export function saveCavalryAssistantConversationState(state, options = {}) {
  const storage = options.storage || defaultStorage();
  if (!storage || typeof storage.setItem !== 'function' || !asText(state?.scopeKey)) {
    return { ok: false, reason: 'unavailable' };
  }
  const { payload, degraded } = prepareHistory(state);
  // Opening an empty drawer (including after a failed read) should never erase saved chats.
  if (!payload.conversations.length) return { ok: true, degraded };

  // Reuse the sanitized summaries for quota retries. Preserve the active chat and its last
  // turn throughout. If even that cannot fit, setItem leaves the previous value intact.
  let retried = false;
  while (true) {
    try {
      storage.setItem(state.scopeKey, JSON.stringify(payload));
      break;
    } catch (error) {
      const limits = QUOTA_LIMITS.find(
        ([maxChats, maxMessages]) =>
          payload.conversations.length > maxChats ||
          payload.conversations.some((chat) => chat.messages.length > maxMessages)
      );
      if ((!limits && retried) || !/quota/i.test(`${error?.name} ${error?.message}`)) {
        return { ok: false, reason: 'write_failed', error: asText(error?.message) };
      }
      retried = true;
      if (!limits) continue;
      const [maxChats, maxMessages] = limits;
      payload.conversations = recentConversations(
        payload.conversations,
        payload.activeConversationId,
        maxChats
      ).map((conversation) => ({
        ...conversation,
        messages: conversation.messages.slice(-maxMessages)
      }));
    }
  }
  const hasUserMessage = stateHasUserMessage(payload);
  try {
    storage.setItem(`${state.scopeKey}${ACTIVITY_STORAGE_SUFFIX}`, hasUserMessage ? '1' : '0');
  } catch (_error) {
    // Conversation persistence remains authoritative if the tiny activity hint is blocked.
  }
  notifyConversationsChanged(state.scopeKey, hasUserMessage);
  return { ok: true, degraded: degraded || retried };
}

export function hasCavalryAssistantConversationActivity(workbook = {}, options = {}) {
  const legacyHasUserMessage = asArray(workbook?.advisorThreads).some((conversation) =>
    asArray(conversation?.messages).some((message) => message?.role === 'user')
  );
  if (legacyHasUserMessage) return true;
  const storage = options.storage || defaultStorage();
  if (!storage || typeof storage.getItem !== 'function') return false;
  try {
    const hint = storage.getItem(getCavalryAssistantConversationActivityStorageKey(workbook));
    if (hint !== null) return hint === '1';
    const key = getCavalryAssistantConversationStorageKey(workbook);
    return storage.getItem(`${key}${LEGACY_ACTIVITY_STORAGE_SUFFIX}`) === '1';
  } catch (_error) {
    return false;
  }
}

function uniqueConversationId(conversations, createId) {
  const used = new Set(asArray(conversations).map((conversation) => conversation.id));
  const supplied = typeof createId === 'function' ? asText(createId('assistant_conversation')) : '';
  const base = supplied || `assistant_conversation_${Date.now().toString(36)}`;
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base}_${suffix}`)) suffix += 1;
  return `${base}_${suffix}`;
}

// Keep follow-up images available without accumulating a full upload budget per turn or chat.
function boundImagePreviews(conversations, active) {
  let remaining = COMPANION_IMAGE_ATTACHMENT_MAX_COUNT;
  let characters = 4 * Math.ceil(COMPANION_IMAGE_ATTACHMENT_MAX_PROCESSED_BYTES / 3);
  const summaries = new Map();
  const others = conversations
    .filter((conversation) => conversation !== active)
    .sort((a, b) => asText(b.updatedAt).localeCompare(asText(a.updatedAt)));
  for (const conversation of [active, ...others]) {
    const messages = asArray(conversation.messages);
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      const attachments = asArray(message.attachments);
      for (const [index, attachment] of attachments.entries()) {
        if (!attachment.dataUrl) continue;
        // Count encoded characters directly. Decoding or copying the image here is expensive.
        const length = attachment.dataUrl.length;
        if (remaining && length <= characters) {
          remaining -= 1;
          characters -= length;
          continue;
        }
        if (!summaries.has(message)) summaries.set(message, attachments.slice());
        summaries.get(message)[index] = { ...attachment, dataUrl: '', storageUnavailable: true };
      }
    }
  }
  if (!summaries.size) return conversations;
  return conversations.map((conversation) => {
    if (!conversation.messages.some((message) => summaries.has(message))) return conversation;
    return {
      ...conversation,
      messages: conversation.messages.map((message) =>
        summaries.has(message) ? { ...message, attachments: summaries.get(message) } : message
      )
    };
  });
}

export function updateActiveCavalryAssistantConversation(state, updater, options = {}) {
  const current = asObject(state);
  const conversations = asArray(current.conversations);
  const now =
    typeof options.now === 'function'
      ? asText(options.now())
      : asText(options.now) || new Date().toISOString();
  let activeConversationId = asText(current.activeConversationId);
  let active = conversations.find((conversation) => conversation.id === activeConversationId);
  const currentMessages = asArray(active?.messages);
  const updatedMessages = asArray(
    typeof updater === 'function' ? updater(currentMessages) : updater
  );
  let newImages = false;
  const nextMessages = uniqueRecords(
    updatedMessages
      .map((message, index) => {
        if (message === currentMessages[index]) return message;
        const next = normalizeMessage(message, index, { includeRuntimeFields: true });
        if (next?.attachments.some((attachment) => attachment.dataUrl)) newImages = true;
        return next;
      })
      .filter(Boolean)
  );

  if (!active && !nextMessages.length) return current;
  if (!active) {
    activeConversationId = uniqueConversationId(conversations, options.createId);
    active = {
      id: activeConversationId,
      title: 'New chat',
      createdAt: asText(nextMessages[0]?.createdAt) || now,
      updatedAt: now,
      messages: []
    };
  }

  const updatedConversation = {
    ...active,
    title: getCavalryAssistantConversationTitle(nextMessages),
    updatedAt: asText(nextMessages.at(-1)?.createdAt) || now,
    messages: nextMessages
  };
  const nextConversations = conversations.some(
    (conversation) => conversation.id === activeConversationId
  )
    ? conversations.map((conversation) =>
        conversation.id === activeConversationId ? updatedConversation : conversation
      )
    : conversations.concat(updatedConversation);
  return {
    ...current,
    activeConversationId,
    conversations: newImages
      ? boundImagePreviews(nextConversations, updatedConversation)
      : nextConversations
  };
}

export function startNewCavalryAssistantConversation(state) {
  return { ...state, activeConversationId: '' };
}

export function selectCavalryAssistantConversation(state, conversationId) {
  const id = asText(conversationId);
  if (!asArray(state?.conversations).some((conversation) => conversation.id === id)) return state;
  return { ...state, activeConversationId: id };
}
