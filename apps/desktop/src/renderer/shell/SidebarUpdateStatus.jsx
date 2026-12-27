import React from 'react';

import { CavalryIcon } from '../shared/CavalryIcon.jsx';

const HIDDEN_STATUSES = new Set(['disabled', 'idle', 'checking', 'up-to-date']);

function versionSuffix(version) {
  return version ? ` ${version}` : '';
}

function getPresentation(state, update) {
  const version = String(state.version || '').trim();
  const percent = Number.isFinite(state.percent)
    ? Math.min(100, Math.max(0, Math.round(state.percent)))
    : null;

  if (state.status === 'available') {
    return {
      action: update.downloadUpdate,
      actionLabel: `Download Cavalry update${versionSuffix(version)}`,
      detail: version ? `Version ${version}` : 'Ready to download',
      icon: 'download',
      title: 'Update available'
    };
  }
  if (state.status === 'downloading') {
    return {
      detail: version ? `Version ${version}` : 'Downloading in the background',
      icon: 'downloading',
      percent,
      title: 'Downloading update'
    };
  }
  if (state.status === 'installing') {
    return {
      detail: version ? `Version ${version}` : 'Cavalry will restart shortly',
      icon: 'autorenew',
      title: 'Installing update',
      percent: null
    };
  }
  if (state.status === 'error' && state.kind === 'install') {
    return {
      action: update.restartAndInstall,
      actionLabel: `Retry installing Cavalry update${versionSuffix(version)}`,
      icon: 'sync_problem'
    };
  }
  if (state.status === 'ready') {
    return {
      action: update.restartAndInstall,
      actionLabel: `Restart Cavalry to install update${versionSuffix(version)}`,
      detail: version ? `Version ${version} is ready` : 'Ready to install',
      icon: 'restart_alt',
      title: 'Restart to update'
    };
  }
  if (state.status === 'error' && state.kind === 'download') {
    return {
      action: update.downloadUpdate,
      actionLabel: `Retry downloading Cavalry update${versionSuffix(version)}`,
      detail: 'Check your connection and retry',
      icon: 'sync_problem',
      title: 'Download paused'
    };
  }
  return null;
}

export function isSidebarUpdateVisible(state = {}) {
  const status = String(state.status || 'disabled');
  if (HIDDEN_STATUSES.has(status)) return false;
  return (
    status !== 'error' || ['download', 'install'].includes(String(state.kind || '').toLowerCase())
  );
}

export function SidebarUpdateStatus({ update = {} }) {
  const state = update.state || {};
  if (!isSidebarUpdateVisible(state)) return null;
  const presentation = getPresentation(state, update);
  if (!presentation) return null;

  if (state.status === 'downloading' || state.status === 'installing') {
    return (
      <span
        aria-hidden="true"
        className={`rail-update-indicator ${state.status}`}
        title={
          presentation.percent == null
            ? presentation.title
            : `${presentation.title}, ${presentation.percent}%`
        }
      >
        <CavalryIcon name={presentation.icon} />
      </span>
    );
  }

  return (
    <button
      aria-label={presentation.actionLabel}
      aria-description={state.description || undefined}
      className={`btn btn-icon rail-update-button ${state.status}`}
      disabled={typeof presentation.action !== 'function'}
      onClick={() => void presentation.action?.()}
      title={
        state.description
          ? `${presentation.actionLabel}\n\n${state.description}`
          : presentation.actionLabel
      }
      type="button"
    >
      <CavalryIcon name={presentation.icon} />
    </button>
  );
}

export function SidebarUpdateProgress({ update = {} }) {
  const state = update.state || {};
  if (state.status !== 'downloading' && state.status !== 'installing') return null;
  const presentation = getPresentation(state, update);
  const action = state.status === 'installing' ? 'Installing' : 'Downloading';
  const label = `${action} Cavalry update${versionSuffix(state.version)}`;

  return (
    <section aria-label="Software update" className="rail-update-progress-card">
      <div className="rail-update-progress-copy">
        <CavalryIcon name={presentation.icon} />
        <span>
          <strong>{presentation.title}</strong>
          <small>{presentation.detail}</small>
        </span>
        {presentation.percent != null && <b aria-hidden="true">{presentation.percent}%</b>}
      </div>
      {presentation.percent == null ? (
        <progress
          aria-label={label}
          className="rail-update-progress"
          style={{ width: '100%', accentColor: 'var(--info)' }}
        />
      ) : (
        <div
          aria-label={label}
          aria-valuemax="100"
          aria-valuemin="0"
          aria-valuenow={presentation.percent}
          aria-valuetext={`${presentation.percent}% downloaded`}
          className="rail-update-progress"
          role="progressbar"
        >
          <span style={{ width: `${presentation.percent}%` }} />
        </div>
      )}
    </section>
  );
}
