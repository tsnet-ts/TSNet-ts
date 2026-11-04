import { configureWasm } from 'numpy-ts';

/**
 * numpy-ts reserves its whole WASM memory up front (256 MiB by default) on the
 * first WASM-backed call, e.g. `np.interp` in valve_curve. That spike gets the
 * page killed on iPhone Safari. The engine only feeds numpy short arrays (at
 * most a few time series), so a small fixed heap is plenty.
 */
export const NUMPY_WASM_MAX_MEMORY = 64 * 1024 * 1024;

try {
    configureWasm({ maxMemory: NUMPY_WASM_MAX_MEMORY });
} catch {
    // The host already started numpy-ts WASM with its own size. Keep it.
}
