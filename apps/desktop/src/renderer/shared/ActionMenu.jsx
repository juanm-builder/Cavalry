import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

// Keep the native summary and disclosure behavior. Only an open menu needs
// document listeners, including in WebKit where clicking may not move focus.
export function ActionMenu({ className, children }) {
  const menuRef = useRef(null);
  const [open, setOpen] = useState(false);

  function closeAndFocus() {
    const details = menuRef.current;
    if (!details?.open) return;
    details.open = false;
    details.querySelector('summary')?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    const popover = menu.querySelector('.action-menu-popover');
    if (!popover) return;
    const frame = menu.closest('.app-shell');
    const rail = frame?.querySelector('.nav-rail');
    const header = frame?.querySelector('.top-strip');

    function positionMenu() {
      const trigger = menu.getBoundingClientRect();
      const nav = rail?.getBoundingClientRect();
      const register = menu.closest('.account-detail-card');
      const bounds = register?.getBoundingClientRect();
      const leftEdge = Math.max(
        8,
        bounds?.left || 0,
        nav && nav.bottom > trigger.top && nav.width < window.innerWidth / 2 ? nav.right : 0
      );
      const rightEdge = Math.min(window.innerWidth - 8, bounds?.right || window.innerWidth);
      const desiredLeft = Math.min(
        Math.max(leftEdge, trigger.right - popover.offsetWidth),
        rightEdge - popover.offsetWidth
      );
      popover.style.setProperty(
        '--menu-inset',
        `${Math.min(0, trigger.right - desiredLeft - popover.offsetWidth)}px`
      );
      const bottomDock = nav && nav.right > trigger.left && nav.left < trigger.right;
      const viewportBottom = Math.min(
        bottomDock ? nav.top : window.innerHeight,
        bounds?.bottom || Infinity
      );
      const viewportTop = Math.max(
        0,
        header?.getBoundingClientRect().bottom || 0,
        bounds?.top || 0
      );
      // An anchor scrolled with "nearest" can sit behind the fixed navigation.
      // Keep the menu itself inside the unobstructed part of the window.
      const belowAnchor = Math.max(viewportTop, trigger.bottom);
      const aboveAnchor = Math.min(viewportBottom, trigger.top);
      const roomBelow = Math.max(0, viewportBottom - belowAnchor - 8);
      const roomAbove = Math.max(0, aboveAnchor - viewportTop - 8);
      const menuHeight = popover.scrollHeight + popover.offsetHeight - popover.clientHeight;
      const above = menuHeight > roomBelow && roomAbove > roomBelow;
      menu.toggleAttribute('data-open-above', above);
      const offset = above ? trigger.top - aboveAnchor : belowAnchor - trigger.bottom;
      popover.style.setProperty('--bill-menu-offset', `${offset}px`);
      popover.style.setProperty('--bill-menu-room', `${above ? roomAbove : roomBelow}px`);
    }
    positionMenu();
    window.addEventListener('resize', positionMenu);
    window.addEventListener('scroll', positionMenu, true);
    return () => {
      window.removeEventListener('resize', positionMenu);
      window.removeEventListener('scroll', positionMenu, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const details = menuRef.current;
    const owner = details.ownerDocument;
    const closeOutside = (event) => {
      if (!details.contains(event.target)) details.open = false;
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape' && details.open) {
        event.preventDefault();
        event.stopPropagation();
        closeAndFocus();
      }
    };
    owner.addEventListener('pointerdown', closeOutside);
    owner.addEventListener('focusin', closeOutside);
    owner.addEventListener('keydown', onKeyDown);
    return () => {
      owner.removeEventListener('pointerdown', closeOutside);
      owner.removeEventListener('focusin', closeOutside);
      owner.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <details
      className={className}
      onMouseDown={(event) => {
        // In WebKit, clicking a button otherwise focuses the workbook first.
        // Its focusin would close the disclosure before the click reaches the action.
        if (event.button === 0 && event.target.closest('button')) event.preventDefault();
      }}
      onClick={(event) => {
        if (event.target.closest('button')) closeAndFocus();
      }}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      ref={menuRef}
    >
      {children}
    </details>
  );
}
