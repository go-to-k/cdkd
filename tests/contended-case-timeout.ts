/**
 * Hang bound sized for CPU contention. Vitest can't interrupt sync loops or `spawnSync`, so
 * spawning cases also pass it as the spawn `timeout`.
 */
export const CONTENDED_CASE_TIMEOUT_MS = 300_000;
