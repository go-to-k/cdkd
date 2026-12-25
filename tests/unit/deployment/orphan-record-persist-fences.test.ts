import { describe, it, expect } from 'vite-plus/test';
import { readEngineFamily } from '../_engine-family.js';

const source = readEngineFamily();

describe('orphans redaction fence (#2934)', () => {
  it('redactStateForPersist names the orphans field', () => {
    // Search the function body only: a mention elsewhere in the file would satisfy a bare
    // `source.includes`.
    const start = source.indexOf('export function redactStateForPersist(');
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, source.indexOf('\n}\n', start));
    expect(body).toContain('state.orphans');
  });

  it('scrubs each record with the same helper that scrubs `resources`', () => {
    const start = source.indexOf('export function redactStateForPersist(');
    const body = source.slice(start, source.indexOf('\n}\n', start));
    // Assert the `scrubResourceRecord` call too: copying the field verbatim would still leak.
    const orphanArm = body.slice(body.indexOf('state.orphans'));
    expect(orphanArm).toContain('scrubResourceRecord');
  });

  it('keys the needles on what the deploy RESOLVED, not on `state.resources`', () => {
    const start = source.indexOf('export function redactStateForPersist(');
    const body = source.slice(start, source.indexOf('\n}\n', start));
    const orphanArm = body.slice(body.indexOf('state.orphans'));

    // Orphans are never in `resources`: gating the needle lookup on it empties the needles and
    // persists plaintext.
    expect(orphanArm).not.toContain('state.resources[entry.logicalId]');
    expect(orphanArm).toContain('perResourceResolvedType');
  });
});

describe('orphans carry-through fence (#2934)', () => {
  function enumeratingLiterals(): string[] {
    const out: string[] = [];
    // Anchor on `version:`, not the literal's opener: spread-form returns already carry unknown
    // fields.
    const marker = 'version: STATE_SCHEMA_VERSION_CURRENT';
    let from = source.indexOf(marker);
    while (from !== -1) {
      const end = source.indexOf('lastModified:', from);
      if (end !== -1) {
        const body = source.slice(from, end);
        // `resources: {}` is the seed for a stack with no state, so it has nothing to carry
        // forward.
        // `resources,` is the shorthand form of the same field.
        if (/\bresources\s*[:,]/.test(body) && !/resources:\s*\{\}/.test(body)) out.push(body);
      }
      from = source.indexOf(marker, from + marker.length);
    }
    return out;
  }

  it('finds every enumerating literal — derived, not a guessed floor', () => {
    // Compare with the scanned population, not a hand-picked floor, so no save literal can
    // silently drop out.
    const versionSites = source.split('version: STATE_SCHEMA_VERSION_CURRENT').length - 1;
    const seeds = (
      source.match(/version: STATE_SCHEMA_VERSION_CURRENT,[^{}]*resources:\s*\{\}/g) ?? []
    ).length;
    expect(seeds).toBeGreaterThan(0);
    expect(enumeratingLiterals().length).toBe(versionSites - seeds);
    expect(enumeratingLiterals().length).toBeGreaterThan(0);
  });

  it('every enumerating literal carries `orphans` forward', () => {
    const missing = enumeratingLiterals().filter(
      (body) => !body.includes('orphansCarriedFrom') && !body.includes('orphansAfterRollback')
    );
    expect(
      missing.map((b) => b.split('\n').slice(0, 2).join(' ').trim()),
      'a StackState literal that drops `orphans` makes a live, billing AWS resource untrackable'
    ).toEqual([]);
  });

  it('the no-change save is triggered by an orphans change', () => {
    // Whitespace-tolerant: moving the method between files re-indents it.
    const gateAt = source.search(/if \(\s*observedRefresh \|\|/);
    const stateAt = source.indexOf('const refreshedState: StackState = {');
    expect(gateAt, 'the no-change save gate moved or was reworded').toBeGreaterThan(-1);
    expect(stateAt).toBeGreaterThan(gateAt);
    expect(source.slice(gateAt, stateAt)).toContain('recordRewritten');
  });
});
