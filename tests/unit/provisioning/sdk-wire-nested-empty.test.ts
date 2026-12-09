/**
 * go-to-k/cdkd#7943: the nested-empty check's own reading of recorded inputs
 * (`sdk-wire-nested-empty.ts`), which every wire case runs through the harness.
 */
import { describe, it, expect } from 'vite-plus/test';
import { emptySends, emptySendsOfRemoval } from './sdk-wire-nested-empty.js';

const line = (command: string, input: unknown): string => JSON.stringify([command, input]);

describe('sdk-wire nested-empty check (go-to-k/cdkd#7943)', () => {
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
