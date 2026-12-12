// React 19 callback ref. The stack also covers dialogs mounted through a portal,
// such as creating a category inside a transaction editor.
const openDialogs = [];
const controls = [
  'button',
  'a[href]',
  'input:not([type="hidden"])',
  'select',
  'textarea',
  'summary',
  '[tabindex]',
  '[contenteditable="true"]'
].join(',');

function tabStops(dialog) {
  return Array.from(dialog.querySelectorAll(controls)).filter((node) => {
    if (node.tabIndex < 0 || node.matches(':disabled') || node.closest('[hidden], [inert]')) {
      return false;
    }
    return node.checkVisibility
      ? node.checkVisibility({ visibilityProperty: true })
      : getComputedStyle(node).display !== 'none';
  });
}

export function manageDialogFocus(dialog) {
  const owner = dialog.ownerDocument;
  const previous = owner.activeElement;
  openDialogs.push(dialog);
  dialog.tabIndex = -1;
  if (!dialog.contains(previous)) {
    const initial = dialog.querySelector('[data-initial-focus]:not(:disabled)');
    (initial || dialog).focus({ preventScroll: true });
  }

  const wrapTab = (event) => {
    if (event.key !== 'Tab' || event.defaultPrevented || openDialogs.at(-1) !== dialog) return;
    const stops = tabStops(dialog);
    const current = owner.activeElement;
    const first = stops[0];
    const last = stops.at(-1);
    if (!stops.length || !stops.includes(current) || current === (event.shiftKey ? first : last)) {
      event.preventDefault();
      const destination = event.shiftKey ? last : first;
      (destination || dialog).focus();
    }
  };

  owner.addEventListener('keydown', wrapTab);
  return () => {
    owner.removeEventListener('keydown', wrapTab);
    const wasTop = openDialogs.at(-1) === dialog;
    const index = openDialogs.lastIndexOf(dialog);
    if (index !== -1) openDialogs.splice(index, 1);
    // A command can deliberately hand focus to an existing panel.
    const restore = dialog.contains(owner.activeElement) || owner.activeElement === owner.body;
    if (wasTop && restore && previous?.isConnected && !dialog.contains(previous)) {
      previous.focus({ preventScroll: true });
    }
  };
}
