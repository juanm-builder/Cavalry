import React, { useEffect, useRef, useState } from 'react';
import { PrivateValue } from '../../shared/PrivateValue.jsx';
import { CavalryIcon } from '../../shared/CavalryIcon.jsx';

export const SETTINGS_SECTIONS = [
  {
    id: 'settings-general',
    label: 'Workbook',
    description: 'Name, rates and people',
    icon: 'tune'
  },
  {
    id: 'settings-appearance',
    label: 'Appearance',
    description: 'Theme and density',
    icon: 'palette'
  },
  {
    id: 'settings-advisor',
    label: 'Assistant',
    description: 'Connection and model',
    icon: 'auto_awesome'
  },
  {
    id: 'settings-account',
    label: 'Account & sync',
    description: 'iCloud and recovery',
    icon: 'cloud'
  },
  {
    id: 'settings-files',
    label: 'Files & Data',
    description: 'Imports and backups',
    icon: 'folder_open'
  }
];

export function SettingsSectionNav({ activeSection, onSelect }) {
  const list = useRef(null);
  const [orientation, setOrientation] = useState('vertical');
  useEffect(() => {
    const tabs = list.current;
    if (!tabs || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      setOrientation(getComputedStyle(tabs).display === 'flex' ? 'horizontal' : 'vertical');
    });
    observer.observe(tabs);
    return () => observer.disconnect();
  }, []);

  const moveSelection = (event, currentIndex) => {
    const keys = ['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    event.preventDefault();

    let nextIndex = currentIndex;
    if (event.key === 'Home') nextIndex = 0;
    if (event.key === 'End') nextIndex = SETTINGS_SECTIONS.length - 1;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % SETTINGS_SECTIONS.length;
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + SETTINGS_SECTIONS.length) % SETTINGS_SECTIONS.length;
    }

    onSelect(SETTINGS_SECTIONS[nextIndex].id);
    const tabs = event.currentTarget.parentElement?.querySelectorAll('[role="tab"]');
    tabs?.[nextIndex]?.focus();
  };

  return (
    <nav aria-label="Settings sections" className="settings-section-nav">
      <div aria-label="Settings sections" aria-orientation={orientation} ref={list} role="tablist">
        {SETTINGS_SECTIONS.map((section, index) => {
          const selected = activeSection === section.id;
          return (
            <PrivateValue
              as="button"
              aria-controls={section.id}
              aria-label={section.label}
              aria-selected={selected}
              className={selected ? 'active' : ''}
              id={'settings-tab-' + section.id}
              key={section.id}
              onClick={() => onSelect(section.id)}
              onKeyDown={(event) => moveSelection(event, index)}
              role="tab"
              tabIndex={selected ? 0 : -1}
              type="button"
            >
              <span className="settings-section-nav-icon">
                <CavalryIcon name={section.icon} />
              </span>
              <span className="settings-section-nav-copy">
                <PrivateValue as="strong">{section.label}</PrivateValue>
                <small>{section.description}</small>
              </span>
            </PrivateValue>
          );
        })}
      </div>
    </nav>
  );
}

export function SettingsTabPanel({ activeSection, children, id }) {
  return (
    <PrivateValue
      as="div"
      aria-labelledby={'settings-tab-' + id}
      className="settings-tab-panel"
      hidden={activeSection !== id}
      id={id}
      role="tabpanel"
      tabIndex="0"
    >
      {children}
    </PrivateValue>
  );
}
