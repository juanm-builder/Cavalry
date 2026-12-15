import { PrivateValue } from '../../shared/PrivateValue.jsx';
import React from 'react';

import { COMPANION_IMAGE_ATTACHMENT_MAX_COUNT } from './companion-image-attachments.js';
import { attachmentSharingLabel, filesFromTransfer } from './companion-file-attachments.js';
import { CavalryAssistantMark } from './CavalryAssistantMark.jsx';
import { AssistantSettings } from './CavalryAssistantSettings.jsx';
import {
  AssistantHeaderMenu,
  AttachmentDetails,
  ConversationHistory,
  Icon,
  Message
} from './CavalryAssistantPresentation.jsx';
import { PANEL_DEFAULT_WIDTH } from './useCavalryAssistantPanelResize.js';

function asText(value) {
  return String(value == null ? '' : value).trim();
}

export function CavalryAssistantPanel({
  addFiles,
  advisor,
  applyPanelWidth,
  assistantSettingsOpen,
  attachmentNotice,
  attachmentSettings,
  fileError,
  saveWarning,
  attachments,
  beginPanelResize,
  cancel,
  cancelPanelResize,
  cancelPendingAction,
  composer,
  composerRef,
  confirmPendingAction,
  conversationState,
  conversations,
  downloads,
  draggingFiles,
  endPanelResize,
  error,
  exportConversation,
  historyOpen,
  fileInputRef,
  isOpen,
  liveStatus,
  maxPanelWidth,
  messageListRef,
  messages,
  movePanelResize,
  onClose,
  onOpen,
  onOpenReference,
  onOpenSettings,
  onReplyStyleChange,
  panelWidth,
  pending,
  pendingClarification,
  pendingConfirmation,
  pendingConfirmationCount = 0,
  processingFiles,
  provider,
  removeFile,
  replyStyle,
  resizePanelWithKeyboard,
  resizingPanel,
  resumeConversation,
  route,
  setAssistantSettingsOpen,
  setComposer,
  setDraggingFiles,
  setHistoryOpen,
  startConversation,
  streamingText,
  submit,
  suggestions,
  voice,
  workbook
}) {
  const historyId = React.useId();
  const historyButtonRef = React.useRef(null);
  const historyReturnFocus = React.useRef(null);

  React.useLayoutEffect(() => {
    if (isOpen && historyOpen) {
      historyReturnFocus.current = historyButtonRef.current;
      return;
    }
    if (isOpen && !assistantSettingsOpen) {
      historyReturnFocus.current?.focus({ preventScroll: true });
    }
    historyReturnFocus.current = null;
  }, [assistantSettingsOpen, historyOpen, isOpen]);

  function toggleHistory() {
    if (!historyOpen) {
      void voice.cancel();
      setAssistantSettingsOpen(false);
    } else if (!composerRef.current?.disabled) {
      historyReturnFocus.current = composerRef.current;
    }
    setHistoryOpen(!historyOpen);
  }

  function selectHistoryChat(id) {
    // Resuming clears the draft. Returning to the current chat must keep it.
    if (id === conversationState.activeConversationId) {
      toggleHistory();
    } else if (!pending) {
      historyReturnFocus.current = null;
      resumeConversation(id);
    }
  }

  const activeConfirmationMessageId = pendingConfirmation
    ? pendingConfirmation.messageId ||
      [...messages]
        .reverse()
        .find(
          (message) =>
            (message.receipts || []).some(
              (receipt) => receipt.lifecycle === 'awaiting_confirmation'
            ) ||
            (message.role === 'assistant' &&
              message.text?.includes('Review the change below before confirming.'))
        )?.id
    : '';
  return (
    <>
      <PrivateValue
        as="button"
        aria-expanded={isOpen}
        aria-hidden={isOpen || undefined}
        tabIndex={isOpen ? -1 : 0}
        aria-label={isOpen ? 'Close Cavalry assistant' : 'Ask Cavalry'}
        className={`cavalry-assistant-launcher${isOpen ? ' open' : ''}${pending ? ' working' : ''}`}
        onClick={isOpen ? onClose : onOpen}
        title="Ask Cavalry (⌘J)"
        type="button"
      >
        <CavalryAssistantMark working={pending} />
        {error ? <span aria-hidden="true" className="cavalry-assistant-launcher-alert" /> : null}
      </PrivateValue>
      {isOpen ? (
        <aside
          aria-label="Cavalry assistant"
          className={`cavalry-assistant-panel${draggingFiles ? ' dragging-images' : ''}`}
          onDragEnter={(event) => {
            if (
              !pending &&
              !processingFiles &&
              Array.from(event.dataTransfer?.types || []).includes('Files')
            ) {
              event.preventDefault();
              setDraggingFiles(true);
            }
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setDraggingFiles(false);
          }}
          onDragOver={(event) => {
            if (
              !pending &&
              !processingFiles &&
              Array.from(event.dataTransfer?.types || []).includes('Files')
            ) {
              event.preventDefault();
              event.dataTransfer.dropEffect = 'copy';
            }
          }}
          onDrop={(event) => {
            setDraggingFiles(false);
            const files = filesFromTransfer(event.dataTransfer);
            if (!files.length) return;
            event.preventDefault();
            void addFiles(files);
          }}
          role="dialog"
          style={{ '--cavalry-assistant-panel-width': `${panelWidth}px` }}
        >
          <div
            aria-label="Resize the assistant panel"
            aria-orientation="vertical"
            aria-valuemax={maxPanelWidth}
            aria-valuemin={PANEL_DEFAULT_WIDTH}
            aria-valuenow={panelWidth}
            className={`cavalry-assistant-resize-handle${resizingPanel ? ' active' : ''}`}
            onDoubleClick={() => applyPanelWidth(PANEL_DEFAULT_WIDTH)}
            onKeyDown={resizePanelWithKeyboard}
            onPointerCancel={cancelPanelResize}
            onPointerDown={beginPanelResize}
            onPointerMove={movePanelResize}
            onPointerUp={endPanelResize}
            role="separator"
            tabIndex={0}
            title="Drag to resize · double-click to reset"
          />
          <header className="cavalry-assistant-header">
            <CavalryAssistantMark className="cavalry-assistant-header-mark" working={pending} />
            <div className="cavalry-assistant-header-copy">
              <strong>Cavalry</strong>
              <PrivateValue as="span" className={`cavalry-assistant-provider ${provider.tone}`}>
                <Icon name={provider.icon} />
                {provider.label}
              </PrivateValue>
            </div>
            <button
              ref={historyButtonRef}
              aria-controls={historyOpen ? historyId : undefined}
              aria-expanded={historyOpen}
              aria-label={historyOpen ? 'Back to chat' : 'Chat history'}
              className="btn cavalry-assistant-history-toggle"
              onClick={toggleHistory}
              title={historyOpen ? 'Back to chat' : 'Chat history'}
              type="button"
            >
              <Icon name={historyOpen ? 'arrow_back' : 'history'} />
              {historyOpen ? 'Back' : 'History'}
            </button>
            <button
              aria-label="New conversation"
              className="btn btn-icon"
              disabled={pending || (!messages.length && !historyOpen && !assistantSettingsOpen)}
              onClick={startConversation}
              title="New conversation"
              type="button"
            >
              <Icon name="add_comment" />
            </button>
            <AssistantHeaderMenu
              canExport={Boolean(downloads) && messages.length > 0 && !pending}
              historyOpen={historyOpen}
              onExportChat={exportConversation}
              onOpenSettings={() => {
                void voice.cancel();
                setHistoryOpen(false);
                setAssistantSettingsOpen(true);
              }}
              onToggleHistory={toggleHistory}
            />
            <button
              aria-label="Close Cavalry assistant"
              className="btn btn-icon"
              onClick={onClose}
              title="Close"
              type="button"
            >
              <Icon name="close" />
            </button>
          </header>

          <div className="cavalry-assistant-context-bar">
            <Icon name={assistantSettingsOpen ? 'tune' : route.icon} />
            <PrivateValue as="span">
              {assistantSettingsOpen ? 'Preferences' : route.label}
            </PrivateValue>
            <PrivateValue as="small" title={assistantSettingsOpen ? undefined : workbook?.name}>
              {assistantSettingsOpen ? '' : workbook?.name || 'Current workbook'}
            </PrivateValue>
          </div>

          {historyOpen ? (
            <ConversationHistory
              activeConversationId={conversationState.activeConversationId}
              conversations={conversations}
              id={historyId}
              onSelect={selectHistoryChat}
              pending={pending}
            />
          ) : null}
          {assistantSettingsOpen ? (
            <AssistantSettings
              advisor={advisor}
              onBack={() => setAssistantSettingsOpen(false)}
              onOpenConnectionSettings={() => onOpenSettings?.('settings-advisor')}
              onReplyStyleChange={onReplyStyleChange}
              replyStyle={replyStyle}
            />
          ) : null}
          <div
            className="cavalry-assistant-messages"
            hidden={historyOpen || assistantSettingsOpen}
            ref={messageListRef}
          >
            {messages.length ? (
              messages.map((message) => (
                <Message
                  confirmationActive={message.id === activeConfirmationMessageId}
                  activeClarificationId={pendingClarification?.id || ''}
                  key={message.id}
                  message={message}
                  onAnswerClarification={(answer) => submit(answer)}
                  onComposeAnswer={() => composerRef.current?.focus()}
                  onOpenReference={onOpenReference}
                />
              ))
            ) : attachments.length ? (
              <div className="cavalry-assistant-empty has-files">
                <CavalryAssistantMark className="cavalry-assistant-empty-mark" />
                <h2>What should I look for?</h2>
                <p>
                  Review the attachments below. Files stay on this Mac until you send your message.
                </p>
              </div>
            ) : (
              <div className="cavalry-assistant-empty">
                <CavalryAssistantMark className="cavalry-assistant-empty-mark" />
                <h2>What’s on your mind?</h2>
                <p>Your money, plans, and everyday questions.</p>
                <button
                  className="btn"
                  onClick={() => {
                    void voice.cancel();
                    setAssistantSettingsOpen(true);
                  }}
                  type="button"
                >
                  <Icon name="tune" />
                  Preferences
                </button>
                <div className="cavalry-assistant-suggestions">
                  {suggestions.map((suggestion) => (
                    <button key={suggestion} onClick={() => submit(suggestion)} type="button">
                      <PrivateValue as="span">{suggestion}</PrivateValue>
                      <Icon name="north_east" />
                    </button>
                  ))}
                </div>
              </div>
            )}
            {pendingConfirmation && !pending ? (
              <section
                aria-label="Confirm Cavalry action"
                className="cavalry-assistant-confirmation"
              >
                <Icon name="fact_check" />
                <div>
                  <strong>
                    Review change
                    {pendingConfirmationCount > 1 ? ` · ${pendingConfirmationCount} remaining` : ''}
                  </strong>
                  <PrivateValue as="p">{pendingConfirmation.message}</PrivateValue>
                </div>
                <div className="cavalry-assistant-confirmation-actions">
                  <button className="btn" onClick={cancelPendingAction} type="button">
                    Cancel
                  </button>
                  <button className="btn btn-primary" onClick={confirmPendingAction} type="button">
                    Confirm
                  </button>
                </div>
              </section>
            ) : null}
            {pending && streamingText ? (
              <div className="cavalry-assistant-message assistant cavalry-assistant-streaming">
                <CavalryAssistantMark className="cavalry-assistant-message-avatar" working />
                <div className="cavalry-assistant-message-content">
                  <PrivateValue as="p">{streamingText}</PrivateValue>
                </div>
              </div>
            ) : null}
            {pending ? (
              <div className="cavalry-assistant-live-status" role="status">
                <span aria-hidden="true" className="cavalry-assistant-thinking-dots">
                  <i />
                  <i />
                  <i />
                </span>
                <PrivateValue as="span">
                  {streamingText ? 'Writing…' : liveStatus || 'Working…'}
                </PrivateValue>
              </div>
            ) : null}
          </div>

          <footer
            className="cavalry-assistant-composer-wrap"
            hidden={historyOpen || assistantSettingsOpen}
          >
            {draggingFiles ? (
              <div className="cavalry-assistant-drop-overlay">Drop files to attach them</div>
            ) : null}
            {saveWarning ? (
              <div className="cavalry-assistant-attachment-summary" role="status">
                {saveWarning}
              </div>
            ) : null}
            {fileError ? (
              <div className="cavalry-assistant-error" role="alert">
                <Icon name="error" />
                <PrivateValue>{fileError}</PrivateValue>
              </div>
            ) : null}
            {error ? (
              <div className="cavalry-assistant-error" role="alert">
                <Icon name="error" />
                <PrivateValue as="span">{error}</PrivateValue>
                {!provider.connected ? (
                  <button onClick={onOpenSettings} type="button">
                    Open settings
                  </button>
                ) : null}
              </div>
            ) : null}
            {attachments.length ? (
              <div className="cavalry-assistant-composer-images" aria-label="Files ready to send">
                {attachments.map((attachment, index) => (
                  <div
                    className={
                      attachment.kind === 'image'
                        ? 'cavalry-assistant-composer-image'
                        : 'cavalry-assistant-composer-file'
                    }
                    key={attachment.id}
                  >
                    {attachment.kind === 'image' ? (
                      <PrivateValue
                        as="img"
                        alt={attachment.name || `Image ${index + 1}`}
                        src={attachment.dataUrl}
                      />
                    ) : (
                      <AttachmentDetails
                        attachment={attachment}
                        description={attachmentSharingLabel(attachment, attachmentSettings)}
                      />
                    )}
                    <PrivateValue
                      as="button"
                      aria-label={`Remove ${attachment.name || `image ${index + 1}`}`}
                      disabled={pending || processingFiles}
                      onClick={() => removeFile(attachment.id)}
                      type="button"
                    >
                      <Icon name="close" />
                    </PrivateValue>
                  </div>
                ))}
              </div>
            ) : null}
            {processingFiles || attachments.length || attachmentNotice ? (
              <div className="cavalry-assistant-attachment-summary" role="status">
                <Icon name={processingFiles ? 'progress_activity' : 'upload_file'} />
                <PrivateValue as="span">
                  {processingFiles
                    ? 'Preparing files…'
                    : `${attachments.length}/${COMPANION_IMAGE_ATTACHMENT_MAX_COUNT} attached${attachmentNotice}`}
                </PrivateValue>
              </div>
            ) : null}
            {voice.statusMessage ? (
              <div className={`cavalry-assistant-voice-status ${voice.status}`} role="status">
                <Icon name={voice.isRecording ? 'graphic_eq' : 'mic'} />
                <PrivateValue as="span">
                  {voice.statusMessage} {voice.timerCopy}
                </PrivateValue>
                {voice.canOpenMicrophoneSettings ? (
                  <button onClick={voice.openMicrophoneSettings} type="button">
                    Open settings
                  </button>
                ) : null}
              </div>
            ) : null}
            <form
              className="cavalry-assistant-composer"
              onSubmit={(event) => {
                event.preventDefault();
                submit();
              }}
            >
              <input
                aria-label="Choose files"
                hidden
                multiple
                onChange={(event) => void addFiles(Array.from(event.target.files || []))}
                ref={fileInputRef}
                type="file"
              />
              <textarea
                aria-label="Message Cavalry"
                disabled={pending || processingFiles}
                onPaste={(event) => {
                  const files = filesFromTransfer(event.clipboardData);
                  if (files.length) {
                    event.preventDefault();
                    void addFiles(files);
                  }
                }}
                onChange={(event) => setComposer(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    submit();
                  }
                }}
                placeholder={
                  pendingClarification
                    ? 'Answer Cavalry’s question…'
                    : attachments.length
                      ? 'Ask about these files…'
                      : 'Ask or tell Cavalry what to do…'
                }
                ref={composerRef}
                rows="2"
                value={composer}
              />
              <div className="cavalry-assistant-composer-actions">
                <PrivateValue
                  as="button"
                  aria-label="Attach files"
                  className="btn btn-icon"
                  disabled={
                    pending ||
                    processingFiles ||
                    attachments.length >= COMPANION_IMAGE_ATTACHMENT_MAX_COUNT
                  }
                  onClick={() => fileInputRef.current?.click()}
                  title={`Attach up to ${COMPANION_IMAGE_ATTACHMENT_MAX_COUNT} files`}
                  type="button"
                >
                  <Icon name="upload_file" />
                </PrivateValue>
                <PrivateValue
                  as="button"
                  aria-label={voice.button.ariaLabel}
                  className={`btn btn-icon${voice.isRecording ? ' recording' : ''}`}
                  disabled={voice.button.disabled}
                  onClick={voice.toggle}
                  title={voice.button.title}
                  type="button"
                >
                  <Icon name={voice.button.icon} />
                </PrivateValue>
                {pending ? (
                  <button
                    aria-label="Stop Cavalry"
                    className="btn btn-icon"
                    onClick={cancel}
                    type="button"
                  >
                    <Icon name="stop" />
                  </button>
                ) : (
                  <button
                    aria-label="Send message"
                    className="btn btn-primary btn-icon"
                    disabled={
                      (!asText(composer) && !attachments.length) ||
                      processingFiles ||
                      voice.isBusy ||
                      voice.isRecording
                    }
                    type="submit"
                  >
                    <Icon name="arrow_upward" />
                  </button>
                )}
              </div>
            </form>
            {pendingClarification ? <small>Choose an option or type your answer.</small> : null}
          </footer>
        </aside>
      ) : null}
    </>
  );
}
