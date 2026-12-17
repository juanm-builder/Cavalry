import { PrivateValue } from '../../shared/PrivateValue.jsx';
import React, { useState } from 'react';

import { CavalryIcon } from '../../shared/CavalryIcon.jsx';
import { useActionBindings } from '../../shared/action-binding.jsx';
import { readAccountProfile, writeAccountProfile } from './account-preferences.js';
import { CloudLibrarySurface, cloudLibraryCounts } from './CloudLibrarySurface.jsx';
import { AppleAccountChooser } from './AppleAccountChooser.jsx';
import { WorkbookRecoveryCard } from './WorkbookRecoveryCard.jsx';

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function asString(value) {
  return String(value == null ? '' : value).trim();
}

function formPayload(form) {
  const payload = {};
  if (!(form && typeof FormData === 'function')) return payload;
  new FormData(form).forEach((value, key) => {
    if (!(key in payload) && typeof value === 'string') payload[key] = value;
  });
  return payload;
}

function Icon({ name, className = '' }) {
  return <CavalryIcon className={className} name={name} />;
}

function StatusPill({ children, icon, tone = 'neutral' }) {
  return (
    <PrivateValue as="span" className={`settings-status-pill ${tone}`}>
      {icon ? <Icon name={icon} /> : null}
      {children}
    </PrivateValue>
  );
}

function SettingsFeedback({ feedback = {} }) {
  if (!(feedback.error || feedback.notice)) return null;
  return (
    <div className="settings-feedback">
      {feedback.error ? (
        <div className="settings-feedback-message bad" role="alert">
          <Icon name="error" />
          <PrivateValue as="span">{feedback.error}</PrivateValue>
        </div>
      ) : null}
      {feedback.notice ? (
        <div className="settings-feedback-message good" role="status">
          <Icon name="check_circle" />
          <PrivateValue as="span">{feedback.notice}</PrivateValue>
        </div>
      ) : null}
    </div>
  );
}

function SettingsCard({ children, className = '', headingId, icon, title, trailing }) {
  return (
    <PrivateValue
      as="section"
      aria-labelledby={headingId}
      className={['settings-card', className].filter(Boolean).join(' ')}
    >
      <header className="settings-card-header">
        <div className="settings-card-heading">
          {icon ? (
            <span className="settings-card-icon">
              <Icon name={icon} />
            </span>
          ) : null}
          <PrivateValue as="h3" id={headingId}>
            {title}
          </PrivateValue>
        </div>
        {trailing ? (
          <PrivateValue as="div" className="settings-card-trailing">
            {trailing}
          </PrivateValue>
        ) : null}
      </header>
      {children}
    </PrivateValue>
  );
}

function formatCloudTimestamp(value) {
  const source = asString(value);
  if (!source) return '';
  const date = new Date(source);
  if (Number.isNaN(date.getTime())) return source;
  return date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  });
}

function LocalProfile() {
  let storage = null;
  try {
    storage = typeof window !== 'undefined' ? window.localStorage : null;
  } catch (_error) {
    // A blocked storage getter must not prevent the account settings from opening.
  }
  const [profile, setProfile] = useState(() => readAccountProfile(storage));
  const [profileNotice, setProfileNotice] = useState(null);

  const saveProfile = (event) => {
    event.preventDefault();
    const saved = writeAccountProfile(storage, formPayload(event.currentTarget));
    const stored = readAccountProfile(storage);
    if (!storage || saved.name !== stored.name || saved.email !== stored.email) {
      setProfileNotice({
        role: 'alert',
        message: 'Couldn’t save this profile on this Mac. Your edits are still here.'
      });
      return;
    }
    setProfile(saved);
    setProfileNotice({ role: 'status', message: 'Profile saved on this Mac.' });
  };

  return (
    <SettingsCard
      headingId="settings-account-profile-heading"
      icon="account_circle"
      title="Local profile"
      trailing={
        <StatusPill icon="lock" tone="good">
          Stored on this Mac
        </StatusPill>
      }
    >
      <p>
        This profile is stored on this Mac. It does not change the Apple Account used for syncing.
      </p>
      <form
        className="settings-account-form"
        id="account-profile-form"
        onChange={() => setProfileNotice(null)}
        onSubmit={saveProfile}
      >
        <div className="field">
          <label htmlFor="settings-account-name">Name</label>
          <input
            defaultValue={profile.name}
            id="settings-account-name"
            key={`name-${profile.name}`}
            maxLength={80}
            name="name"
            placeholder="How Cavalry should greet you"
            type="text"
          />
        </div>
        <div className="field">
          <label htmlFor="settings-account-email">
            Email <span className="field-optional">Optional</span>
          </label>
          <input
            defaultValue={profile.email}
            id="settings-account-email"
            inputMode="email"
            key={`email-${profile.email}`}
            maxLength={120}
            name="email"
            placeholder="you@example.com"
            type="text"
          />
        </div>
        <button className="btn btn-primary settings-account-save" type="submit">
          <Icon name="save" />
          Save Profile
        </button>
      </form>
      {profileNotice ? (
        <PrivateValue as="div" className="settings-inline-message" role={profileNotice.role}>
          <Icon name={profileNotice.role === 'alert' ? 'error' : 'check_circle'} />
          {profileNotice.message}
        </PrivateValue>
      ) : null}
    </SettingsCard>
  );
}

function ICloudConnection({ cloud }) {
  const actions = useActionBindings();
  const [chooserOpen, setChooserOpen] = useState(false);
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [copyNotice, setCopyNotice] = useState('');
  const signedIn = cloud.status === 'signed_in';
  const paused = cloud.syncPaused === true || cloud.status === 'disconnected';
  const accountSource = cloud.accountSource === 'browser' ? 'browser' : 'system';
  const testLibrary = cloud.cloudEnvironment === 'Development';
  const accountReference = asString(asObject(cloud.user).id)
    .replace(/^_/, '')
    .slice(-12)
    .toUpperCase();
  const checking = cloud.status === 'initializing' || cloud.status === 'signing_in';
  const pending = !!asString(cloud.pendingOperation);
  const hasAccount = !!accountReference;
  const copyReference = async () => {
    try {
      await navigator.clipboard.writeText(accountReference);
      setCopyNotice('Account reference copied.');
    } catch (_error) {
      setCopyNotice('Couldn’t copy. Select the reference to copy it.');
    }
  };
  const signOut = async () => {
    const result = await actions.dispatch('sign-out-icloud');
    if (result?.ok) setConfirmSignOut(false);
  };

  return (
    <div className="settings-cloud-account">
      <div className="settings-cloud-account-identity">
        <span className="settings-cloud-account-avatar" aria-hidden="true">
          <Icon name={checking ? 'progress_activity' : 'cloud'} />
        </span>
        <div className="settings-cloud-account-copy">
          <strong>
            {checking
              ? cloud.status === 'signing_in'
                ? 'Waiting for browser sign-in'
                : 'Checking iCloud'
              : accountSource === 'browser'
                ? 'Apple Account selected in browser'
                : 'This Mac’s iCloud account'}
          </strong>
          <p>
            {accountSource === 'browser'
              ? 'Cavalry uses the account you choose.'
              : 'Cavalry uses the Apple Account in System Settings.'}
          </p>
          <p className="settings-cloud-account-library-kind">
            {testLibrary ? 'Test iCloud library' : 'Private iCloud library'}
          </p>
        </div>
      </div>
      {testLibrary ? (
        <p className="settings-cloud-account-notice" role="status">
          This development build uses a separate test library. Use the released Mac app and
          TestFlight app to see the same workbooks and account reference.
        </p>
      ) : null}
      {hasAccount ? (
        <div className="settings-cloud-account-reference">
          <span>Account reference</span>
          <div className="settings-cloud-account-reference-value">
            <PrivateValue as="strong">{accountReference}</PrivateValue>
            <button
              aria-label="Copy account reference"
              className="btn btn-icon"
              onClick={copyReference}
              title="Copy account reference"
              type="button"
            >
              <Icon name="content_copy" />
            </button>
          </div>
          {copyNotice ? (
            <PrivateValue as="span" className="settings-cloud-account-notice" role="status">
              {copyNotice}
            </PrivateValue>
          ) : null}
        </div>
      ) : null}
      <div className="settings-cloud-account-actions">
        <button
          className="btn btn-primary"
          disabled={pending || checking}
          onClick={() => setChooserOpen(true)}
          type="button"
        >
          {hasAccount || paused ? 'Change account…' : 'Choose an Apple Account…'}
        </button>
        {signedIn || paused ? (
          <button
            className="btn"
            disabled={pending || checking}
            type="button"
            {...actions.action(paused ? 'resume-icloud-sync' : 'pause-icloud-sync')}
          >
            <Icon name={paused ? 'play_arrow' : 'pause_circle'} />
            {paused ? 'Resume syncing' : 'Pause syncing'}
          </button>
        ) : null}
        {hasAccount ? (
          <button
            aria-expanded={confirmSignOut}
            className="btn settings-cloud-sign-out"
            disabled={pending || checking}
            onClick={() => setConfirmSignOut(true)}
            type="button"
          >
            Sign out
          </button>
        ) : null}
      </div>
      {paused ? (
        <p className="settings-cloud-account-notice" role="status">
          Syncing is paused. Resuming uses the same account. Choose Change account to use a
          different one.
        </p>
      ) : null}
      {confirmSignOut ? (
        <div
          className="settings-cloud-confirmation"
          role="group"
          aria-label="Sign out of Cavalry iCloud"
        >
          <span>
            Sign out of this iCloud connection in Cavalry? Saved copies on this Mac and in iCloud
            will be kept. Your Mac’s Apple Account will stay signed in.
          </span>
          <button
            className="btn"
            disabled={pending || checking}
            onClick={() => void signOut()}
            type="button"
          >
            Confirm sign out
          </button>
          <button
            className="btn"
            disabled={pending}
            onClick={() => setConfirmSignOut(false)}
            type="button"
          >
            Cancel
          </button>
        </div>
      ) : null}
      {chooserOpen ? (
        <AppleAccountChooser
          accountSource={accountSource}
          browserSignInAvailable={cloud.browserSignInAvailable === true}
          browserSignInUnavailableReason={asString(cloud.browserSignInUnavailableReason)}
          onChoose={(source) => actions.dispatch('select-icloud-account', { source })}
          onCancelSignIn={() => actions.dispatch('cancel-icloud-sign-in')}
          onClose={() => setChooserOpen(false)}
          pending={pending}
        />
      ) : null}
    </div>
  );
}

function CloudSyncError({ cloud, workbook, scope = 'global' }) {
  const actions = useActionBindings();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const error = asString(cloud.error);
  if (!error) return null;

  const failedOperation = asString(cloud.failedOperation);
  const errorOperation = asString(cloud.errorOperation);
  const errorWorkbookId = asString(cloud.errorWorkbookId || cloud.failedWorkbookId);
  const currentWorkbookId = asString(asObject(cloud.current).workbookId);
  const retryScope = failedOperation || errorOperation;
  const currentOperations = ['upload', 'keep-local', 'reconcile', 'conflict'];
  const libraryOperations = ['delete', 'open'];
  const errorSurface = currentOperations.includes(retryScope)
    ? 'current'
    : libraryOperations.includes(retryScope)
      ? 'library'
      : 'global';
  if (scope !== errorSurface) return null;

  const appliesToCurrentWorkbook =
    currentOperations.includes(retryScope) &&
    (!errorWorkbookId || errorWorkbookId === currentWorkbookId);
  const retryAction =
    retryScope === 'sync-state'
      ? 'retry-cloud-sync-state'
      : appliesToCurrentWorkbook && retryScope === 'upload'
        ? 'upload-current-workbook'
        : appliesToCurrentWorkbook && retryScope === 'keep-local'
          ? 'keep-local-cloud-workbook'
          : retryScope === 'delete' && errorWorkbookId
            ? 'delete-cloud-workbook'
            : retryScope === 'open' && errorWorkbookId
              ? 'open-cloud-workbook'
              : 'refresh-cloud-workbooks';
  const retryPayload =
    libraryOperations.includes(retryScope) && errorWorkbookId
      ? { workbookId: errorWorkbookId }
      : {};
  const retryLabel =
    retryScope === 'sync-state'
      ? 'Retry'
      : appliesToCurrentWorkbook && retryScope === 'upload'
        ? 'Retry Sync'
        : appliesToCurrentWorkbook && retryScope === 'keep-local'
          ? 'Retry'
          : retryScope === 'delete'
            ? 'Retry Delete'
            : retryScope === 'open'
              ? 'Retry Open'
              : 'Check Again';
  const details = asString(cloud.errorDetails);
  const errorCode = asString(cloud.errorCode);
  const pending = !!asString(cloud.pendingOperation);
  const workbookName = asString(workbook.name) || 'This workbook';

  return (
    <div className="settings-cloud-error">
      <span className="settings-cloud-error-icon" aria-hidden="true">
        <Icon name="error" />
      </span>
      <div className="settings-cloud-error-copy" role="alert">
        <PrivateValue as="strong">{error}</PrivateValue>
        <PrivateValue as="p">
          {appliesToCurrentWorkbook
            ? `${workbookName} is still saved on this Mac.`
            : 'Your local files are unchanged.'}
        </PrivateValue>
        {detailsOpen ? (
          <PrivateValue as="div" className="settings-cloud-error-details" role="note">
            {details || `Technical code: ${errorCode || 'cloud_request_failed'}.`}
          </PrivateValue>
        ) : null}
      </div>
      <div className="settings-cloud-error-actions">
        <PrivateValue
          as="button"
          className="btn btn-primary"
          disabled={pending}
          type="button"
          {...actions.action(retryAction, retryPayload)}
        >
          <Icon name="refresh" />
          {retryLabel}
        </PrivateValue>
        <PrivateValue
          as="button"
          className="btn"
          onClick={() => setDetailsOpen((open) => !open)}
          type="button"
        >
          <Icon name="info" />
          {detailsOpen ? 'Hide Details' : 'View Details'}
        </PrivateValue>
      </div>
    </div>
  );
}

function CurrentWorkbookCard({ cloud, workbook, localSave = {} }) {
  const actions = useActionBindings();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const current = asObject(cloud.current);
  const currentWorkbookId = asString(current.workbookId || workbook.id);
  const workbookName = asString(workbook.name) || 'Current workbook';
  const linked = current.linked === true;
  const conflictNotice = asObject(current.conflictNotice);
  const legacyConflict =
    current.conflict === true ||
    asString(current.status) === 'conflict' ||
    !!asString(conflictNotice.id);
  const currentStatus = asString(current.status);
  const uploading = currentStatus === 'uploading';
  const queued = ['pending', 'waiting'].includes(currentStatus);
  const retrying = currentStatus === 'retrying';
  const remoteDeleted = current.remoteDeleted === true;
  const syncBlocked = current.syncBlocked === true || asString(current.status) === 'attention';
  const autoSyncEnabled = current.autoSyncEnabled !== false;
  const pendingOperation = asString(cloud.pendingOperation);
  const connected = cloud.status === 'signed_in' && cloud.syncPaused !== true;
  const pending = !!pendingOperation || !connected;
  const localStatus = asString(localSave.status);
  const locallySaved = localStatus === 'saved';
  const locallyPending = ['saving', 'dirty'].includes(localStatus);
  const localChangesWaiting = linked && autoSyncEnabled && locallyPending;
  const localLabel = locallySaved
    ? 'Saved on this Mac'
    : localStatus === 'saving'
      ? 'Saving on this Mac…'
      : localStatus === 'dirty'
        ? 'Changes waiting to save'
        : localStatus === 'error'
          ? 'Couldn’t save on this Mac'
          : localStatus === 'cache'
            ? 'Saved to browser cache'
            : 'Local save not yet confirmed';
  const cloudUpdatedAt = formatCloudTimestamp(current.cloudUpdatedAt);
  const currentCloudItem = asArray(cloud.workbooks).find(
    (item) => asString(item?.id || item?.workbookId) === currentWorkbookId
  );
  const cloudCopyAvailable = !!currentCloudItem;

  const status = remoteDeleted
    ? { label: 'Removed from iCloud', tone: 'warn', icon: 'cloud_off' }
    : !connected
      ? { label: 'On this Mac', tone: 'neutral', icon: 'computer' }
      : legacyConflict || syncBlocked
        ? { label: 'Needs attention', tone: 'warn', icon: 'sync_problem' }
        : retrying
          ? { label: 'Retrying', tone: 'info', icon: 'sync' }
          : uploading
            ? { label: 'Syncing', tone: 'info', icon: 'cloud_upload' }
            : queued || localChangesWaiting
              ? { label: 'Waiting', tone: 'info', icon: 'cloud_upload' }
              : linked && autoSyncEnabled
                ? { label: 'Synced', tone: 'good', icon: 'cloud_done' }
                : linked
                  ? { label: 'iCloud paused', tone: 'neutral', icon: 'pause_circle' }
                  : { label: 'On this Mac', tone: 'neutral', icon: 'computer' };
  const detail = remoteDeleted
    ? 'Mac copy is safe'
    : legacyConflict
      ? 'Previous sync needs recovery.'
      : syncBlocked
        ? 'Sync needs attention'
        : retrying
          ? 'Waiting for iCloud'
          : uploading
            ? 'Saving to iCloud'
            : localChangesWaiting
              ? 'Waiting for local save'
              : queued
                ? 'Waiting for iCloud'
                : linked && cloudUpdatedAt
                  ? `Updated ${cloudUpdatedAt}`
                  : linked
                    ? 'Available on your Apple devices'
                    : 'Not in iCloud';

  const runConfirmedAction = async () => {
    const result =
      confirmation === 'delete'
        ? await actions.dispatch('delete-cloud-workbook', { workbookId: currentWorkbookId })
        : confirmation === 'icloud'
          ? await actions.dispatch('open-cloud-workbook', { workbookId: currentWorkbookId })
          : confirmation === 'mac'
            ? await actions.dispatch('keep-local-cloud-workbook')
            : null;
    if (result && result.ok) setConfirmation('');
  };

  return (
    <section
      aria-label="Current workbook"
      className={`settings-cloud-current${legacyConflict ? ' has-conflict' : ''}`}
    >
      <span
        className={`settings-cloud-current-icon${linked && !legacyConflict ? ' is-linked' : ''}`}
        aria-hidden="true"
      >
        <Icon name={status.icon} />
      </span>
      <div className="settings-cloud-current-copy">
        <span className="settings-cloud-current-title">
          <PrivateValue as="strong">{workbookName}</PrivateValue>
          <StatusPill tone={status.tone}>{status.label}</StatusPill>
        </span>
        <PrivateValue as="small">{detail}</PrivateValue>
      </div>
      <div aria-label="Workbook save status" className="settings-workbook-save-status">
        <div className={locallySaved ? 'is-saved' : localStatus === 'error' ? 'has-error' : ''}>
          <Icon name={locallySaved ? 'check_circle' : localStatus === 'error' ? 'error' : 'save'} />
          <span>{localLabel}</span>
          {localSave.lastSavedAt && !locallyPending && localStatus !== 'error' ? (
            <time dateTime={localSave.lastSavedAt}>
              {formatCloudTimestamp(localSave.lastSavedAt)}
            </time>
          ) : null}
        </div>
        <div
          className={
            linked &&
            connected &&
            locallySaved &&
            !legacyConflict &&
            !syncBlocked &&
            !queued &&
            !uploading &&
            !retrying &&
            !remoteDeleted
              ? 'is-saved'
              : ''
          }
        >
          <Icon name="cloud" />
          <span>
            {!connected
              ? cloud.syncPaused || cloud.status === 'disconnected'
                ? 'iCloud syncing paused'
                : 'iCloud not connected'
              : remoteDeleted
                ? 'Removed from iCloud'
                : legacyConflict || syncBlocked
                  ? 'iCloud needs attention'
                  : uploading
                    ? 'Saving to iCloud…'
                    : retrying
                      ? 'Retrying iCloud save'
                      : queued
                        ? 'Waiting to save to iCloud'
                        : locallyPending
                          ? 'Waiting for local save'
                          : linked
                            ? locallySaved
                              ? 'Saved to iCloud'
                              : 'iCloud copy available'
                            : 'Not saved to iCloud'}
          </span>
          {cloudUpdatedAt ? <time dateTime={current.cloudUpdatedAt}>{cloudUpdatedAt}</time> : null}
        </div>
      </div>
      <div className="settings-cloud-current-actions">
        <button
          className="btn settings-cloud-current-action"
          type="button"
          {...actions.action('choose-autosave-file')}
        >
          <Icon name="download" />
          Save Local Copy
        </button>
        {legacyConflict ? (
          <PrivateValue
            as="button"
            aria-expanded={detailsOpen}
            className="btn btn-primary settings-cloud-current-action"
            onClick={() => setDetailsOpen((open) => !open)}
            type="button"
          >
            <Icon name="info" />
            {detailsOpen ? 'Hide Details' : 'View Details'}
          </PrivateValue>
        ) : (
          <PrivateValue
            as="button"
            aria-busy={pendingOperation === 'upload'}
            className="btn btn-primary settings-cloud-current-action"
            disabled={pending}
            type="button"
            {...actions.action('upload-current-workbook')}
          >
            <Icon name={linked ? 'sync' : 'cloud_upload'} />
            {pendingOperation === 'upload' ? 'Syncing…' : linked ? 'Sync Now' : 'Add to iCloud'}
          </PrivateValue>
        )}
        {linked && !legacyConflict ? (
          <PrivateValue
            as="button"
            aria-expanded={confirmation === 'delete'}
            aria-label={`Remove ${workbookName} from iCloud`}
            className="btn settings-cloud-remove"
            disabled={pending}
            onClick={() => setConfirmation('delete')}
            type="button"
          >
            <Icon name="delete_outline" />
            Remove
          </PrivateValue>
        ) : null}
      </div>

      <div className="settings-cloud-autosave">
        <div>
          <strong>Autosave with iCloud</strong>
          <PrivateValue as="small">
            {remoteDeleted
              ? 'Add to iCloud to resume'
              : syncBlocked
                ? 'Sync needs attention'
                : autoSyncEnabled
                  ? connected
                    ? 'Changes sync automatically'
                    : 'Resume this account’s connection to sync'
                  : 'Manual sync only'}
          </PrivateValue>
        </div>
        <label className="settings-cloud-switch">
          <span className="sr-only">Autosave with iCloud</span>
          <input
            aria-label="Autosave with iCloud"
            checked={autoSyncEnabled}
            disabled={pending || remoteDeleted}
            type="checkbox"
            {...actions.change('set-cloud-autosave')}
          />
          <span aria-hidden="true" />
        </label>
      </div>

      {detailsOpen && legacyConflict ? (
        <div className="settings-cloud-legacy-recovery" role="note">
          <div>
            <strong>Legacy sync recovery</strong>
            <PrivateValue as="small">
              {asString(conflictNotice.summary) ||
                'Choose the copy to keep. Your Mac file stays safe.'}
            </PrivateValue>
          </div>
          <div>
            {cloudCopyAvailable ? (
              <button
                className="btn"
                disabled={pending}
                onClick={() => setConfirmation('icloud')}
                type="button"
              >
                <Icon name="download" />
                Use iCloud Copy
              </button>
            ) : null}
            <PrivateValue
              as="button"
              className="btn btn-primary"
              disabled={pending}
              onClick={() => setConfirmation('mac')}
              type="button"
            >
              <Icon name="cloud_upload" />
              {cloudCopyAvailable ? 'Use Mac Copy' : 'Add Mac Copy'}
            </PrivateValue>
          </div>
        </div>
      ) : null}

      {confirmation ? (
        <div
          className="settings-cloud-confirmation"
          role="group"
          aria-label="Confirm iCloud action"
        >
          <PrivateValue as="span">
            {confirmation === 'delete'
              ? 'Remove the iCloud copy? The Mac file stays.'
              : confirmation === 'icloud'
                ? 'Open the iCloud copy? The Mac file stays.'
                : cloudCopyAvailable
                  ? 'Replace the iCloud copy with this Mac copy?'
                  : 'Add this Mac copy to iCloud?'}
          </PrivateValue>
          <PrivateValue
            as="button"
            className={`btn ${confirmation === 'delete' ? 'btn-danger' : 'btn-primary'}`}
            disabled={pending}
            onClick={() => void runConfirmedAction()}
            type="button"
          >
            {confirmation === 'delete'
              ? 'Confirm Remove'
              : confirmation === 'icloud'
                ? 'Confirm Use iCloud Copy'
                : cloudCopyAvailable
                  ? 'Confirm Use Mac Copy'
                  : 'Confirm Add to iCloud'}
          </PrivateValue>
          <button
            className="btn"
            disabled={pending}
            onClick={() => setConfirmation('')}
            type="button"
          >
            Cancel
          </button>
        </div>
      ) : null}
    </section>
  );
}

function ICloudWorkspace({ cloud, signedIn, workbook, localSave }) {
  const counts = cloudLibraryCounts(cloud.workbooks);
  const checking = cloud.status === 'initializing';
  const connected = cloud.status === 'signed_in';
  const paused = cloud.syncPaused === true || cloud.status === 'disconnected';
  const needsAttention = connected && !!asString(cloud.error);
  const headerLabel = checking
    ? 'Checking'
    : paused
      ? 'Syncing paused'
      : needsAttention
        ? 'Needs attention'
        : connected
          ? counts.queued
            ? 'Syncing'
            : 'Connected'
          : cloud.status === 'unavailable'
            ? 'Unavailable'
            : cloud.status === 'disconnected'
              ? 'Disconnected'
              : 'Sign in needed';

  return (
    <SettingsCard
      className="settings-cloud-workspace"
      headingId="settings-account-cloud-heading"
      icon="cloud_sync"
      title="iCloud library"
      trailing={
        <StatusPill
          icon={
            checking
              ? 'progress_activity'
              : needsAttention
                ? 'sync_problem'
                : connected
                  ? 'cloud_done'
                  : 'cloud_off'
          }
          tone={connected && !needsAttention ? (counts.queued ? 'info' : 'good') : 'warn'}
        >
          {headerLabel}
        </StatusPill>
      }
    >
      <ICloudConnection cloud={cloud} />
      <CloudSyncError cloud={cloud} scope="global" workbook={workbook} />
      {signedIn ? (
        <CloudLibrarySurface
          cloud={cloud}
          currentWorkbookAction={
            <CurrentWorkbookCard cloud={cloud} localSave={localSave} workbook={workbook} />
          }
          currentWorkbookError={
            <CloudSyncError cloud={cloud} scope="current" workbook={workbook} />
          }
          libraryError={<CloudSyncError cloud={cloud} scope="library" workbook={workbook} />}
        />
      ) : (
        <CurrentWorkbookCard cloud={cloud} localSave={localSave} workbook={workbook} />
      )}
    </SettingsCard>
  );
}

export function CloudAccountPanel({
  cloud: rawCloud,
  feedback,
  workbook = {},
  localSave = {},
  recovery = {}
}) {
  const cloud = asObject(rawCloud);
  const signedIn = cloud.status === 'signed_in' && !!asString(asObject(cloud.user).id);
  const cloudFeedback = { notice: asString(cloud.notice) };

  return (
    <div className="settings-content-stack">
      <SettingsFeedback feedback={feedback} />
      <SettingsFeedback feedback={cloudFeedback} />
      <header className="settings-account-intro">
        <h2>Account &amp; sync</h2>
        <p>Choose where your workbooks sync.</p>
      </header>
      <ICloudWorkspace
        cloud={cloud}
        localSave={localSave}
        signedIn={signedIn}
        workbook={workbook}
      />
      <WorkbookRecoveryCard recovery={recovery} />
      <LocalProfile />
    </div>
  );
}
