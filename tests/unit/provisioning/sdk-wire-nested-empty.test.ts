/**
 * go-to-k/cdkd#7943: the nested-empty check's own reading of recorded inputs
 * (`sdk-wire-nested-empty.ts`), which every wire case runs through the harness.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import {
  CFN_REQUIRED,
  emptySends,
  emptySendsOfRemoval,
  NESTED_EMPTY_SENDS,
} from './sdk-wire-nested-empty.js';
import {
  isCfnRequiredMember,
  type MemberSchema,
  NESTED_REMOVALS,
  nestedRemovalMember,
  UNMEASURED_NESTED,
} from './sdk-wire-nested-removals.js';

const line = (command: string, input: unknown): string => JSON.stringify([command, input]);

describe('sdk-wire nested-empty check (go-to-k/cdkd#7943)', () => {
  // A row's evidence is DERIVED: its member's nested-removal row, which must be
  // a measurement. An unmeasured member (AccessLogSetting before #7943) can
  // never excuse an empty send.
  const rows = Object.entries(NESTED_EMPTY_SENDS).flatMap(([type, sends]) =>
    Object.entries(sends).map(([send, evidence]) => ({ type, send, evidence }))
  );
  it('has rows', () => {
    expect(rows.length).toBeGreaterThan(0);
  });
  it.each(rows)('$type $send cites its member’s measured nested-removal row', (row) => {
    const label = row.send.split(' ')[0]!;
    const path = label.split('.').map((seg) => (/^\d+$/.test(seg) ? Number(seg) : seg));
    if (isCfnRequiredMember(row.type, path)) {
      expect(row.evidence).toBe(CFN_REQUIRED);
      return;
    }
    const schema = JSON.parse(
      readFileSync(
        new URL(`../../fixtures/cfn-schemas/${row.type.replaceAll('::', '-')}.json`, import.meta.url),
        'utf8'
      )
    ) as MemberSchema;
    const member = nestedRemovalMember(path, schema);
    expect(member, label).toBeDefined();
    const measured = NESTED_REMOVALS[row.type]?.[member!];
    expect(measured, `${row.type} ${member}`).not.toBe(UNMEASURED_NESTED);
    expect(row.evidence).toBe(measured);
  });

  it('reads a patch op as its op and path, any other empty leaf as its member path', () => {
    expect(
      emptySends([
        line('UpdateStageCommand', {
          patchOperations: [
            { op: 'replace', path: '/accessLogSettings/format', value: '' },
            { op: 'replace', path: '/description', value: 'd' },
            { op: 'remove', path: '/canarySettings' },
          ],
        }),
        line('PutCommand', { A: { B: [{ C: '' }, { C: 'x' }] }, D: '' }),
      ])
    ).toEqual([
      'UpdateStageCommand replace /accessLogSettings/format',
      'PutCommand A.B.*.C',
      'PutCommand D',
    ]);
  });

  it('keeps only the sends beyond the unremoved run that land on the removed member', () => {
    const removed = [
      line('UpdateStageCommand', {
        patchOperations: [
          { op: 'replace', path: '/accessLogSettings/format', value: '' },
          { op: 'replace', path: '/accessLogSettings/destinationArn', value: '' },
        ],
      }),
    ];
    expect(emptySendsOfRemoval('Format', removed, [])).toEqual([
      'UpdateStageCommand replace /accessLogSettings/format',
    ]);
    // The same send in the unremoved run is not the removal's.
    expect(emptySendsOfRemoval('Format', removed, removed)).toEqual([]);
    // Another member's empty value is a default the call builds whole.
    expect(emptySendsOfRemoval('Id', [line('Put', { Rules: [{ Filter: { Prefix: '' } }] })], [])).toEqual(
      []
    );
    expect(
      emptySendsOfRemoval('Prefix', [line('Put', { Rules: [{ Filter: { Prefix: '' } }] })], [])
    ).toEqual(['Put Rules.*.Filter.Prefix']);
  });
});
