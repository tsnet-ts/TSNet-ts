// Thread-count rules shared by the settings UI and the simulation worker.
// No React here, so the worker can import it.

/** Logical cores the browser reports. Some browsers round or cap this for privacy. */
export function reportedCores(): number {
  return Math.max(1, (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 1);
}

function isMobileDevice(): boolean {
  return typeof navigator !== 'undefined' && /iPhone|iPad|iPod|Android|Mobile/i.test(navigator.userAgent);
}

/**
 * Threads 'auto' uses, counting the simulation worker: cores - 1, at most 4
 * on desktops and 2 on phones and tablets, where memory is tight (iOS kills
 * heavy pages) and cores are fewer.
 */
export function autoThreadCount(): number {
  return Math.max(1, Math.min(reportedCores() - 1, isMobileDevice() ? 2 : 4));
}

/** Largest choice offered: one per reported core, capped at 16. */
export function maxThreadChoice(): number {
  return Math.min(reportedCores(), 16);
}
