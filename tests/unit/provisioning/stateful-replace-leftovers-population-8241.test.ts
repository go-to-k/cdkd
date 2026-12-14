/**
 * go-to-k/cdkd#8241: `STATEFUL_REPLACE_LEFTOVERS` (`stateful-types.ts`,
 * #7126), what AWS keeps after a stateful type's delete, named in its
 * replacement refusal. Hand-written, so held here to the population that
 * decides it.
 *
 * What a delete leaves that the service made is the ordinary-delete companion
 * table's question (#8232): its population is read from the registry's create
 * and delete handler permissions, and every type of it has a
 * `DELETE_COMPANION_ROWS` row, a `DELETE_LEAVES_NOTHING` verdict, or a line of
 * its shrink-only baseline (`cc-delete-companion-population-8232.test.ts`). So
 * a `STATEFUL_TYPES` type with a companion row needs a leftover sentence: a
 * stateful type the companion baseline still holds gets its sentence when its
 * measurement lands a row, and this test fails until then.
 *
 * The companion rows are Cloud Control types only (an SDK provider's delete is
 * its own code), so a sentence without a row is allowed only for a type with
 * an SDK provider, whose measurement the sentence's doc comment cites.
 * Which SDK stateful types leave something stays the companion baseline's
 * backlog: this test cannot derive it.
 *
 * A final snapshot is not a leftover: cdkd takes one only for a declared
 * `DeletionPolicy` / `UpdateReplacePolicy` of `Snapshot` (`final-snapshot.ts`),
 * the user's choice.
 */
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
    // Literal floors, not read from the pools they guard.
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
