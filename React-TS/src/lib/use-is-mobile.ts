import { useSyncExternalStore } from 'react';

/** Matches Tailwind's `md` breakpoint: below 768px is the phone layout. */
const QUERY = '(max-width: 767px)';

function subscribe(onChange: () => void): () => void {
  const mql = window.matchMedia(QUERY);
  mql.addEventListener('change', onChange);
  return () => mql.removeEventListener('change', onChange);
}

export function isMobileViewport(): boolean {
  return typeof window !== 'undefined' && window.matchMedia(QUERY).matches;
}

export function useIsMobile(): boolean {
  return useSyncExternalStore(subscribe, isMobileViewport, () => false);
}
