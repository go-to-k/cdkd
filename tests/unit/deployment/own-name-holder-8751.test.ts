/**
 * go-to-k/cdkd#8751: a replacement asking for the name of this stack's own old
 * copy, which an earlier deploy replaced and keeps in `supersededResources`.
 */
import { describe, expect, it } from 'vite-plus/test';
import {
  OWN_RECORD_READERS,
  ownStateRecordHolding,
  ownStateRecordRemedy,
  ownNameHolderAdvice,
  ownNameHolderWarnings,
  ownStateRecordNamed,
} from '../../../src/deployment/own-name-holder.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

const QUEUE = 'AWS::SQS::Queue';
const OLD = 'https://sqs.us-east-1.amazonaws.com/123456789012/app-qa';

const stateWith = (
  entries: Array<{ resourceType?: string; name?: unknown; physicalId?: string }>
): Pick<StackState, 'supersededResources'> => ({
  supersededResources: entries.map((e) => ({
    logicalId: 'NamedQ',
    supersededAt: 1,
    state: {
      physicalId: e.physicalId ?? OLD,
      resourceType: e.resourceType ?? QUEUE,
      properties: e.name === undefined ? {} : { QueueName: e.name },
      attributes: {},
      dependencies: [],
    },
  })),
});

const replacement = (
  desired: unknown,
  extra: Partial<ResourceChange> = {}
): ResourceChange => ({
  logicalId: 'NamedQ',
  changeType: 'UPDATE',
  resourceType: QUEUE,
  currentProperties: { QueueName: 'app-qb' },
  desiredProperties: { QueueName: desired },
  propertyChanges: [
    { path: 'QueueName', oldValue: 'app-qb', newValue: desired, requiresReplacement: true },
  ],
  ...extra,
});

describe('ownStateRecordNamed (#8751)', () => {
  it('finds the old copy holding the literal name asked for', () => {
    const state = stateWith([{ name: 'app-qa' }]);
    expect(ownStateRecordNamed(state, 'NamedQ', QUEUE, { QueueName: 'app-qa' })?.state.physicalId).toBe(
      OLD
    );
  });

  it.each([
    ['another name', stateWith([{ name: 'app-qc' }]), { QueueName: 'app-qa' }],
    ['another type', stateWith([{ resourceType: 'AWS::SNS::Topic', name: 'app-qa' }]), { QueueName: 'app-qa' }],
    ['a masked recorded name', stateWith([{ name: '***' }]), { QueueName: '***' }],
    ['an intrinsic desired name', stateWith([{ name: 'app-qa' }]), { QueueName: { Ref: 'X' } }],
    ['no superseded copies', { supersededResources: [] }, { QueueName: 'app-qa' }],
    ['a case-only difference', stateWith([{ name: 'App-QA' }]), { QueueName: 'app-qa' }],
  ])('answers nothing for %s', (_n, state, desired) => {
    expect(ownStateRecordNamed(state, 'NamedQ', QUEUE, desired)).toBeUndefined();
  });

  it('answers nothing for a type with no explicit name property', () => {
    const state = stateWith([{ resourceType: 'AWS::IAM::Policy', name: 'x' }]);
    expect(
      ownStateRecordNamed(state, 'NamedQ', 'AWS::IAM::Policy', { QueueName: 'x' })
    ).toBeUndefined();
  });
});

describe('ownNameHolderWarnings (#8751)', () => {
  const state = stateWith([{ name: 'app-qa' }]);

  it('warns for a replacement asking for the old copy name, naming cdkd rollback', () => {
    const [warning, ...rest] = ownNameHolderWarnings('MyStack', [replacement('app-qa')], state);
    expect(rest).toEqual([]);
    expect(warning).toContain('NamedQ (AWS::SQS::Queue) is replaced under a name a resource of this stack');
    expect(warning).toContain('cdkd rollback MyStack');
    expect(warning).toContain('Do not delete that copy by hand');
  });

  it.each([
    ['an in-place update', replacement('app-qa', {
      propertyChanges: [{ path: 'QueueName', oldValue: 'app-qb', newValue: 'app-qa', requiresReplacement: false }],
    })],
    ['a create', replacement('app-qa', { changeType: 'CREATE' })],
    ['a replacement under another name', replacement('app-qz')],
  ])('stays quiet for %s', (_n, change) => {
    expect(ownNameHolderWarnings('MyStack', [change], state)).toEqual([]);
  });

  it('stays quiet without superseded copies', () => {
    expect(ownNameHolderWarnings('MyStack', [replacement('app-qa')], {})).toEqual([]);
  });
});

// Class closure (recurrence of #5143): every container of the state record is
// searched, and each one's remedy names the holder as this stack's own.
describe('ownStateRecordHolding over every state container (#8751)', () => {
  const containers = Object.keys(OWN_RECORD_READERS);
  const record = (resourceType: string, physicalId: string) => ({
    physicalId,
    resourceType,
    properties: {},
    attributes: {},
    dependencies: [],
  });
  const hostWith = (container: string, state: ReturnType<typeof record>) =>
    ({
      resources: container === 'resources' ? { Other: state } : {},
      supersededResources:
        container === 'supersededResources' ? [{ logicalId: 'Other', supersededAt: 1, state }] : [],
      orphans: container === 'orphans' ? [{ logicalId: 'Other', orphanedAt: 1, state }] : [],
    }) as never;

  it('has a reader per container and nothing else', () => {
    expect([...containers].sort()).toEqual(['orphans', 'resources', 'supersededResources']);
  });

  it.each(containers)('finds a holder in %s and names it as this stack\'s', (container) => {
    const found = ownStateRecordHolding(hostWith(container, record(QUEUE, OLD)), QUEUE, (id) => id === OLD);
    expect(found?.container).toBe(container);
    const remedy = ownStateRecordRemedy(found!, 'MyStack');
    expect(remedy).toContain('Other');
    expect(remedy).toContain('The holder is');
  });

  it.each(containers.flatMap((c) => [[c, 'another type'], [c, 'another id']]))(
    'finds nothing in %s for %s',
    (container, variant) => {
      const state =
        variant === 'another type' ? record('AWS::SNS::Topic', OLD) : record(QUEUE, `${OLD}-x`);
      expect(ownStateRecordHolding(hostWith(container, state), QUEUE, (id) => id === OLD)).toBeUndefined();
    }
  );

  it('skips malformed rows rather than reading them', () => {
    const host = {
      resources: { Bad: null },
      supersededResources: [{ logicalId: 1 }, null],
      orphans: 'not a list',
    } as never;
    expect(ownStateRecordHolding(host, QUEUE, () => true)).toBeUndefined();
  });
});

describe('ownStateRecordNamed and ownNameHolderAdvice by container (#8751)', () => {
  const named = (name: string) => ({
    physicalId: `id-${name}`,
    resourceType: QUEUE,
    properties: { QueueName: name },
    attributes: {},
    dependencies: [],
  });

  it("skips the replaced resource's own live record, which holds the old name", () => {
    const host = { resources: { NamedQ: named('app-qa') } };
    expect(ownStateRecordNamed(host, 'NamedQ', QUEUE, { QueueName: 'app-qa' })).toBeUndefined();
  });

  it.each([
    ['resources', { resources: { Other: named('app-qa') } }, 'of this same stack'],
    ['supersededResources', { supersededResources: [{ logicalId: 'Other', supersededAt: 1, state: named('app-qa') }] }, 'own old copy'],
    ['orphans', { orphans: [{ logicalId: 'Other', orphanedAt: 1, state: named('app-qa') }] }, 'orphan record'],
  ])('advises on a holder named in %s', (container, host, phrase) => {
    expect(ownStateRecordNamed(host as never, 'NamedQ', QUEUE, { QueueName: 'app-qa' })?.container).toBe(container);
    const advice = ownNameHolderAdvice(host as never, 'MyStack', 'NamedQ', QUEUE, { QueueName: 'app-qa' });
    expect(advice).toContain("This stack's state records a resource under that name");
    expect(advice).toContain(phrase);
  });

  it('gives no advice when no record holds the name', () => {
    expect(ownNameHolderAdvice({ resources: {} }, 'MyStack', 'NamedQ', QUEUE, { QueueName: 'app-qa' })).toBeUndefined();
    expect(ownNameHolderAdvice(undefined, 'MyStack', 'NamedQ', QUEUE, { QueueName: 'app-qa' })).toBeUndefined();
  });
});
