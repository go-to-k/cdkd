/**
 * Generated over spelling x container x what other updates sent: AWS's spelling
 * of the sent value settles, and nothing settles where another sent value reads
 * the same way or the value itself differs.
 */
import { describe, it, expect } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { respelledNames } from '../../../src/provisioning/cloud-control/respelled-values.js';
import { showsRestored, unappliedDeclaredPaths } from '../../../src/provisioning/cloud-control/unapplied-update.js';
import { confirmLateApplyRevert } from '../../../src/provisioning/cloud-control/late-apply-settle.js';

type Bag = Record<string, unknown>;
const TYPE = 'AWS::Test::Unknown';
const ARN = 'arn:aws:mediaconvert:us-east-1:111122223333:queues/';

/** sent, what AWS shows for it, another value, what AWS shows for that. */
const LEAVES: Record<string, [Bag, Bag, Bag, Bag]> = {
  'value case': [{ Action: 'EXIT' }, { Action: 'exit' }, { Action: 'RETRY' }, { Action: 'retry' }],
  'key case': [{ sourceColumn: 'd' }, { SourceColumn: 'd' }, { sourceColumn: 'e' }, { SourceColumn: 'e' }],
  'ARN for a name': [{ Queue: 'one' }, { Queue: `${ARN}one` }, { Queue: 'two' }, { Queue: `${ARN}two` }],
  'name for an ARN': [{ Queue: `${ARN}one` }, { Queue: 'one' }, { Queue: `${ARN}two` }, { Queue: 'two' }],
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
  sides: { recorded?: unknown; forward?: unknown; unknown?: true } = {}
): Promise<boolean> =>
  (
    await respelledNames(TYPE, ['P'], { P: sent }, { P: live }, {
      ...('recorded' in sides && { unsettledRecordedValues: { P: sides.recorded } }),
      ...('forward' in sides && { unsettledForwardValues: { P: sides.forward } }),
      ...(sides.unknown !== true && { attemptsKnown: new Set(['P']) }),
    }, 'arn:aws:mediaconvert:us-east-1:111122223333:jobTemplates/jt')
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
        expect(await settles(s, l, { forward: '{{resolve:ssm:/p}}' }), 'a stand-in').toBe(false);
        expect(await settles(s, '{{resolve:ssm:/p}}'), 'a stand-in read').toBe(false);
        expect(await settles(s, l, { forward: wrap({ A: '***' }) }), 'a masked attempt').toBe(false);
        // An ARN names its resource whatever an unknown attempt sent.
        const named = spelling.includes('ARN');
        expect(await settles(s, l, { forward: l }), 'an attempt spelled as AWS shows it').toBe(named);
        expect(await settles(s, l, { recorded: l }), 'a record spelled as AWS shows it').toBe(named);
        expect(await settles(s, l, { unknown: true }), 'nothing known').toBe(named);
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
    expect(await settles({ Queue: 'my-queue' }, { Queue: `${ARN}my-queue` })).toBe(true);
    for (const key of ['QueueArn', 'QueueName', 'QueueId'])
      expect(await settles({ [key]: 'one' }, { [key]: `${ARN}one` })).toBe(true);
  });

  it.each([
    ['a text whose case the user chose', 'Hello world', 'hello world'],
    ['an ARN of another name', 'one', `${ARN}xone`],
    ['a member the update dropped, still set', [{ A: 'x' }], [{ A: 'x', C: 'kept' }]],
    ['an added element', [{ A: 'x' }], [{ A: 'x' }, { A: 'y' }]],
    ['a missing element', [{ A: 'x' }, { A: 'y' }], [{ A: 'x' }]],
    ['a tag that names a queue', { Tags: { Queue: 'one' } }, { Tags: { Queue: `${ARN}one` } }],
    ['a condition key', { 'aws:PrincipalTag/queue': 'one' }, { 'aws:PrincipalTag/queue': `${ARN}one` }],
    ['a label', { QueueLabel: 'one' }, { QueueLabel: `${ARN}one` }],
    ['a text that ends an ARN of another kind', { Description: 'one' }, { Description: `${ARN}one` }],
    ['an ARN below a path', { Queue: 'one' }, { Queue: `${ARN}a/one` }],
    ['an ARN of another account', { Queue: `${ARN.replace('111122223333', '444455556666')}one` }, { Queue: 'one' }],
    ['an ARN of another Region', { Queue: `${ARN.replace('us-east-1', 'us-west-2')}one` }, { Queue: 'one' }],
    ['an ARN of another name as a name', { Queue: `${ARN}one` }, { Queue: 'two' }],
    ['an ARN of another kind as a name', { Description: `${ARN}one` }, { Description: 'one' }],
    ['two equal keys that differ in case, both live', [{ a: '1' }], [{ a: '1', A: '1' }]],
    ['two keys that differ in case, both live', [{ a: '1', A: '2' }], [{ a: '1', A: '3' }]],
  ])('keeps %s', async (_what, sent, live) => {
    expect(await settles(sent, live)).toBe(false);
  });

  it.each([
    [
      'a word an attempt spelled as AWS shows it, beside a value that moved',
      { Mode: 'Prod', Build: '2' },
      { Mode: 'prod', Build: '2' },
      { forward: { Mode: 'prod', Build: '1' } },
    ],
    [
      'the same, the attempt unknown',
      { Mode: 'Prod', Build: '2' },
      { Mode: 'prod', Build: '2' },
      { unknown: true as const },
    ],
    [
      'a key an attempt spelled as AWS shows it',
      { Mode: 'x', Build: '2' },
      { mode: 'x', Build: '2' },
      { forward: { mode: 'x', Build: '1' } },
    ],
    [
      'an empty member an attempt sent',
      [{ N: 'x', V: '2' }],
      [{ N: 'x', V: '2', Captcha: {} }],
      { forward: [{ N: 'x', V: '1', Captcha: {} }] },
    ],
    [
      'an empty member, the attempt unknown',
      [{ N: 'x', V: '2' }],
      [{ N: 'x', V: '2', Captcha: {} }],
      { unknown: true as const },
    ],
    [
      'a key, the attempt unknown',
      { Mode: 'x', Build: '2' },
      { mode: 'x', Build: '2' },
      { unknown: true as const },
    ],
  ])('keeps %s', async (_what, sent, live, sides) => {
    expect(await settles(sent, live, sides)).toBe(false);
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

  const confirm = async (o: {
    type?: string;
    desired: Bag;
    live: (read: number) => Bag;
    context?: Bag;
    physicalId?: string;
  }) => {
    let clock = 0;
    let sends = 0;
    let reads = 0;
    const names = Object.keys(o.desired);
    const physicalId = o.physicalId ?? 'jt';
    const first = { physicalId, wasReplaced: false, leftUnsettled: names };
    const result = await confirmLateApplyRevert({
      logicalId: 'JT',
      resourceType: o.type ?? 'AWS::MediaConvert::JobTemplate',
      physicalId,
      desired: o.desired,
      previous: o.live(0),
      context: { unsettledProperties: new Set(names), ...o.context },
      first,
      read: async () => o.live((reads += 1)),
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
    return { result, sends };
  };
  const queue = (name: string) => () => ({ Queue: `${ARN}${name}`, Arn: `${ARN}x` });

  it('settles without a re-send where AWS shows the ARN of the sent name', async () => {
    const { result, sends } = await confirm({ desired: { Queue: 'q' }, live: queue('q') });
    expect(result).toMatchObject({ heldNames: ['Queue'], confirmedLists: ['Queue'] });
    expect(sends).toBe(0);
  });

  it('knows the owner from the physical id where the read has no Arn', async () => {
    const { result } = await confirm({
      desired: { Queue: 'q' },
      live: () => ({ Queue: `${ARN}q` }),
      physicalId: `${ARN.replace('queues/', 'jobTemplates/')}jt`,
    });
    expect(result.confirmedLists).toEqual(['Queue']);
  });

  const LATTICE = 'arn:aws:vpc-lattice:us-east-1:111122223333:';
  const forwardTo = (id: string): Bag => ({ Forward: { TargetGroups: [{ TargetGroupIdentifier: id, Weight: 1 }] } });

  it.each([
    ['another value restored', 'tg-2', false],
    ['the restored value', 'tg-1', true],
  ])('VPC Lattice shows the id of a sent target group ARN: %s', async (_what, id, held) => {
    const { result, sends } = await confirm({
      type: 'AWS::VpcLattice::Rule',
      desired: { Action: forwardTo(`${LATTICE}targetgroup/tg-1`) },
      live: () => ({ Action: forwardTo(id) }),
      physicalId: `${LATTICE}service/svc-1/listener/listener-1/rule/rule-1`,
      context: { unsettledForwardValues: { Action: forwardTo(`${LATTICE}targetgroup/tg-2`) } },
    });
    expect(sends > 0).toBe(!held);
    expect(result.heldNames).toEqual(held ? ['Action'] : undefined);
  });

  it.each([
    ['as before the failed deploy', 'https://a/', {}, true],
    ['at another value', 'https://b/', {}, false],
    ['in another letter case', 'https://A/', {}, false],
    ['on a deploy', 'https://a/', { replayingState: false }, false],
    ['with a mark on the restored record', 'https://a/', { restoredShownNames: new Set() }, false],
  ])('a rollback whose value AWS shows %s', async (_what, live, context, held) => {
    const { result, sends } = await confirm({
      desired: { Url: 'a' },
      live: () => ({ Url: live }),
      context: {
        replayingState: true,
        restoredShownNames: new Set(['Url']),
        restoredObservedProperties: { Url: 'https://a/' },
        ...context,
      },
    }).catch(() => ({ result: { heldNames: undefined }, sends: 1 }));
    expect(sends > 0).toBe(!held);
    expect(result.heldNames).toEqual(held ? ['Url'] : undefined);
  });

  it.each(['***', '{{resolve:ssm:/p}}'])('a rollback never takes a snapshot of %s as shown', (Url) => {
    const context = { replayingState: true, restoredShownNames: new Set(['Url']), restoredObservedProperties: { Url } };
    expect(showsRestored('Url', { Url }, context)).toBe(false);
  });

  it.each([
    [{ replayingState: true }, 0],
    [{ replayingState: false }, 1],
  ])('the update itself calls what AWS showed before unapplied only on a deploy: %j', (over, left) => {
    const context = { ...over, restoredShownNames: new Set(['Url']), restoredObservedProperties: { Url: 'https://a/' } };
    const args = { previous: { Url: 'https://a/' }, desired: { Url: 'a' }, live: { Url: 'https://a/' }, writeOnly: new Set<string>() };
    expect(unappliedDeclaredPaths(TYPE, { ...args, update: { context } } as never)).toHaveLength(left);
  });

  // The names and values of an environment are the user's own.
  it.each(['Variables', 'Tags', 'Parameters', 'EventPattern'])('takes no name for an ARN under %s', async (map) => {
    const sent = { [map]: { Queue: `${ARN}one` } };
    expect(await settles(sent, { [map]: { Queue: 'one' } })).toBe(false);
  });

  it.each([
    ['a document', { PolicyDocument: { Queue: `${ARN}one` } }, { PolicyDocument: { Queue: 'one' } }],
    ['a tag list', { Tags: [{ Queue: `${ARN}one` }] }, { Tags: [{ Queue: 'one' }] }],
    ['a key the user chose', { queue: `${ARN}one` }, { queue: 'one' }],
  ])('takes no name for an ARN in %s', async (_what, sent, shown) => {
    expect(await settles(sent, shown)).toBe(false);
  });

  it('sends again where AWS shows the ARN of another name', async () => {
    const { result, sends } = await confirm({ desired: { Queue: 'q' }, live: queue('other') });
    expect(result.heldNames).toBeUndefined();
    expect(sends).toBeGreaterThanOrEqual(1);
  });

  it('calls no name held that a read of the window left out', async () => {
    const live = (read: number): Bag => (read < 3 ? {} : { Description: 'Target' });
    const { result } = await confirm({ desired: { Description: 'Target' }, live });
    expect(result.heldNames ?? []).toEqual([]);
    // Shown again at another value, the window starts over.
    const again = (read: number): Bag =>
      read < 2 ? {} : { Description: read === 2 ? 'Other' : 'Target' };
    const later = await confirm({ desired: { Description: 'Target' }, live: again });
    expect(later.result.heldNames).toEqual(['Description']);
    const last = (read: number): Bag => (read < 3 ? {} : { Description: 'target' });
    const respelled = await confirm({
      desired: { Description: 'Target' },
      live: last,
      context: { attemptsKnown: new Set(['Description']) },
    });
    expect(respelled.result.confirmedLists ?? []).toEqual([]);
  });
});
