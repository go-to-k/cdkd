/**
 * Generated over spelling x container x what other updates sent: AWS's spelling
 * of the sent value settles, and nothing settles where another sent value reads
 * the same way or the value itself differs.
 */
import { describe, it, expect } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { respelledNames } from '../../../src/provisioning/cloud-control/respelled-values.js';
import { unappliedDeclaredPaths } from '../../../src/provisioning/cloud-control/unapplied-update.js';
import { confirmLateApplyRevert } from '../../../src/provisioning/cloud-control/late-apply-settle.js';

type Bag = Record<string, unknown>;
const TYPE = 'AWS::Test::Unknown';
const ARN = 'arn:aws:mediaconvert:us-east-1:111122223333:queues/';

/** sent, what AWS shows for it, another value, what AWS shows for that. */
const LEAVES: Record<string, [Bag, Bag, Bag, Bag]> = {
  'value case': [{ Action: 'EXIT' }, { Action: 'exit' }, { Action: 'RETRY' }, { Action: 'retry' }],
  'key case': [{ sourceColumn: 'd' }, { SourceColumn: 'd' }, { sourceColumn: 'e' }, { SourceColumn: 'e' }],
  'ARN for a name': [{ Queue: 'one' }, { Queue: `${ARN}one` }, { Queue: 'two' }, { Queue: `${ARN}two` }],
  'empty list': [{ A: 'x' }, { A: 'x', C: [] }, { A: 'y' }, { A: 'y', C: [] }],
  'empty map': [{ A: 'x' }, { A: 'x', C: {} }, { A: 'y' }, { A: 'y', C: {} }],
  'empty text': [{ A: 'x' }, { A: 'x', C: '' }, { A: 'y' }, { A: 'y', C: '' }],
};
const CONTAINERS: Record<string, (leaf: Bag) => unknown> = {
  object: (leaf) => leaf,
  'nested object': (leaf) => ({ In: leaf }),
  list: (leaf) => [leaf],
  'list of nested objects': (leaf) => [{ In: { Deep: leaf } }],
  'list in a list element': (leaf) => [{ Items: [leaf] }],
  'one of two elements': (leaf) => [{ Fixed: 'z' }, leaf],
};

const settles = async (
  sent: unknown,
  live: unknown,
  sides: { recorded?: unknown; forward?: unknown } = {}
): Promise<boolean> =>
  (
    await respelledNames(TYPE, ['P'], { P: sent }, { P: live }, {
      ...('recorded' in sides && { unsettledRecordedValues: { P: sides.recorded } }),
      ...('forward' in sides && { unsettledForwardValues: { P: sides.forward } }),
    })
  ).includes('P');

describe('a value AWS reads back in its own spelling (#9368)', () => {
  for (const [spelling, [sent, live, other, otherLive]] of Object.entries(LEAVES)) {
    for (const [container, wrap] of Object.entries(CONTAINERS)) {
      it(`${spelling} in ${container}`, async () => {
        const [s, l, o, ol] = [sent, live, other, otherLive].map(wrap);
        // Where the ordinary comparison settles the read-back, the rule has nothing to add.
        if (calculateResourceDrift({ P: s }, { P: l }, { resourceType: TYPE }).length === 0) {
          expect(spelling).toMatch(/^empty/);
          expect(await settles(s, l)).toBe(false);
          expect(await settles(s, ol)).toBe(false);
          return;
        }
        expect(await settles(s, l), 'the sent value').toBe(true);
        expect(await settles(s, l, { recorded: s, forward: o }), 'another attempt').toBe(true);
        expect(await settles(s, ol), 'the other value').toBe(false);
        expect(await settles(s, ol, { forward: o }), 'the failed value AWS kept').toBe(false);
        expect(await settles(s, l, { forward: l }), 'an attempt spelled as AWS shows it').toBe(false);
        expect(await settles(s, l, { recorded: l }), 'a record spelled as AWS shows it').toBe(false);
        expect(await settles(s, l, { forward: '{{resolve:ssm:/p}}' }), 'a stand-in').toBe(false);
      });
    }
  }

  it('settles the three measured read-backs', async () => {
    expect(
      await settles(
        [{ Action: { Operation: 'LOWER_CASE', Parameters: { sourceColumn: 'd' } } }],
        [{ Action: { Parameters: { SourceColumn: 'd' }, Operation: 'LOWER_CASE' }, ConditionExpressions: [] }]
      )
    ).toBe(true);
    expect(
      await settles(
        { Attempts: 2, EvaluateOnExit: [{ Action: 'EXIT', OnExitCode: '1' }] },
        { Attempts: 2, EvaluateOnExit: [{ Action: 'exit', OnExitCode: '1' }] }
      )
    ).toBe(true);
    expect(await settles('my-queue', `${ARN}my-queue`)).toBe(true);
  });

  it.each([
    ['a text whose case the user chose', 'Hello world', 'hello world'],
    ['an ARN of another name', 'one', `${ARN}xone`],
    ['a member the update dropped, still set', [{ A: 'x' }], [{ A: 'x', C: 'kept' }]],
    ['an added element', [{ A: 'x' }], [{ A: 'x' }, { A: 'y' }]],
    ['a missing element', [{ A: 'x' }, { A: 'y' }], [{ A: 'x' }]],
    ['two keys that differ in case, both live', [{ a: '1', A: '2' }], [{ a: '1', A: '3' }]],
  ])('keeps %s', async (_what, sent, live) => {
    expect(await settles(sent, live)).toBe(false);
  });

  it('leaves out a removed name and one AWS does not show', async () => {
    expect(await respelledNames(TYPE, ['P', 'Q'], { P: 'a' }, { Q: 'b' }, undefined)).toEqual([]);
  });

  it.each([
    ['the ARN of the same queue', `${ARN}q`, 'q', `${ARN}q`, ['Queue']],
    ['the ARN of another queue', `${ARN}old`, 'q', `${ARN}old`, []],
    [
      "another account's queue of the same name",
      `${ARN}q`.replace('111122223333', '444455556666'),
      'q',
      `${ARN}q`.replace('111122223333', '444455556666'),
      [],
    ],
      ])('an update that writes the name for %s', (_what, before, after, shown, applied) => {
    const input = {
      physicalId: 'jt',
      previous: { Queue: before },
      desired: { Queue: after },
      live: { Queue: shown, Arn: 'arn:aws:mediaconvert:us-east-1:111122223333:jobTemplates/jt' },
    };
    expect(unappliedDeclaredPaths(TYPE, { ...input, writeOnly: new Set() })).toEqual(
      applied.length > 0 ? [] : [['Queue']]
    );
  });

  it.each([
    ['settles without a re-send where AWS shows the ARN of the sent name', 'q', 0, ['Queue']],
    ['sends again where AWS shows the ARN of another name', 'other', 1, undefined],
  ])('%s', async (_what, shown, atLeast, held) => {
    let clock = 0;
    let sends = 0;
    const first = { physicalId: 'jt', wasReplaced: false, leftUnsettled: ['Queue'] };
    const result = await confirmLateApplyRevert({
      logicalId: 'JT',
      resourceType: 'AWS::MediaConvert::JobTemplate',
      physicalId: 'jt',
      desired: { Queue: 'q' },
      previous: { Queue: `${ARN}${shown}` },
      context: {
        unsettledProperties: new Set(['Queue']),
        unsettledRecordedValues: { Queue: `${ARN}${shown}` },
      },
      first,
      read: async () => ({ Queue: `${ARN}${shown}`, Arn: `${ARN}x` }),
      resend: async () => {
        sends += 1;
        return first;
      },
      sleep: async (ms) => {
        clock += ms;
      },
      pause: async (ms) => {
        clock += ms;
        return true;
      },
      now: () => clock,
      debug: () => {},
      warn: () => {},
    });
    expect(result.heldNames).toEqual(held);
    if (atLeast === 0) expect(sends).toBe(0);
    else expect(sends).toBeGreaterThanOrEqual(atLeast);
  });
});
