import { useCallback, useState } from 'react';
import { autoThreadCount, maxThreadChoice, reportedCores } from './thread-count';

/**
 * How many threads one simulation run may use. A device preference, not part
 * of a scenario, so it lives in localStorage and survives New File.
 * 'auto' lets the app choose (autoThreadCount).
 */
export type ThreadChoice = 'auto' | number;

const KEY = 'tsnet-threads';

export { autoThreadCount, maxThreadChoice, reportedCores };

/** Multi-threaded runs need shared memory, which needs a cross-origin-isolated page. */
export function threadsSupported(): boolean {
  return typeof SharedArrayBuffer !== 'undefined' &&
    (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
}

/** Latest choice this page made, so it still applies when storage is blocked. */
let current: ThreadChoice | null = null;

export function loadThreadChoice(): ThreadChoice {
  if (current !== null) return current;
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw || raw === 'auto') return 'auto';
    const n = Number(raw);
    return Number.isInteger(n) && n >= 1 ? Math.min(n, maxThreadChoice()) : 'auto';
  } catch {
    return 'auto';
  }
}

export function saveThreadChoice(choice: ThreadChoice): void {
  current = choice;
  try {
    localStorage.setItem(KEY, String(choice));
  } catch {
    // Storage blocked (private mode): the choice lasts for this page only.
  }
}

export function useThreadChoice(): [ThreadChoice, (c: ThreadChoice) => void] {
  const [choice, setChoice] = useState<ThreadChoice>(loadThreadChoice);
  const update = useCallback((c: ThreadChoice) => {
    setChoice(c);
    saveThreadChoice(c);
  }, []);
  return [choice, update];
}
