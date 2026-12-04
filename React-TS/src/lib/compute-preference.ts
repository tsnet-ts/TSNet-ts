import { useCallback, useState } from 'react';

/**
 * Where the MOC time loop runs. A device preference, not part of a scenario,
 * so it lives in localStorage and survives New File (like thread-preference).
 *  - auto:     GPU (32-bit) on large networks when WebGPU works, else CPU
 *  - cpu:      always the CPU threads engine
 *  - gpu-f32:  GPU, 32-bit floats: fastest, heads within a few cm
 *  - gpu-df64: GPU, emulated 64-bit: slower, matches the CPU closely
 * GPU choices fall back to the CPU when WebGPU is missing or fails.
 */
export type ComputeChoice = 'auto' | 'cpu' | 'gpu-f32' | 'gpu-df64';

const KEY = 'tsnet-compute';
const CHOICES: readonly ComputeChoice[] = ['auto', 'cpu', 'gpu-f32', 'gpu-df64'];

/** WebGPU is exposed here (a device may still be refused later). */
export function webgpuAvailable(): boolean {
  return typeof navigator !== 'undefined' && 'gpu' in navigator && !!(navigator as { gpu?: unknown }).gpu;
}

let current: ComputeChoice | null = null;

export function loadComputeChoice(): ComputeChoice {
  if (current !== null) return current;
  try {
    const raw = localStorage.getItem(KEY) as ComputeChoice | null;
    return raw && CHOICES.includes(raw) ? raw : 'auto';
  } catch {
    return 'auto';
  }
}

export function saveComputeChoice(choice: ComputeChoice): void {
  current = choice;
  try {
    localStorage.setItem(KEY, choice);
  } catch {
    // Storage blocked (private mode): the choice lasts for this page only.
  }
}

export function useComputeChoice(): [ComputeChoice, (c: ComputeChoice) => void] {
  const [choice, setChoice] = useState<ComputeChoice>(loadComputeChoice);
  const update = useCallback((c: ComputeChoice) => {
    setChoice(c);
    saveComputeChoice(c);
  }, []);
  return [choice, update];
}
