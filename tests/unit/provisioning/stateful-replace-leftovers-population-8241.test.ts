import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vite-plus/test';
import {
  STATEFUL_REPLACE_LEFTOVERS,
  STATEFUL_TYPES,
} from '../../../src/provisioning/stateful-types.js';
import { DELETE_COMPANION_ROWS } from '../../../src/provisioning/cloud-control/delete-companions.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const coverage = JSON.parse(
  readFileSync(resolve(REPO, 'docs/_generated/provider-coverage.json'), 'utf8')
) as { tier1: unknown[] };
const SDK_TYPES = new Set(
  coverage.tier1.map((t) => (typeof t === 'string' ? t : (t as { type: string }).type))
);

describe('stateful replacement leftovers: bound to the delete companion rows (#8241)', () => {
  it('reads non-trivial tables', () => {
    expect(STATEFUL_TYPES.size).toBeGreaterThanOrEqual(140);
    expect(Object.keys(DELETE_COMPANION_ROWS).length).toBeGreaterThanOrEqual(3);
  });

  it('a stateful type with a companion row has a leftover sentence, and a sentence has a row or an SDK provider', () => {
    const rowWithoutSentence = [...STATEFUL_TYPES].filter(
      (t) => Object.hasOwn(DELETE_COMPANION_ROWS, t) && !STATEFUL_REPLACE_LEFTOVERS.has(t)
    );
    expect(
      rowWithoutSentence,
      "its delete was measured to leave something: say what in STATEFUL_REPLACE_LEFTOVERS, so the replacement refusal names it"
    ).toEqual([]);
    expect(SDK_TYPES.size).toBeGreaterThanOrEqual(100);
    const sentenceWithoutRow = [...STATEFUL_REPLACE_LEFTOVERS.keys()].filter(
      (t) => !Object.hasOwn(DELETE_COMPANION_ROWS, t) && !SDK_TYPES.has(t)
    );
    expect(sentenceWithoutRow, 'a leftover with no measured companion row').toEqual([]);
  });

  it('every leftover sentence is for a stateful type, the only refusal that prints it', () => {
    expect([...STATEFUL_REPLACE_LEFTOVERS.keys()].filter((t) => !STATEFUL_TYPES.has(t))).toEqual([]);
  });
});
