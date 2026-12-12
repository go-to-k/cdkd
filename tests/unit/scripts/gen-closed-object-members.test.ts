/**
 * The codegen of the measured closed objects (`collectRefusedClosedObjectMembers`,
 * go-to-k/cdkd#8099) behind the nested undeclared-member pre-flight.
 */
import { describe, it, expect } from 'vite-plus/test';
import { collectRefusedClosedObjectMembers } from '../../../scripts/gen-closed-object-members.ts';

describe('collectRefusedClosedObjectMembers (#8099)', () => {
  it('keeps refused paths the snapshot still holds, with its member lists sorted', () => {
    const snapshot = {
      types: {
        'AWS::Z::T': { A: ['y', 'x'], B: ['q'], C: [], D: ['ok', 3] },
        'AWS::Y::T': { A: ['x'] },
      },
    };
    const measured = {
      types: {
        'AWS::Z::T': { refused: true, nested: { refused: ['Gone', 'C', 'B', 'A', 'D'], accepted: [] } },
        'AWS::Y::T': { refused: true, nested: { refused: [], accepted: ['A'] } },
        'AWS::U::T': { unrecognized: true },
      },
    };
    expect(collectRefusedClosedObjectMembers(measured, snapshot)).toEqual([
      [
        'AWS::Z::T',
        [
          ['A', ['x', 'y']],
          ['B', ['q']],
        ],
      ],
    ]);
  });
});
