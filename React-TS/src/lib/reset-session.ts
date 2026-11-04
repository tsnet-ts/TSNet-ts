import { useAnimationStore, useNetworkStore, useSimulationStore, useUIStore } from '@/store';
import { terminateWorker } from '@/services/simulation';

/**
 * Start from a clean slate: stop any running simulation and reset every store
 * (network, events/settings/results, animation, plotted elements, selection, sidebar).
 * Used by "New File" and before loading another network, so nothing from the
 * previous run leaks into the next one.
 */
export function resetSession(): void {
  terminateWorker();
  useNetworkStore.getState().clearNetwork();
  useSimulationStore.getState().reset();
  useAnimationStore.getState().reset();
  useUIStore.getState().reset();
}
