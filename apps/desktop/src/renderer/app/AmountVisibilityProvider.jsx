import React, {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState
} from 'react';

export const AMOUNT_VISIBILITY_STORAGE_KEY = 'cavalry.amounts-hidden.v1';
const AmountVisibilityContext = createContext({ amountsHidden: false, toggleAmounts: () => {} });
export const AMOUNT_REVEAL_MS = 8000;
const AmountRevealContext = createContext(null);

// Keep only a callback here, never the money or a shared account identifier.
// Two identical values in different rows must still be independent.
function createRevealController() {
  let current = null;
  let timer;
  function hide(owner) {
    if (!current || (owner && current !== owner)) return;
    clearTimeout(timer);
    current(false);
    current = null;
  }
  function toggle(owner) {
    const same = current === owner;
    hide();
    if (!same) {
      current = owner;
      owner(true);
      timer = setTimeout(hide, AMOUNT_REVEAL_MS);
    }
  }
  return { hide, toggle };
}

export function useAmountReveal(value) {
  const controller = useContext(AmountRevealContext);
  const [revealed, setRevealed] = useState(false);
  useLayoutEffect(() => () => controller?.hide(setRevealed), [controller, value]);
  return { revealed, toggle: () => controller?.toggle(setRevealed) };
}

function browserStorage() {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function AmountVisibilityProvider({ children, storage }) {
  const [reveal] = useState(createRevealController);
  const resolvedStorage = storage === undefined ? browserStorage() : storage;
  const [amountsHidden, setAmountsHidden] = useState(() => {
    try {
      return resolvedStorage?.getItem(AMOUNT_VISIBILITY_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const toggleAmounts = useCallback(() => {
    reveal.hide();
    setAmountsHidden((current) => !current);
  }, [reveal]);

  React.useEffect(() => {
    if (!amountsHidden || typeof window === 'undefined') return;
    const hide = () => reveal.hide();
    const onClick = (event) => {
      if (!event.target.closest?.('[data-amount-reveal]')) hide();
    };
    const onKey = (event) => {
      if (event.key === 'Escape' || event.key === 'Tab') hide();
    };
    window.addEventListener('blur', hide);
    window.addEventListener('pagehide', hide);
    document.addEventListener('visibilitychange', hide);
    document.addEventListener('click', onClick, true);
    document.addEventListener('focusin', onClick, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      hide();
      window.removeEventListener('blur', hide);
      window.removeEventListener('pagehide', hide);
      document.removeEventListener('visibilitychange', hide);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('focusin', onClick, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [amountsHidden, reveal]);

  // Persist after commit, never from the state updater (which React may replay).
  React.useEffect(() => {
    try {
      resolvedStorage?.setItem(AMOUNT_VISIBILITY_STORAGE_KEY, String(amountsHidden));
    } catch {
      // The toggle still works for this session when storage is unavailable.
    }
  }, [amountsHidden, resolvedStorage]);

  const value = useMemo(() => ({ amountsHidden, toggleAmounts }), [amountsHidden, toggleAmounts]);
  return (
    <AmountVisibilityContext.Provider value={value}>
      <AmountRevealContext.Provider value={reveal}>{children}</AmountRevealContext.Provider>
    </AmountVisibilityContext.Provider>
  );
}

export function useAmountVisibility() {
  return useContext(AmountVisibilityContext);
}
