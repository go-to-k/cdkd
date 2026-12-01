/**
 * go-to-k/cdkd#7514 (recurrence of #5875) -- the class closure: every
 * registry type whose committed write-only snapshot holds a path named like a
 * delete option has a verdict in `WRITE_ONLY_DELETE_PARAMETERS`, so a third
 * dropped delete parameter cannot land unnoticed when the snapshot is
 * regenerated with a new type or property.
 */
import { describe, it, expect } from 'vite-plus/test';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import {
  WRITE_ONLY_DELETE_PARAMETERS,
  directDeleteForWriteOnlyParameter,
} from '../../../src/provisioning/cloud-control/write-only-delete-parameters.js';

/**
 * The last path segment's name, matched against the words a delete option is
 * spelled with. Broad on purpose: a false candidate costs one `not-on-delete`
 * row, a missed one is the bug this file exists for.
 */
const DELETE_OPTION_NAME =
  /Delet|Recursive|Force|Skip|Final|Retain|Retention|Bypass|Purge|Cascade|Remov|Terminat|Empty|Preserve|Destroy|Orphan|PendingWindow|Disassoc|Detach|Deregist|Revoke|Release|Unassign/;

function candidates(): Set<string> {
  const out = new Set<string>();
  for (const [type, paths] of WRITE_ONLY_PATHS_SNAPSHOT) {
    for (const path of paths) {
      if (DELETE_OPTION_NAME.test(path[path.length - 1]!)) out.add(`${type} ${path.join('/')}`);
    }
  }
  return out;
}

const rowKeys = () => WRITE_ONLY_DELETE_PARAMETERS.map((row) => `${row.type} ${row.path}`);

describe('write-only delete parameters: one verdict per candidate (#7514)', () => {
  it('derives a non-trivial candidate set from the snapshot', () => {
    // A floor, so a regex or snapshot change that matches nothing cannot pass
    // as "every candidate has a row". The two measured instances are in it.
    const found = candidates();
    expect(found.size).toBeGreaterThanOrEqual(50);
    expect(found).toContain('AWS::Athena::WorkGroup RecursiveDeleteOption');
    expect(found).toContain('AWS::AppConfig::Environment DeletionProtectionCheck');
  });

  it('every candidate has a row', () => {
    const rows = new Set(rowKeys());
    const missing = [...candidates()].filter((key) => !rows.has(key));
    expect(
      missing,
      'a write-only property named like a delete option has no verdict in ' +
        'WRITE_ONLY_DELETE_PARAMETERS (src/provisioning/cloud-control/write-only-delete-parameters.ts): ' +
        'decide whether the service delete reads it, and forward it or track it'
    ).toEqual([]);
  });

  it('every row is a current candidate, once', () => {
    const keys = rowKeys();
    expect(new Set(keys).size).toBe(keys.length);
    const found = candidates();
    expect(keys.filter((key) => !found.has(key))).toEqual([]);
  });

  it('a not-forwarded row names its tracking issue; every verdict carries its reason', () => {
    for (const row of WRITE_ONLY_DELETE_PARAMETERS) {
      const v = row.verdict;
      if (v.kind === 'not-forwarded') expect(v.issue, row.type).toBeGreaterThan(0);
      if (v.kind !== 'forwarded') expect(v.note.length, row.type).toBeGreaterThan(0);
    }
  });

  it('only a forwarded row changes the delete, and only when the record declares it', () => {
    for (const row of WRITE_ONLY_DELETE_PARAMETERS) {
      // Nothing declared: the ordinary Cloud Control delete, no extra call.
      expect(directDeleteForWriteOnlyParameter(row.type, undefined), row.type).toBeUndefined();
      expect(directDeleteForWriteOnlyParameter(row.type, {}), row.type).toBeUndefined();
      if (row.path.includes('/')) continue;
      for (const value of [true, 'true']) {
        const direct = directDeleteForWriteOnlyParameter(row.type, { [row.path]: value });
        if (row.verdict.kind === 'forwarded') {
          expect(direct, `${row.type} ${row.path}`).toBe(row.verdict.forward);
        } else {
          expect(direct, `${row.type} ${row.path}`).toBeUndefined();
        }
      }
      if (row.verdict.kind === 'forwarded') {
        for (const value of [false, 'false', '{{resolve:ssm:/p}}']) {
          expect(directDeleteForWriteOnlyParameter(row.type, { [row.path]: value })).toBeUndefined();
        }
      }
    }
  });

  it('a type outside the table never takes a direct delete', () => {
    expect(
      directDeleteForWriteOnlyParameter('AWS::SQS::Queue', { RecursiveDeleteOption: true })
    ).toBeUndefined();
  });
});
