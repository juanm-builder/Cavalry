import React, { useEffect, useMemo, useRef, useState } from 'react';
import advisorSettings from '@cavalry/advisor/domain/advisor/settings.cjs';

import { getRouteById } from '../../app/routes.js';
import { COMPANION_IMAGE_ATTACHMENT_MAX_COUNT } from './companion-image-attachments.js';
import {
  fitAttachmentHistory,
  prepareCompanionTurn,
  processCompanionAttachments
} from './companion-file-attachments.js';
import { getCavalryAssistantToolDefinitions } from './cavalry-assistant-tools.js';
import {
  createCavalryAssistantConversationState,
  getCavalryAssistantConversationStorageKey,
  loadCavalryAssistantConversationState,
  saveCavalryAssistantConversationState,
  selectCavalryAssistantConversation,
  startNewCavalryAssistantConversation,
  updateActiveCavalryAssistantConversation
} from './cavalry-assistant-conversations.js';
import { runCavalryAssistantTurn } from './cavalry-assistant-runtime.js';
import { assistantVisibleText } from './cavalry-assistant-runtime-content.js';
import {
  cavalryAssistantActionReceiptMessage,
  isCavalryAssistantSuccessfulNoOpWriteReceipt
} from './cavalry-assistant-action-results.js';
import { buildCavalryAssistantWorkspaceSnapshot } from './cavalry-assistant-workspace-snapshot.js';
import {
  chainedPendingConfirmation,
  committedToolResults,
  confirmationReplayArguments,
  isConfirmationDecline,
  isConfirmationReply,
  pendingConfirmationsFromResult,
  readableToolName,
  toolFailureMessage
} from './cavalry-assistant-confirmations.js';
import { CavalryAssistantPanel } from './CavalryAssistantPanel.jsx';
import { serializeConversationMarkdown } from './CavalryAssistantPresentation.jsx';
import { useCavalryAssistantPanelResize } from './useCavalryAssistantPanelResize.js';
import { useCompanionVoice } from './useCompanionVoice.js';

export { CavalryAssistantMark } from './CavalryAssistantMark.jsx';

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function asText(value) {
  return String(value == null ? '' : value).trim();
}

function unexpectedFailureMessage(error, fallback) {
  return asText(error?.userMessage).slice(0, 600) || fallback;
}

function structuredFailureMessage(value, fallback) {
  const source = asObject(value);
  const raw = asText(source.userMessage || source.error);
  if (
    !raw ||
    /<(?:!doctype|html|head|body|script|style)\b/i.test(raw) ||
    /^\s*(?:HTTP\/\d|[\[{])/i.test(raw) ||
    /\r?\n\s*(?:at\b|stack(?:\s+trace)?\b|traceback\b)/i.test(raw)
  ) {
    return fallback;
  }
  return raw
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .slice(0, 600);
}

const UNVERIFIED_COMMIT_MESSAGE =
  'Cavalry received a committed action result without a verified durable receipt. Review the affected record before relying on it.';

function actionReceipts(toolResults) {
  return asArray(toolResults)
    .map((toolResult) => asObject(toolResult?.result).receipt)
    .filter((receipt) => receipt && typeof receipt === 'object');
}

function isDurablyVerifiedReceipt(receiptValue) {
  const receipt = asObject(receiptValue);
  return (
    asText(receipt.lifecycle) === 'completed' &&
    asText(receipt.commitStatus) === 'committed' &&
    asText(receipt.verificationStatus) === 'verified' &&
    asObject(receipt.persistence).durable === true
  );
}

function receiptSummary(receipts) {
  return asArray(receipts)
    .map((receipt) => {
      const deterministic = asText(cavalryAssistantActionReceiptMessage(receipt));
      if (isDurablyVerifiedReceipt(receipt)) {
        return deterministic || 'Cavalry verified that the change was durably saved.';
      }
      if (deterministic) return deterministic;
      if (asText(receipt?.commitStatus) === 'committed') return UNVERIFIED_COMMIT_MESSAGE;
      return 'Cavalry could not confirm that this action completed. Review the affected record before relying on it.';
    })
    .map(asText)
    .filter(Boolean)
    .join('\n\n');
}

function isWriteOutcomeReceipt(receiptValue) {
  const receipt = asObject(receiptValue);
  const commitStatus = asText(receipt.commitStatus);
  return (
    asText(receipt.access) === 'write' ||
    receipt.changed === true ||
    commitStatus === 'committed' ||
    (!receipt.access && commitStatus && commitStatus !== 'not_applicable')
  );
}

function providerPresentation(settings = {}) {
  if (settings.provider === 'custom') {
    return {
      label: settings.model || 'Local model',
      tone: 'good',
      icon: 'memory',
      connected: true
    };
  }
  if (settings.provider === 'openai') {
    const connected = settings.hasApiKey === true;
    return {
      label: connected ? settings.model || 'API model' : 'Add API key',
      tone: connected ? 'good' : 'warn',
      icon: 'cloud',
      connected
    };
  }
  return {
    label: 'Connect a model',
    tone: 'warn',
    icon: 'link_off',
    connected: false
  };
}

const ROUTE_PROMPTS = Object.freeze({
  dashboard: [
    'Where is my money going?',
    'What should I pay attention to?',
    'Show my financial position'
  ],
  ledger: [
    'Find my largest expenses',
    'Record a new transaction',
    'What should I budget based on my spending?'
  ],
  budgets: [
    'How am I doing this month?',
    'Create or update a budget',
    'Which category is over plan?'
  ],
  accounts: ['Show my account balances', 'Create a new account', 'Which account changed most?'],
  bills: ['What bills are due next?', 'Add a subscription', 'Review my recurring costs'],
  categories: ['Show category spending', 'Create a category', 'Find categories I no longer use'],
  settings: ['Help me connect a model', 'Save my workbook', 'Check my workspace setup']
});
const EMPTY_MESSAGES = Object.freeze([]);

export function CavalryAssistant({
  activeRouteId,
  advisor,
  conversationStorage,
  createId,
  downloads,
  executeTool,
  isOpen,
  onClose,
  onOpen,
  onOpenReference,
  onOpenSettings,
  settings = {},
  today,
  workbook
}) {
  const fallbackIdSequenceRef = useRef(0);
  const makeId = (prefix) =>
    typeof createId === 'function'
      ? createId(prefix)
      : `${prefix}_${++fallbackIdSequenceRef.current}`;
  const now = () => new Date().toISOString();
  const conversationScopeKey = getCavalryAssistantConversationStorageKey(workbook);
  const [conversationState, setConversationState] = useState(() =>
    createCavalryAssistantConversationState(workbook)
  );
  const [historyOpen, setHistoryOpen] = useState(false);
  const [assistantSettingsOpen, setAssistantSettingsOpen] = useState(false);
  const [replyStyleOverride, setReplyStyleOverride] = useState(null);
  if (replyStyleOverride && replyStyleOverride.source !== settings.replyStyle) {
    setReplyStyleOverride(null);
  }
  const replyStyle =
    replyStyleOverride && replyStyleOverride.source === settings.replyStyle
      ? replyStyleOverride.value
      : advisorSettings.normalizeAdvisorReplyStyle(settings.replyStyle);
  const setReplyStyle = (value) =>
    setReplyStyleOverride({
      source: settings.replyStyle,
      value: advisorSettings.normalizeAdvisorReplyStyle(value)
    });
  const [composer, setComposer] = useState('');
  const [attachments, setAttachments] = useState([]);
  const [attachmentNotice, setAttachmentNotice] = useState('');
  const [processingFiles, setProcessingFiles] = useState(false);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [pending, setPending] = useState(false);
  const [pendingConfirmations, setPendingConfirmations] = useState([]);
  const pendingConfirmation = pendingConfirmations[0] || null;
  const [pendingClarification, setPendingClarification] = useState(null);
  const [error, setError] = useState('');
  const [liveStatus, setLiveStatus] = useState('');
  const [streamingText, setStreamingText] = useState('');
  const {
    applyPanelWidth,
    beginPanelResize,
    cancelPanelResize,
    endPanelResize,
    maxPanelWidth,
    movePanelResize,
    panelWidth,
    resizePanelWithKeyboard,
    resizingPanel
  } = useCavalryAssistantPanelResize(conversationStorage);
  const composerRef = useRef(null);
  const fileInputRef = useRef(null);
  const filePreparationVersionRef = useRef(0);
  const assistantWasOpenRef = useRef(isOpen);
  const messageListRef = useRef(null);
  const requestIdRef = useRef('');
  const requestAbortRef = useRef(null);
  const requestVersionRef = useRef(0);
  const streamBufferRef = useRef({ requestId: '', rawText: '' });
  const conversationScopeRef = useRef(conversationScopeKey);
  const loadedConversationScopeRef = useRef('');
  const conversationStateRef = useRef(conversationState);
  const savedConversationRef = useRef(conversationState);
  const [saveWarning, setSaveWarning] = useState('');
  const [fileError, setFileError] = useState('');
  const route = getRouteById(activeRouteId);
  const provider = providerPresentation(settings);
  const suggestions = ROUTE_PROMPTS[route.id] || ROUTE_PROMPTS.dashboard;
  const activeConversation = conversationState.conversations.find(
    (conversation) => conversation.id === conversationState.activeConversationId
  );
  const messages = activeConversation?.messages || EMPTY_MESSAGES;
  const conversations = useMemo(
    () =>
      conversationState.conversations
        .slice()
        .sort((left, right) => asText(right.updatedAt).localeCompare(asText(left.updatedAt))),
    [conversationState.conversations]
  );
  const setMessages = (updater) =>
    setConversationState((current) =>
      updateActiveCavalryAssistantConversation(current, updater, {
        createId: makeId,
        now
      })
    );
  const voice = useCompanionVoice({
    advisor,
    createId: makeId,
    disabled: pending || processingFiles,
    disabledReason: pending
      ? 'Wait for the current Companion response before starting voice input.'
      : processingFiles
        ? 'Wait for the selected files to finish processing.'
        : '',
    onTranscript: () => composerRef.current?.focus(),
    setComposer,
    settings
  });
  const cancelVoice = voice.cancel;
  // A different endpoint must not silently receive prior image bytes.
  const visionSession = useMemo(
    () =>
      settings.provider === 'openai' || (settings.provider === 'custom' && settings.mmprojPath)
        ? Symbol(settings.endpoint || settings.provider)
        : null,
    [settings.provider, settings.endpoint, settings.mmprojPath]
  );
  const history = useMemo(
    () =>
      messages.map(({ role, text, references, attachments: messageAttachments }) => ({
        role,
        content: text,
        references,
        images: visionSession
          ? asArray(messageAttachments).filter((item) => item.visionSession === visionSession)
          : []
      })),
    [messages, visionSession]
  );

  useEffect(() => {
    conversationStateRef.current = conversationState;
  }, [conversationState]);

  useEffect(() => {
    const scopeChanged = conversationScopeRef.current !== conversationScopeKey;
    if (!scopeChanged && (!isOpen || loadedConversationScopeRef.current === conversationScopeKey)) {
      return;
    }
    if (
      scopeChanged &&
      savedConversationRef.current !== conversationStateRef.current &&
      loadedConversationScopeRef.current === conversationStateRef.current.scopeKey
    ) {
      saveCavalryAssistantConversationState(conversationStateRef.current, {
        storage: conversationStorage
      });
    }
    conversationScopeRef.current = conversationScopeKey;
    filePreparationVersionRef.current += 1;
    setProcessingFiles(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
    requestAbortRef.current?.abort();
    requestVersionRef.current += 1;
    loadedConversationScopeRef.current = isOpen ? conversationScopeKey : '';
    const loaded = isOpen
      ? loadCavalryAssistantConversationState(workbook, { storage: conversationStorage })
      : createCavalryAssistantConversationState(workbook);
    savedConversationRef.current = loaded;
    setConversationState(loaded);
    setSaveWarning('');
    setHistoryOpen(false);
    setAssistantSettingsOpen(false);
    setComposer('');
    setAttachments([]);
    setFileError('');
    setAttachmentNotice('');
    setPending(false);
    setPendingConfirmations([]);
    setPendingClarification(null);
    setError('');
    setLiveStatus('');
    setStreamingText('');
    streamBufferRef.current = { requestId: '', rawText: '' };
  }, [conversationScopeKey, conversationStorage, isOpen, workbook]);

  useEffect(() => {
    if (
      savedConversationRef.current === conversationState ||
      conversationStateRef.current !== conversationState ||
      conversationScopeKey !== conversationState.scopeKey ||
      loadedConversationScopeRef.current !== conversationState.scopeKey
    )
      return undefined;
    const persistenceTimer = window.setTimeout(() => {
      const result = saveCavalryAssistantConversationState(conversationState, {
        storage: conversationStorage
      });
      if (result.ok) savedConversationRef.current = conversationState;
      setSaveWarning(
        result.ok ? '' : 'Chat history could not be saved. Export this chat before closing Cavalry.'
      );
    }, 150);
    return () => window.clearTimeout(persistenceTimer);
  }, [conversationState, conversationStorage, conversationScopeKey]);

  useEffect(() => {
    if (!isOpen || document.querySelector('[aria-modal="true"]')) return;
    composerRef.current?.focus({ preventScroll: true });
  }, [isOpen]);

  useEffect(() => {
    if (assistantWasOpenRef.current && !isOpen) void cancelVoice();
    assistantWasOpenRef.current = isOpen;
  }, [cancelVoice, isOpen]);

  useEffect(() => {
    messageListRef.current?.scrollTo?.({
      top: messageListRef.current.scrollHeight,
      behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        ? 'instant'
        : 'smooth'
    });
  }, [assistantSettingsOpen, historyOpen, messages, pending, liveStatus]);

  useEffect(() => {
    if (!(advisor && typeof advisor.subscribe === 'function')) return undefined;
    return advisor.subscribe((status) => {
      const requestId = asText(status?.requestId);
      // A status without the exact active id is stale or belongs to another assistant request.
      if (!requestId || requestId !== requestIdRef.current) return;
      const phase = asText(status?.phase);
      if (phase === 'stream') {
        const delta = String(status?.delta ?? '');
        const current = streamBufferRef.current;
        const segment = Number(status?.segment) || 0;
        if (!delta && status?.reset === true) {
          streamBufferRef.current = { requestId, rawText: '', segment };
          setStreamingText('');
          return;
        }
        if (!delta) return;
        const rawText =
          current.requestId === requestId && current.segment === segment && status?.reset !== true
            ? `${current.rawText}${delta}`.slice(0, 64 * 1024)
            : delta.slice(0, 64 * 1024);
        streamBufferRef.current = { requestId, rawText, segment };
        setStreamingText(assistantVisibleText(rawText).slice(0, 8000));
        return;
      }
      // Each provider invocation starts a fresh ephemeral stream. Tool-call preambles and
      // partial failures never become transcript messages.
      if (phase === 'request') {
        streamBufferRef.current = { requestId, rawText: '' };
        setStreamingText('');
      }
      setLiveStatus(asText(status?.message));
    });
  }, [advisor]);

  useEffect(
    () => () => {
      requestAbortRef.current?.abort();
      filePreparationVersionRef.current += 1;
      if (
        savedConversationRef.current !== conversationStateRef.current &&
        loadedConversationScopeRef.current === conversationStateRef.current.scopeKey
      ) {
        saveCavalryAssistantConversationState(conversationStateRef.current, {
          storage: conversationStorage
        });
      }
    },
    [conversationStorage]
  );

  useEffect(() => {
    const handleShortcut = (event) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      const toggle = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'j';
      if (!toggle && event.key !== 'Escape') return;
      if (document.querySelector('[aria-modal="true"]')) return;
      if (toggle) {
        event.preventDefault();
        if (isOpen) onClose?.();
        else onOpen?.();
      } else if (event.key === 'Escape' && isOpen) {
        if (assistantSettingsOpen) setAssistantSettingsOpen(false);
        else if (historyOpen) setHistoryOpen(false);
        else onClose?.();
      }
    };
    document.addEventListener('keydown', handleShortcut);
    return () => document.removeEventListener('keydown', handleShortcut);
  }, [assistantSettingsOpen, historyOpen, isOpen, onClose, onOpen]);

  useEffect(() => {
    // HTML drops are handled by the composer. Never navigate to a local file
    // if it misses the panel, even while the assistant is closed.
    function guard(event) {
      if (!Array.from(event.dataTransfer?.types || []).includes('Files')) return;
      if (!event.defaultPrevented && event.type === 'dragover')
        event.dataTransfer.dropEffect = 'none';
      event.preventDefault();
      if (event.type === 'drop') setDraggingFiles(false);
    }
    window.addEventListener('dragover', guard);
    window.addEventListener('drop', guard);
    return () => {
      window.removeEventListener('dragover', guard);
      window.removeEventListener('drop', guard);
    };
  }, []);

  async function addFiles(files) {
    if (processingFiles || pending || !files?.length) return;
    const version = ++filePreparationVersionRef.current;
    setHistoryOpen(false);
    setAssistantSettingsOpen(false);
    setFileError('');
    setProcessingFiles(true);
    setAttachmentNotice('Preparing files…');
    setError('');
    try {
      const result = await processCompanionAttachments(files, {
        createId: makeId,
        existingAttachments: attachments
      });
      if (version !== filePreparationVersionRef.current) return;
      if (result.attachments.length) {
        setAttachments((current) =>
          current.concat(result.attachments).slice(0, COMPANION_IMAGE_ATTACHMENT_MAX_COUNT)
        );
      }
      if (result.errors.length) {
        const extra = result.errors.length > 1 ? ` (+${result.errors.length - 1} more)` : '';
        setFileError(`${result.errors[0].message}${extra}`);
      }
      setAttachmentNotice(result.warnings.length ? ' · Some originals could not be resized' : '');
    } catch (imageError) {
      if (version !== filePreparationVersionRef.current) return;
      setFileError(asText(imageError?.message) || 'The selected files could not be prepared.');
      setAttachmentNotice('');
    } finally {
      if (version === filePreparationVersionRef.current) {
        setProcessingFiles(false);
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
    }
  }

  function removeFile(attachmentId) {
    setFileError('');
    setAttachments((current) => current.filter((attachment) => attachment.id !== attachmentId));
    setAttachmentNotice('');
  }

  async function submit(questionOverride = '') {
    const question = asText(questionOverride || composer);
    const selectedAttachments = attachments.slice();
    if ((!question && !selectedAttachments.length) || pending || processingFiles) return;
    if (!questionOverride && !selectedAttachments.length && pendingConfirmation) {
      if (isConfirmationReply(question)) {
        setComposer('');
        await confirmPendingAction();
        return;
      }
      if (isConfirmationDecline(question)) {
        setComposer('');
        setPendingConfirmations([]);
        setMessages((current) =>
          current.concat(
            {
              id: makeId('assistant_message'),
              role: 'user',
              text: question,
              createdAt: now()
            },
            {
              id: makeId('assistant_message'),
              role: 'assistant',
              text: 'Okay — pending changes were left alone.',
              createdAt: now()
            }
          )
        );
        return;
      }
    }
    const clearedConfirmationMessage = pendingConfirmation
      ? {
          id: makeId('assistant_message'),
          role: 'assistant',
          text: 'Earlier pending changes were cleared.',
          createdAt: now()
        }
      : null;

    const version = ++requestVersionRef.current;
    const requestId = makeId('assistant_request');
    const abortController = new AbortController();
    requestIdRef.current = requestId;
    requestAbortRef.current = abortController;
    streamBufferRef.current = { requestId, rawText: '' };
    const hasFiles = selectedAttachments.some((item) => item.kind !== 'image');
    setPending(true);
    setError('');
    setFileError('');
    setStreamingText('');
    let preparing = hasFiles;
    try {
      if (hasFiles && !provider.connected) {
        setError('Connect a model before sending files.');
        return;
      }
      if (hasFiles) setLiveStatus('Preparing files…');
      const prepared = hasFiles
        ? await prepareCompanionTurn(selectedAttachments, {
            advisor,
            settings,
            requestId,
            signal: abortController.signal
          })
        : { images: selectedAttachments };
      if (version !== requestVersionRef.current || abortController.signal.aborted) return;
      preparing = false;
      if (clearedConfirmationMessage) setPendingConfirmations([]);
      setPendingClarification(null);
      const noun = hasFiles ? 'file' : 'image';
      const userMessage = {
        id: makeId('assistant_message'),
        role: 'user',
        text:
          question ||
          `Attached ${selectedAttachments.length} ${noun}${selectedAttachments.length === 1 ? '' : 's'} for review.`,
        attachments: selectedAttachments.map((item) => {
          if (item.kind === 'image') return { ...item, visionSession };
          const { id, name, mimeType, sizeBytes, kind } = item;
          return { id, name, mimeType, sizeBytes, kind };
        }),
        createdAt: now()
      };
      setMessages((current) =>
        current.concat(
          clearedConfirmationMessage ? [clearedConfirmationMessage, userMessage] : [userMessage]
        )
      );
      setComposer('');
      setAttachments([]);
      setFileError('');
      setAttachmentNotice('');
      setLiveStatus(provider.connected ? 'Thinking…' : 'A model connection is required.');
      const todayValue = typeof today === 'function' ? today() : today;
      const workspaceSnapshot = buildCavalryAssistantWorkspaceSnapshot(workbook, {
        today: todayValue
      });
      const result = await runCavalryAssistantTurn({
        activeRouteId: route.id,
        advisor,
        createId: makeId,
        executeTool,
        history: fitAttachmentHistory(
          clearedConfirmationMessage
            ? history.concat({ role: 'assistant', content: clearedConfirmationMessage.text })
            : history,
          prepared.images,
          prepared.documentBytes
        ),
        pendingConfirmationMessage: '',
        question: question || (hasFiles ? 'Review the attached files.' : ''),
        images: prepared.images,
        documents: prepared.documents,
        fileEvidence: prepared.evidence,
        requestId,
        signal: abortController.signal,
        settings: { ...settings, replyStyle },
        today: todayValue,
        tools: getCavalryAssistantToolDefinitions({
          activeRouteId: route.id,
          advisor,
          question,
          settings,
          workbook
        }),
        workspaceSnapshot
      });
      if (version !== requestVersionRef.current) return;
      const assistantMessageId = makeId('assistant_message');
      const confirmations = pendingConfirmationsFromResult(result).map((confirmation) => ({
        ...confirmation,
        messageId: assistantMessageId,
        origin: { question, today: todayValue, activeRouteId: route.id }
      }));
      const confirmation = confirmations[0] || null;
      const committedResults = committedToolResults(result);
      const receipts = actionReceipts(result?.toolResults);
      const writeOutcomeReceipts = receipts.filter(isWriteOutcomeReceipt);
      const hasWriteOutcome = committedResults.length > 0 || writeOutcomeReceipts.length > 0;
      const deterministicSummary = receiptSummary(writeOutcomeReceipts);
      const confirmationTerminalText = [
        receiptSummary(
          writeOutcomeReceipts.filter((receipt) => receipt.lifecycle !== 'awaiting_confirmation')
        ),
        'Review the change below before confirming.'
      ]
        .map(asText)
        .filter(Boolean)
        .join('\n\n');
      const toolActivities = asArray(result?.activities).filter(
        (activity) => activity.type === 'tool'
      );
      streamBufferRef.current = { requestId, rawText: '' };
      setStreamingText('');
      if (confirmations.length) {
        setPendingConfirmations((current) => current.concat(confirmations));
      }
      if (!(result && result.ok)) {
        const failure = structuredFailureMessage(
          result,
          'Cavalry could not complete that request.'
        );
        if (!result?.cancelled && !confirmation) setError(failure);
        const terminalText = confirmation
          ? confirmationTerminalText
          : hasWriteOutcome
            ? [
                deterministicSummary || UNVERIFIED_COMMIT_MESSAGE,
                result?.cancelled
                  ? 'The request then stopped. No further actions were run.'
                  : 'The remaining reply could not be completed.'
              ].join('\n\n')
            : result?.cancelled
              ? 'Stopped. No completed change was confirmed.'
              : failure;
        setMessages((current) =>
          current.concat({
            id: assistantMessageId,
            role: 'assistant',
            text: terminalText,
            ...(receipts.length ? { receipts } : {}),
            activities: toolActivities,
            createdAt: now()
          })
        );
        return;
      }
      const clarification = asObject(result.clarification);
      setMessages((current) =>
        current.concat({
          id: assistantMessageId,
          role: 'assistant',
          text:
            (confirmation
              ? confirmationTerminalText
              : hasWriteOutcome
                ? deterministicSummary || UNVERIFIED_COMMIT_MESSAGE
                : asText(result.text)) ||
            'Cavalry could not produce a user-facing answer for that request.',
          ...(receipts.length ? { receipts } : {}),
          references: asArray(result.references),
          activities: toolActivities,
          ...(clarification.id ? { clarification } : {}),
          createdAt: now()
        })
      );
      if (clarification.id) {
        setPendingClarification({ ...clarification, messageId: assistantMessageId });
      }
    } catch (turnError) {
      if (version === requestVersionRef.current) {
        if (preparing) {
          if (!abortController.signal.aborted)
            setFileError(
              asText(turnError?.message) || 'Could not prepare files. Please try again.'
            );
          return;
        }
        const failureMessage = unexpectedFailureMessage(
          turnError,
          'Cavalry could not complete that request.'
        );
        if (!abortController.signal.aborted) {
          setError(failureMessage);
        }
        setMessages((current) =>
          current.concat({
            id: makeId('assistant_message'),
            role: 'assistant',
            text: abortController.signal.aborted
              ? 'Stopped. No completed change was confirmed.'
              : failureMessage,
            createdAt: now()
          })
        );
      }
    } finally {
      if (version === requestVersionRef.current) {
        setPending(false);
        setLiveStatus('');
        setStreamingText('');
        streamBufferRef.current = { requestId: '', rawText: '' };
        requestIdRef.current = '';
        if (requestAbortRef.current === abortController) requestAbortRef.current = null;
      }
    }
  }

  function advancePendingConfirmation(confirmation, replacement = null) {
    setPendingConfirmations((current) => {
      if (current[0]?.id !== confirmation.id || current[0]?.toolName !== confirmation.toolName) {
        return current;
      }
      return replacement ? [replacement, ...current.slice(1)] : current.slice(1);
    });
  }

  async function confirmPendingAction() {
    const confirmation = pendingConfirmation;
    if (!confirmation || pending || typeof executeTool !== 'function') return;
    const version = ++requestVersionRef.current;
    const requestId = makeId('assistant_confirmation');
    const abortController = new AbortController();
    requestIdRef.current = requestId;
    requestAbortRef.current = abortController;
    streamBufferRef.current = { requestId, rawText: '' };
    setPending(true);
    setError('');
    setLiveStatus('Applying your confirmed action…');
    setMessages((current) =>
      current.concat({
        id: makeId('assistant_message'),
        role: 'user',
        text: 'Confirmed.',
        createdAt: now()
      })
    );
    try {
      const approvedArguments = confirmationReplayArguments(confirmation);
      const toolResult = await executeTool(confirmation.toolName, approvedArguments, {
        approvedByUser: true,
        question: asText(confirmation.origin?.question),
        today: asText(confirmation.origin?.today),
        activeRouteId: asText(confirmation.origin?.activeRouteId),
        callId: confirmation.id,
        ...(confirmation.proposal ? { proposal: confirmation.proposal } : {}),
        requestId,
        signal: abortController.signal
      });
      if (version !== requestVersionRef.current) return;
      const receipt = asObject(asObject(toolResult).receipt);
      const deterministicMessage = cavalryAssistantActionReceiptMessage(receipt);
      if (!(toolResult && toolResult.ok)) {
        if (asText(receipt.commitStatus) === 'committed') {
          advancePendingConfirmation(confirmation);
          const committedMessage = receiptSummary([receipt]) || UNVERIFIED_COMMIT_MESSAGE;
          setError(committedMessage);
          setMessages((current) =>
            current.concat({
              id: makeId('assistant_message'),
              role: 'assistant',
              text: committedMessage,
              receipts: [receipt],
              createdAt: now()
            })
          );
          return;
        }
        const nextConfirmation = chainedPendingConfirmation(
          toolResult,
          confirmation,
          approvedArguments
        );
        if (nextConfirmation) {
          advancePendingConfirmation(confirmation, nextConfirmation);
          setMessages((current) =>
            current.concat({
              id: makeId('assistant_message'),
              role: 'assistant',
              text: 'There’s another change to review before continuing.',
              createdAt: now()
            })
          );
          return;
        }
        advancePendingConfirmation(confirmation);
        const failureMessage =
          asText(deterministicMessage) ||
          toolFailureMessage(
            toolResult,
            `${readableToolName(confirmation.toolName)} did not complete. No change was confirmed.`
          );
        setError(failureMessage);
        setMessages((current) =>
          current.concat({
            id: makeId('assistant_message'),
            role: 'assistant',
            text: failureMessage,
            ...(Object.keys(receipt).length ? { receipts: [receipt] } : {}),
            createdAt: now()
          })
        );
        return;
      }
      advancePendingConfirmation(confirmation);
      if (
        !isDurablyVerifiedReceipt(receipt) &&
        !isCavalryAssistantSuccessfulNoOpWriteReceipt(receipt)
      ) {
        const verificationMessage =
          'Cavalry could not verify that the confirmed change was durably saved. Review the affected record before relying on it.';
        setError(verificationMessage);
        setMessages((current) =>
          current.concat({
            id: makeId('assistant_message'),
            role: 'assistant',
            text: verificationMessage,
            ...(Object.keys(receipt).length ? { receipts: [receipt] } : {}),
            createdAt: now()
          })
        );
        return;
      }
      setMessages((current) =>
        current.concat({
          id: makeId('assistant_message'),
          role: 'assistant',
          text: asText(deterministicMessage) || 'The confirmed change was saved and verified.',
          ...(Object.keys(receipt).length ? { receipts: [receipt] } : {}),
          createdAt: now()
        })
      );
    } catch (confirmationError) {
      if (version === requestVersionRef.current) {
        if (abortController.signal.aborted) setPendingConfirmations([]);
        else advancePendingConfirmation(confirmation);
        const failureMessage = abortController.signal.aborted
          ? 'Stopped. No completed change was confirmed.'
          : unexpectedFailureMessage(
              confirmationError,
              `${readableToolName(confirmation.toolName)} did not complete. No change was confirmed.`
            );
        if (!abortController.signal.aborted) setError(failureMessage);
        setMessages((current) =>
          current.concat({
            id: makeId('assistant_message'),
            role: 'assistant',
            text: failureMessage,
            createdAt: now()
          })
        );
      }
    } finally {
      if (version === requestVersionRef.current) {
        setPending(false);
        setLiveStatus('');
        setStreamingText('');
        streamBufferRef.current = { requestId: '', rawText: '' };
        requestIdRef.current = '';
        if (requestAbortRef.current === abortController) requestAbortRef.current = null;
      }
    }
  }

  async function cancel() {
    const requestId = requestIdRef.current;
    requestAbortRef.current?.abort();
    streamBufferRef.current = { requestId: '', rawText: '' };
    setStreamingText('');
    setLiveStatus('Stopping…');
    setError('');
    if (requestId && advisor && typeof advisor.invoke === 'function') {
      await advisor.invoke('cancel', { requestId }).catch(() => {});
    }
  }

  function cancelPendingAction() {
    if (!pendingConfirmation || pending) return;
    setPendingConfirmations([]);
    setError('');
    setMessages((current) =>
      current.concat({
        id: makeId('assistant_message'),
        role: 'assistant',
        text: 'Cancelled. Pending changes were not applied.',
        createdAt: now()
      })
    );
  }

  function clearConversationDraft() {
    void voice.cancel();
    filePreparationVersionRef.current += 1;
    setProcessingFiles(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
    setComposer('');
    setAttachments([]);
    setFileError('');
    setAttachmentNotice('');
    setError('');
    setPendingConfirmations([]);
    setPendingClarification(null);
  }

  function startConversation() {
    if (pending) return;
    clearConversationDraft();
    setConversationState((current) => startNewCavalryAssistantConversation(current));
    setHistoryOpen(false);
    setAssistantSettingsOpen(false);
    window.setTimeout(() => composerRef.current?.focus(), 0);
  }

  function resumeConversation(conversationId) {
    if (pending) return;
    clearConversationDraft();
    setConversationState((current) => selectCavalryAssistantConversation(current, conversationId));
    setHistoryOpen(false);
    setAssistantSettingsOpen(false);
    window.setTimeout(() => composerRef.current?.focus(), 0);
  }

  async function exportConversation() {
    if (!downloads || !messages.length) return;
    const title = asText(activeConversation?.title) || 'Cavalry chat';
    const slug =
      title
        .replace(/[^a-z0-9]+/gi, '-')
        .replace(/^-|-$/g, '')
        .toLowerCase() || 'cavalry-chat';
    try {
      const result = await downloads.save({
        suggestedName: `${slug}.md`,
        mimeType: 'text/markdown;charset=utf-8',
        contents: serializeConversationMarkdown(activeConversation)
      });
      if (result && result.ok === false && !result.canceled) {
        setError(asText(result.error) || 'The chat export could not be saved.');
      }
    } catch (exportError) {
      setError(asText(exportError?.message) || 'The chat export could not be saved.');
    }
  }

  return (
    <CavalryAssistantPanel
      addFiles={addFiles}
      advisor={advisor}
      applyPanelWidth={applyPanelWidth}
      assistantSettingsOpen={assistantSettingsOpen}
      attachmentNotice={attachmentNotice}
      attachmentSettings={settings}
      fileError={fileError}
      saveWarning={saveWarning}
      attachments={attachments}
      beginPanelResize={beginPanelResize}
      cancel={cancel}
      cancelPanelResize={cancelPanelResize}
      cancelPendingAction={cancelPendingAction}
      composer={composer}
      composerRef={composerRef}
      confirmPendingAction={confirmPendingAction}
      conversationState={conversationState}
      conversations={conversations}
      downloads={downloads}
      draggingFiles={draggingFiles}
      endPanelResize={endPanelResize}
      error={error}
      exportConversation={exportConversation}
      historyOpen={historyOpen}
      fileInputRef={fileInputRef}
      isOpen={isOpen}
      liveStatus={liveStatus}
      maxPanelWidth={maxPanelWidth}
      messageListRef={messageListRef}
      messages={messages}
      movePanelResize={movePanelResize}
      onClose={onClose}
      onOpen={onOpen}
      onOpenReference={onOpenReference}
      onOpenSettings={onOpenSettings}
      onReplyStyleChange={setReplyStyle}
      panelWidth={panelWidth}
      pending={pending}
      pendingClarification={pendingClarification}
      pendingConfirmation={pendingConfirmation}
      pendingConfirmationCount={pendingConfirmations.length}
      processingFiles={processingFiles}
      provider={provider}
      removeFile={removeFile}
      replyStyle={replyStyle}
      resizePanelWithKeyboard={resizePanelWithKeyboard}
      resizingPanel={resizingPanel}
      resumeConversation={resumeConversation}
      route={route}
      setAssistantSettingsOpen={setAssistantSettingsOpen}
      setComposer={setComposer}
      setDraggingFiles={setDraggingFiles}
      setHistoryOpen={setHistoryOpen}
      startConversation={startConversation}
      streamingText={streamingText}
      submit={submit}
      suggestions={suggestions}
      voice={voice}
      workbook={workbook}
    />
  );
}
