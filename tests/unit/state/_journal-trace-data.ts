/**
 * Writes journal trace-validation traces (`JournalEvent`s) for TLC: with
 * `CDKD_TLA_TRACE_DIR` set, `<dir>/<name>/TraceData.tla` (the module
 * CdkdJournalTrace.tla reads) and one ndjson file per run; `specs/tla/run.sh
 * trace <dir>` checks each such directory. Without it, nothing.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JournalEvent } from './_journal-harness.js';

/** A TLA+ value of an event field. */
export function tla(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) return `{${v.map(tla).join(', ')}}`;
  // A sequence (`{ seq: [...] }`): the journal's segments, in order.
  if (v !== null && typeof v === 'object' && Array.isArray((v as { seq?: unknown }).seq)) {
    return `<<${((v as { seq: unknown[] }).seq).map(tla).join(', ')}>>`;
  }
  return `[${Object.entries(v as Record<string, unknown>).map(([k, x]) => `${k} |-> ${tla(x)}`).join(', ')}]`;
}
export const traceDataModule = (traces: JournalEvent[][]): string =>
  `---- MODULE TraceData ----\nTraces == <<\n${traces.map((t) => `  <<${t.map((e) => tla(e)).join(',\n    ')}>>`).join(',\n')}\n>>\n====\n`;


export function writeJournalTraces(name: string, traces: readonly JournalEvent[][]): void {
  const dir = process.env['CDKD_TLA_TRACE_DIR'];
  if (!dir) return;
  mkdirSync(join(dir, name, 'traces'), { recursive: true });
  traces.forEach((t, k) =>
    writeFileSync(join(dir, name, 'traces', `run-${k + 1}.ndjson`), t.map((e) => JSON.stringify(e)).join('\n') + '\n')
  );
  writeFileSync(join(dir, name, 'TraceData.tla'), traceDataModule(traces as JournalEvent[][]));
}
