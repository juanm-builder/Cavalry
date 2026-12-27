import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useAppearance } from '../app/AppearanceProvider.jsx';
import { CommandPalette } from './CommandPalette.jsx';
import { SidebarNavigation } from './SidebarNavigation.jsx';
import { WorkbookTopBar } from './WorkbookTopBar.jsx';

export function ApplicationFrame({
  workbook,
  activeRouteId,
  assistantOpen = false,
  save = {},
  cloud,
  onOpenCloudSettings,
  pendingDraftCount = 0,
  userInitials,
  userLabel,
  update,
  mainClassName = '',
  onNavigate,
  onAddTransaction,
  onAddAccount,
  onAskAssistant,
  onAskAdvisor,
  onOpenSetupGuide,
  setupProgress = null,
  children
}) {
  const { preferences, toggleNavigation } = useAppearance();
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const navigationCompact = preferences.navigation === 'compact';
  const mainClasses = ['app-main', mainClassName].filter(Boolean).join(' ');

  const mainRef = useRef(null);

  useLayoutEffect(() => {
    // Keep a previous page's scroll offset from hiding the new page heading.
    if (document.scrollingElement) document.scrollingElement.scrollTop = 0;
    mainRef.current.scrollTop = 0;
  }, [activeRouteId]);

  useEffect(() => {
    const handleKeyDown = (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (
          event.repeat ||
          event.isComposing ||
          document.querySelector('[aria-modal="true"]:not(.command-palette)')
        )
          return;
        setCommandPaletteOpen((current) => !current);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, []);

  return (
    <div className={`app-shell${navigationCompact ? ' navigation-compact' : ''}`}>
      <button className="skip-to-workbook" type="button" onClick={() => mainRef.current.focus()}>
        Skip to workbook
      </button>
      <SidebarNavigation
        activeRouteId={activeRouteId}
        compact={navigationCompact}
        onAddAccount={onAddAccount}
        onAddTransaction={onAddTransaction}
        onNavigate={onNavigate}
        pendingDraftCount={pendingDraftCount}
        userInitials={userInitials}
        userLabel={userLabel}
        update={update}
        workbookName={workbook?.name}
      />
      <div className="content-shell">
        <WorkbookTopBar
          assistantOpen={assistantOpen}
          navigationCompact={navigationCompact}
          onAskAssistant={onAskAssistant}
          onAskAdvisor={onAskAdvisor}
          onOpenCommandPalette={() => setCommandPaletteOpen(true)}
          onOpenSetupGuide={onOpenSetupGuide}
          onToggleNavigation={toggleNavigation}
          save={save}
          cloud={cloud}
          onOpenCloudSettings={onOpenCloudSettings}
          setupProgress={setupProgress}
          workbook={workbook}
        />
        <main aria-label="Workbook content" className={mainClasses} ref={mainRef} tabIndex={-1}>
          {children}
        </main>
      </div>
      {commandPaletteOpen ? (
        <CommandPalette
          activeRouteId={activeRouteId}
          onAddAccount={onAddAccount}
          onAddTransaction={onAddTransaction}
          onAskAssistant={
            assistantOpen
              ? () => document.querySelector('.cavalry-assistant-composer textarea')?.focus()
              : onAskAssistant
          }
          onAskAdvisor={onAskAdvisor}
          onClose={() => setCommandPaletteOpen(false)}
          onNavigate={onNavigate}
          onOpenSetupGuide={onOpenSetupGuide}
        />
      ) : null}
    </div>
  );
}
