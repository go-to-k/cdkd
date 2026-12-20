import { describe, it, expect } from 'vite-plus/test';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';
import {
  UNREADABLE_CREATE_ONLY_PATHS_SNAPSHOT,
  WRITE_ONLY_PATHS_SNAPSHOT,
} from '../../../src/provisioning/write-only-snapshot.generated.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import {
  getWriteOnlyKeysKeptWhenOmitted,
  writeOnlyKeysKeptWhenOmittedTable,
} from '../../../src/provisioning/write-only-properties.js';
import { IMMUTABLE_ON_RESEND_ROWS } from '../../../src/provisioning/write-only-kept-immutable.js';

/**
 * go-to-k/cdkd#8749, class closure. A write-only key a replacement rule names
 * is one the handler (or CloudFormation) treats as immutable. Cloud Control's
 * previous model never holds it, so re-sending it unchanged reads as a change
 * the handler refuses, failing every Cloud Control update of the resource
 * (measured on an RDS read replica, a snapshot-restored RDS instance and an
 * SSM document with an attachment). Every such key must be kept out of the
 * patch while unchanged. A key whose value holds a create-only path is never
 * re-sent unchanged anyway (`getTopLevelKeysHoldingUnreadableCreateOnly`).
 */

/** `<type>:<key>`, with what blocks the measurement. Exact: a new pair fails until reviewed. */
const UNMEASURABLE: ReadonlyMap<string, string> = new Map([
  ['AWS::CertificateManager::Certificate:ValidationMethod', 'needs a certificate ACM issues'],
  ['AWS::EC2::Volume:OutpostArn', 'needs an AWS Outposts rack'],
]);

function topLevelWriteOnly(type: string): Set<string> {
  return new Set(
    (WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).filter((p) => p.length === 1).map((p) => p[0]!)
  );
}

describe('write-only keys a handler treats as immutable (go-to-k/cdkd#8749)', () => {
  const table = writeOnlyKeysKeptWhenOmittedTable();

  it('keeps every write-only key a replacement rule names out of an unchanged re-send', () => {
    const registry = new ReplacementRulesRegistry();
    const uncovered: string[] = [];
    let population = 0;
    for (const [type, rule] of registry.rules) {
      const writeOnly = topLevelWriteOnly(type);
      const holdsCreateOnly = new Set(
        (UNREADABLE_CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).map((p) => p[0]!)
      );
      const named = new Set([
        ...(rule.replacementProperties ?? []),
        ...(rule.conditionalReplacements?.keys() ?? []),
      ]);
      for (const key of named) {
        if (!writeOnly.has(key) || holdsCreateOnly.has(key)) continue;
        population++;
        if (table.get(type)?.row.has(key) !== true) uncovered.push(`${type}:${key}`);
      }
    }
    // RDS: six restore inputs; SSM: Attachments; plus the two unmeasurable.
    expect(population).toBe(9);
    expect(uncovered.sort()).toEqual([...UNMEASURABLE.keys()].sort());
  });

  it('keeps each row key out beside every sibling change but the ones it travels with', () => {
    let cases = 0;
    for (const [type, row] of IMMUTABLE_ON_RESEND_ROWS) {
      const siblings = TOP_LEVEL_PROPERTIES.get(type) ?? [];
      expect(siblings.length).toBeGreaterThan(0);
      for (const [key, travelsWith] of row) {
        const travel = new Set(Array.isArray(travelsWith) ? (travelsWith as string[]) : []);
        for (const sibling of siblings) {
          if (sibling === key || row.has(sibling)) continue;
          cases++;
          const kept = getWriteOnlyKeysKeptWhenOmitted(
            type,
            { [key]: 'same', [sibling]: 'new' },
            { [key]: 'same', [sibling]: 'old' },
            new Set([key])
          );
          expect({ type, key, sibling, kept: kept.has(key) }).toEqual({
            type,
            key,
            sibling,
            kept: !travel.has(sibling),
          });
        }
      }
    }
    expect(cases).toBeGreaterThan(500);
  });
});
