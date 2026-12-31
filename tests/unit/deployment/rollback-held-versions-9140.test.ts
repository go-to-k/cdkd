/**
 * go-to-k/cdkd#9140: a revert mints one more version of a versioned resource. The record names the
 * new version and the earlier ones with the same content, so an unchanged reader compares equal and
 * a new one gets the current version. Every row of
 * `OWNER_VERSION_ATTRS` runs through each entry point that records a revert.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { buildStackState } from '../../../src/cli/commands/import/stack-state.js';
import { TemplateParser } from '../../../src/analyzer/template-parser.js';
import fc from 'fast-check';
import { findChangedDeferredExports } from '../../../src/deployment/export-change-guard.js';
import { applyRevertUpdate } from '../../../src/cli/commands/drift/revert-apply.js';
import type { ApplyRevertUpdateArgs } from '../../../src/cli/commands/drift/revert-outcome.js';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { recordAfterRollbackUpdate } from '../../../src/deployment/rollback-executor/replay-retry.js';
import {
  OWNER_VERSION_ATTRS,
  derivedAttrRows,
  movedAttrLifetime,
} from '../../../src/analyzer/diff-calculator/moved-attr-lifetime.js';
import { UNMEASURED_IN_PLACE_ATTRS } from '../../../src/analyzer/diff-calculator/in-place-cc-derived-attrs.generated.js';
import { UPDATABLE_IDENTIFIER_FIELDS } from '../../../src/provisioning/cloud-control/moved-identifier.js';
import {
  heldVersionSources,
  holdVersion,
  withoutUnheldVersions,
 versionsAfterUpdate } from '../../../src/deployment/same-content-versions.js';
import type { ResourceState } from '../../../src/types/state.js';
import type { ResourceUpdateResult } from '../../../src/types/resource.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

const ENTRY_POINTS = ['rollback', 'failed-update revert', 'drift --revert'] as const;
type EntryPoint = (typeof ENTRY_POINTS)[number];
type Bag = Record<string, unknown>;
type Attributes = Bag;

const record = (type: string, value: string, attributes: Attributes): ResourceState => ({
  physicalId: 'phys',
  resourceType: type,
  properties: { Setting: value },
  attributes,
  dependencies: [],
});

type Recorded = Pick<ResourceState, 'attributes' | 'sameContentVersions'>;

/** What the record holds after one revert that answered `result`. */
async function revertThrough(
  entry: EntryPoint,
  type: string,
  before: Recorded,
  forward: Attributes,
  result: ResourceUpdateResult
): Promise<Recorded> {
  const earlier = { ...record(type, 'old', {}), ...before };
  const update = vi.fn(() => Promise.resolve(result));
  if (entry === 'drift --revert') {
    const reRecordedByLogicalId = new Map<string, Recorded>();
    await applyRevertUpdate({
      logger,
      tally: { totalFailed: 0, totalUnsupported: 0, totalSucceeded: 0, totalUnresolvable: 0, reverted: [] },
      report: { stackName: 'S', region: 'us-east-1', state: { resources: {} } },
      narrowedByLogicalId: new Map(),
      reRecordedByLogicalId,
      settledByRevert: new Map(),
      outcome: {
        kind: 'drifted',
        logicalId: 'R',
        resourceType: type,
        changes: [],
        awsProperties: { Setting: 'drifted' },
        uncertifiedPaths: [],
      },
      stateResource: earlier,
      provider: { create: vi.fn(), update, delete: vi.fn() },
      secrets: new Map<string, string>(),
      revertBaseline: { Setting: 'old' },
      newProperties: { Setting: 'old' },
    } as unknown as ApplyRevertUpdateArgs);
    expect(update).toHaveBeenCalledOnce();
    return reRecordedByLogicalId.get('R') ?? before;
  }
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider: { update }, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
  const op = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: type,
    physicalId: 'phys',
    previousState: earlier,
  };
  const state = { R: record(type, 'new', forward) };
  const outcome =
    entry === 'rollback'
      ? await replayRollback([op as unknown as CompletedOperation], state, 'S', ctx)
      : await replayFailedOperations([op as unknown as FailedOperation], state, 'S', ctx);
  expect(outcome.failures).toBe(0);
  expect(update).toHaveBeenCalledOnce();
  return state.R;
}

const SHAPES = ['flat', 'nested'] as const;
type Shape = (typeof SHAPES)[number];

function bagOf(attribute: string, shape: Shape, value: unknown): Attributes {
  if (shape === 'flat') return { [attribute]: value };
  return attribute
    .split('.')
    .reduceRight<unknown>((inner, key) => ({ [key]: inner }), value) as Attributes;
}

const ROWS = Object.entries(OWNER_VERSION_ATTRS).flatMap(([type, attributes]) =>
  attributes.flatMap((attribute) =>
    SHAPES.filter((shape) => shape === 'flat' || attribute.includes('.')).map((shape) => ({
      type,
      attribute,
      shape,
    }))
  )
);
const CASES = ROWS.flatMap((row) => ENTRY_POINTS.map((entry) => ({ ...row, entry })));

const inPlace = (attributes: Attributes): ResourceUpdateResult => ({
  physicalId: 'phys',
  wasReplaced: false,
  attributes,
});

const recordedOf = (one: Recorded): Recorded => ({
  attributes: one.attributes,
  ...(one.sameContentVersions && { sameContentVersions: one.sameContentVersions }),
});

describe('a revert records the versions with the same content (#9140)', () => {
  it('covers every row through every entry point', () => {
    expect(CASES.length).toBeGreaterThanOrEqual(100);
  });

  describe.each(CASES)('$type $attribute ($shape) by $entry', ({ type, attribute, shape, entry }) => {
    const bag = (value: unknown): Attributes => bagOf(attribute, shape, value);
    const through = async (before: Recorded, result: ResourceUpdateResult) =>
      recordedOf(await revertThrough(entry, type, before, bag('2'), result));
    const versions = (current: string, earlier: string[]) => ({
      sameContentVersions: { [attribute]: { current, earlier } },
    });

    it('records the returned version and names the earlier one', async () => {
      expect(await through({ attributes: bag('1') }, inPlace(bag('3')))).toEqual({
        attributes: bag('3'),
        ...versions('3', ['1']),
      });
      expect(await through({ attributes: bag(1) }, inPlace(bag(3)))).toEqual({
        attributes: bag(3),
        ...versions('3', ['1']),
      });
    });

    it('adds to the earlier ones over a second revert', async () => {
      expect(
        await through({ attributes: bag('3'), ...versions('3', ['1']) }, inPlace(bag('5')))
      ).toEqual({ attributes: bag('5'), ...versions('5', ['1', '3']) });
    });

    it('starts again when another writer moved the attribute', async () => {
      expect(
        await through({ attributes: bag('4'), ...versions('3', ['1']) }, inPlace(bag('6')))
      ).toEqual({ attributes: bag('6'), ...versions('6', ['4']) });
    });

    it('names nothing when the earlier record has no version it can serve', async () => {
      for (const attributes of [{}, bag(''), bag('***')]) {
        expect(await through({ attributes }, inPlace(bag('3')))).toEqual({ attributes: bag('3') });
      }
    });

    it('names nothing after a version that was not the declared content', async () => {
      expect(
        await through({ attributes: bag('3'), ...versions('3', []) }, inPlace(bag('5')))
      ).toEqual({ attributes: bag('5') });
    });

    it('names nothing for a resource the revert replaced', async () => {
      const after = await through(
        { attributes: bag('1'), ...versions('1', ['0']) },
        { ...inPlace(bag('3')), wasReplaced: true }
      );
      expect(after).toEqual({ attributes: bag('3') });
    });
  });

  const LT = 'AWS::EC2::LaunchTemplate';
  const versions = (n: string): Attributes => ({ LatestVersionNumber: n });
  const held = record(LT, 'old', versions('1'));

  it.each<[string, Partial<ResourceState>, Record<string, unknown> | undefined, unknown]>([
    ['the same content', {}, { Setting: 'old' }, { current: '3', earlier: ['1'] }],
    ['other content', {}, { Setting: 'accepted' }, { current: '3', earlier: [] }],
    ['one more member', {}, { Setting: 'old', More: 1 }, { current: '3', earlier: [] }],
    ['nothing known', {}, undefined, { current: '3', earlier: [] }],
    ['an unsettled record', { unsettledProperties: ['Setting'] }, { Setting: 'old' }, undefined],
    ['another copy', { physicalId: 'other' }, { Setting: 'old' }, undefined],
  ])('sending %s', (_name, extra, sent, expected) => {
    const next = recordAfterRollbackUpdate(held, inPlace(versions('3')), undefined, {
      held: { ...held, ...extra },
      sent,
    });
    expect(next.attributes).toEqual(versions('3'));
    expect(next.sameContentVersions?.['LatestVersionNumber']).toEqual(expected);
  });

  it('names nothing when a dependent value in the content moved', () => {
    const moved = record(LT, 'arn:job:3', versions('1'));
    const next = recordAfterRollbackUpdate(moved, inPlace(versions('3')), undefined, {
      held: record(LT, 'arn:job:1', versions('1')),
      sent: { Setting: 'arn:job:3' },
    });
    expect(next.sameContentVersions).toBeUndefined();
    expect(next.attributes).toEqual(versions('3'));
  });

  it.each([
    ['its own revert sends the moved value', true],
    ['the rollback sends it the moved value', false],
  ])('names nothing when a job definition it reads moved: %s', async (_name, reverted) => {
    const JD = 'AWS::Batch::JobDefinition';
    const arn = (n: number) => `arn:aws:batch:us-east-1:123456789012:job-definition/jd:${n}`;
    const jd = (n: number, setting: string): ResourceState => ({
      ...record(JD, setting, { JobDefinitionArn: arn(n) }),
      physicalId: 'jd',
    });
    const sm = (jobArn: string, revision: string): ResourceState => ({
      ...record('AWS::StepFunctions::StateMachine', jobArn, { StateMachineRevisionId: revision }),
      dependencies: ['Jd'],
    });
    const opOf = (logicalId: string, previousState: ResourceState) =>
      ({
        logicalId,
        changeType: 'UPDATE',
        resourceType: previousState.resourceType,
        physicalId: previousState.physicalId,
        previousState,
      }) as unknown as CompletedOperation;
    const state: Record<string, ResourceState> = {
      Jd: jd(2, 'new'),
      Sm: reverted ? sm(arn(2), 'r2') : sm(arn(1), 'r1'),
    };
    const update = vi.fn((logicalId: string, _id: string, _type: string, sent: Bag) =>
      Promise.resolve(
        logicalId === 'Jd'
          ? { physicalId: 'jd', wasReplaced: false, attributes: { JobDefinitionArn: arn(3) } }
          : inPlace({ StateMachineRevisionId: `r3-${String(sent['Setting'])}` })
      )
    );
    const ops = [opOf('Jd', jd(1, 'old')), ...(reverted ? [opOf('Sm', sm(arn(1), 'r1'))] : [])];
    const ctx: RollbackExecutorContext = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider: { update }, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
    await replayRollback(ops, state, 'S', ctx, { reversalUpstreams: reverted ? [] : ['Jd'] });
    const sentToSm = update.mock.calls.filter(([id]) => id === 'Sm').map((call) => call[3]);
    expect(sentToSm).toEqual([{ Setting: arn(3) }]);
    expect(state['Sm']!.attributes).toEqual({ StateMachineRevisionId: `r3-${arn(3)}` });
    expect(state['Sm']!.sameContentVersions).toBeUndefined();
  });

  it('names nothing after `drift --accept` and `drift --revert` sent other content', () => {
    const accepted = recordAfterRollbackUpdate(held, inPlace(versions('3')), undefined, {
      held,
      sent: { Setting: 'accepted' },
    });
    const rolledBack = recordAfterRollbackUpdate(accepted, inPlace(versions('5')), undefined, {
      held: accepted,
      sent: { Setting: 'old' },
    });
    expect(heldVersionSources({ Lt: accepted })?.has('Lt.LatestVersionNumber')).toBe(false);
    expect(rolledBack.sameContentVersions).toBeUndefined();
  });

  it.each<[string, string, string, boolean]>([
    ['keeps the entry of the same resource and version', 'lt-1', '3', true],
    ['drops the entry of another version', 'lt-1', '4', false],
    ['drops the entry of another resource', 'lt-2', '3', false],
  ])('an import %s', (_name, physicalId, live, kept) => {
    const sameContentVersions = { LatestVersionNumber: { current: '3', earlier: ['1'] } };
    const prior = { ...held, physicalId: 'lt-1', attributes: versions('3'), sameContentVersions };
    const row = {
      logicalId: 'Lt',
      resourceType: LT,
      outcome: 'imported' as const,
      physicalId,
      attributes: versions(live),
    };
    const saved = buildStackState(
      'S',
      'us-east-1',
      [row],
      new TemplateParser(),
      { Resources: { Lt: { Type: LT, Properties: held.properties } } },
      { version: 19, stackName: 'S', resources: { Lt: prior }, outputs: {}, lastModified: 1 },
      false
    );
    expect(saved.resources['Lt']!.sameContentVersions).toEqual(kept ? sameContentVersions : undefined);
  });

  it('takes the new version when the failed update runs on another copy than the journal names', async () => {
    const state = { R: record(LT, 'new', versions('2')) };
    const update = vi.fn(() => Promise.resolve(inPlace(versions('3'))));
    const op = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: LT,
      physicalId: 'phys',
      previousState: { ...held, physicalId: 'earlier' },
    };
    await replayFailedOperations([op as unknown as FailedOperation], state, 'S', {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider: { update }, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    });
    expect(update).toHaveBeenCalledOnce();
    expect(state.R).toMatchObject({ physicalId: 'phys', attributes: versions('3') });
    expect(state.R.sameContentVersions).toBeUndefined();
  });

  // The property twin of UnmovedReaderKept and NewReaderCurrent in specs/tla/reverted-version.
  it('keeps a reader until a change is applied, over any run of deploys', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom('deploy', 'failed deploy', 'drift --revert'), { maxLength: 8 }),
        async (steps) => {
          let live = 1;
          let recorded: Recorded = { attributes: versions('1') };
          let reader = '1';
          for (const step of steps) {
            if (step === 'deploy') {
              recorded = { attributes: versions(String(++live)) };
            } else {
              const entry = step === 'failed deploy' ? 'rollback' : 'drift --revert';
              const forward = versions(String(++live));
              const minted = inPlace(versions(String(++live)));
              recorded = await revertThrough(entry, LT, recorded, forward, minted);
            }
            const now = recorded.attributes!['LatestVersionNumber'] as string;
            expect(now).toBe(String(live));
            const next = (await planned(recorded, reader)) as string;
            expect(next).toBe(step === 'deploy' ? now : reader);
            reader = next;
            const pruned = withoutUnheldVersions(
              { Lt: { ...held, ...recorded }, R: { ...held, properties: { V: reader }, dependencies: ['Lt'] } },
              { outputs: {} }
            );
            recorded = pruned['Lt']!;
            expect(recorded.sameContentVersions?.['LatestVersionNumber']?.earlier ?? [reader]).toEqual([reader]);
          }
        }
      ),
      { numRuns: 60 }
    );
  });
});

const GET_ATT = { 'Fn::GetAtt': ['Lt', 'LatestVersionNumber'] };

/** What an unchanged reader that holds `reader` would send. */
async function planned(producer: Recorded, reader: unknown, raw: unknown = GET_ATT): Promise<unknown> {
  const Lt = { ...record('AWS::EC2::LaunchTemplate', 'old', {}), ...producer };
  const now = String(Lt.attributes!['LatestVersionNumber'] ?? '$Latest');
  return holdVersion(raw, await resolveWith(now)(raw), reader, heldVersionSources({ Lt }), resolveWith(now));
}

/** Resolves the intrinsics these rows use, with `now` as the current version. */
const resolveWith =
  (now: string) =>
  (value: unknown): Promise<unknown> => {
    const walk = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(walk);
      if (node === null || typeof node !== 'object') return node;
      const bag = node as Record<string, unknown>;
      if ('Fn::GetAtt' in bag) return now;
      if ('Fn::Join' in bag) return (walk((bag['Fn::Join'] as unknown[])[1]) as string[]).join('');
      if ('Fn::If' in bag) return walk((bag['Fn::If'] as unknown[])[1]);
      if ('Fn::Sub' in bag) {
        const arg = bag['Fn::Sub'];
        const text = (Array.isArray(arg) ? arg[0] : arg) as string;
        return text.replaceAll('${Lt.LatestVersionNumber}', now);
      }
      return Object.fromEntries(Object.entries(bag).map(([key, one]) => [key, walk(one)]));
    };
    return Promise.resolve(walk(value));
  };

describe('what an unchanged reader keeps (#9140)', () => {
  const reverted: Recorded = {
    attributes: { LatestVersionNumber: '5' },
    sameContentVersions: { LatestVersionNumber: { current: '5', earlier: ['1', '3'] } },
  };
  const sub = '${Lt.LatestVersionNumber}';

  it.each<[string, unknown, unknown, unknown]>([
    ['an attribute', GET_ATT, '1', '1'],
    ['a later earlier version', GET_ATT, '3', '3'],
    ['a number the record coerced', GET_ATT, 1, 1],
    ['the dotted spelling', { 'Fn::GetAtt': 'Lt.LatestVersionNumber' }, '1', '1'],
    ['a Sub', { 'Fn::Sub': `v${sub}` }, 'v1', 'v1'],
    ['a Sub with variables', { 'Fn::Sub': [`v${sub}`, {}] }, 'v1', 'v1'],
    ['a Join', { 'Fn::Join': ['', ['v', GET_ATT]] }, 'v1', 'v1'],
    ['an If', { 'Fn::If': ['C', { V: GET_ATT, Size: 2 }, 'x'] }, { V: '1', Size: 1 }, { V: '1', Size: 2 }],
    ['one member of a bag', { V: GET_ATT, Size: 2 }, { V: '1', Size: 1 }, { V: '1', Size: 2 }],
    ['a list', [{ V: GET_ATT }, { V: '5' }], [{ V: '3' }, { V: '1' }], [{ V: '3' }, { V: '5' }]],
    ['a version of other content', GET_ATT, '2', '5'],
    ['the current version', GET_ATT, '5', '5'],
    ['a literal version', '5', '1', '5'],
    ['a reader that recorded nothing', GET_ATT, undefined, '5'],
    ['a masked reader', GET_ATT, '***', '5'],
    ['an escaped Sub', { 'Fn::Sub': '${!Lt.LatestVersionNumber}5' }, '${!Lt.LatestVersionNumber}1', '${!Lt.LatestVersionNumber}5'],
  ])('%s', async (_name, raw, reader, expected) => {
    expect(await planned(reverted, reader, raw)).toEqual(expected);
  });

  it('moves every reader when the entry is not about the recorded version', async () => {
    const LatestVersionNumber = '6';
    expect(await planned({ ...reverted, attributes: { LatestVersionNumber } }, '1')).toBe('6');
  });

  it.each<[string, unknown]>([
    ['a string', 'x'],
    ['a null entry', { LatestVersionNumber: null }],
    ['no list', { LatestVersionNumber: { current: '5', earlier: '1' } }],
    ['a list of numbers', { LatestVersionNumber: { current: '5', earlier: [1] } }],
  ])('ignores a malformed field: %s', async (_name, sameContentVersions) => {
    const malformed = { ...reverted, sameContentVersions } as unknown as Recorded;
    expect(await planned(malformed, '1')).toBe('5');
  });

  it.each<[string, unknown, unknown]>([
    ['keeps a recorded number', '1', '1'],
    ['serves a reader without one', undefined, '$Latest'],
    ['serves a reader of another word', 'x', '$Latest'],
  ])('%s when the number could not be read', async (_name, reader, expected) => {
    expect(await planned({ attributes: {} }, reader)).toBe(expected);
  });

  it('asks nothing for a stack no revert touched', async () => {
    const Lt = record('AWS::EC2::LaunchTemplate', 'old', {
      LatestVersionNumber: '1',
      DefaultVersionNumber: '1',
    });
    expect(heldVersionSources({ Lt })).toBeUndefined();
    const resolve = vi.fn();
    expect(await holdVersion(GET_ATT, '1', '0', heldVersionSources({ Lt }), resolve)).toBe('1');
    expect(resolve).not.toHaveBeenCalled();
  });

  it('resolves again only the members that read the version', async () => {
    const Lt = { ...record('AWS::EC2::LaunchTemplate', 'old', {}), ...reverted };
    const raw = { V: GET_ATT, Imported: { 'Fn::ImportValue': 'x' }, L: [GET_ATT, 'y'] };
    const resolve = vi.fn(resolveWith('5'));
    const now = { V: '5', Imported: 'z', L: ['5', 'y'] };
    const recorded = { V: '1', Imported: 'z', L: ['1', 'y'] };
    expect(await holdVersion(raw, now, recorded, heldVersionSources({ Lt }), resolve)).toEqual(recorded);
    for (const [value] of resolve.mock.calls) expect(value).not.toHaveProperty('Imported');
  });

  it.each<[string, Recorded, string[]]>([
    ['the producer did not move', reverted, []],
    ['the producer moved', { attributes: { LatestVersionNumber: '6' } }, ['V']],
  ])('compares an export after the updates when %s', async (_name, producer, expected) => {
    const Lt = { ...record('AWS::EC2::LaunchTemplate', 'old', {}), ...producer };
    const changed = await findChangedDeferredExports(
      [{ exportName: 'V', reason: 'deferred', value: GET_ATT }],
      { outputs: { V: '1' } },
      resolveWith(String(producer.attributes!['LatestVersionNumber'])),
      { Lt }
    );
    expect(changed.map(({ exportName }) => exportName)).toEqual(expected);
  });

  it.each<[string, unknown, unknown, string[]]>([
    ['a reader', { V: '1' }, {}, ['1']],
    ['a reader through text', { V: 'lt-1:3' }, {}, ['1', '3']],
    ['an output', {}, { Out: '3' }, ['3']],
    ['no one', { V: '31' }, {}, []],
    ['a damaged text output bag', {}, 'v3', []],
    ['a damaged list output bag', {}, ['3', null], ['3']],
    ['a reader beside no output bag', { V: '1' }, null, ['1']],
  ])('keeps the versions held by %s', (_name, properties, outputs, expected) => {
    const Lt = { ...record('AWS::EC2::LaunchTemplate', 'old', {}), ...reverted };
    const R = { ...record('AWS::EC2::Instance', '', {}), properties, dependencies: ['Lt'] };
    const next = withoutUnheldVersions({ Lt, R } as never, { outputs } as never)['Lt']!;
    expect(next.sameContentVersions?.['LatestVersionNumber']?.earlier ?? []).toEqual(expected);
    expect(next.sameContentVersions === undefined).toBe(expected.length === 0);
  });
});

describe('a version an in-place update did not move (#9140)', () => {
  const claim = { LatestVersionNumber: { current: '5', earlier: ['1'] } };
  const none = { LatestVersionNumber: { current: '5', earlier: [] } };
  it.each<[string, Record<string, unknown>, Partial<ResourceState>, unknown]>([
    ['tags alone', { A: 1, Tags: ['x'] }, {}, claim],
    ['another property', { A: 2 }, {}, none],
    ['a removed property', {}, {}, none],
    ['tags beside an unsettled property', { A: 1, Tags: ['x'] }, { unsettledProperties: ['A'] }, none],
  ])('is claimed as before only after %s', (_name, sent, extra, expected) => {
    const previous: ResourceState = {
      ...record('AWS::EC2::LaunchTemplate', 'old', { LatestVersionNumber: '5' }),
      properties: { A: 1 },
      sameContentVersions: claim,
      ...extra,
    };
    expect(versionsAfterUpdate(previous, previous, sent)).toEqual({ sameContentVersions: expected });
  });
});

describe('the attributes a revert keeps (#9140)', () => {
  const staysUsable = derivedAttrRows().filter(
    (row) => movedAttrLifetime(row.type, row.attribute, row.source) === 'stays-usable'
  );
  const isKept = (type: string, attribute: string): boolean =>
    (OWNER_VERSION_ATTRS[type] ?? []).includes(attribute);
  // No rule settles these, so `derivedAttrRows` leaves them out.
  const unmeasuredVersions = Object.entries(UNMEASURED_IN_PLACE_ATTRS).flatMap(([type, attributes]) =>
    attributes
      .filter((attribute) => /version|revision|generation/i.test(attribute))
      .map((attribute) => ({ type, attribute }))
  );

  it('names only attributes whose earlier value stays usable', () => {
    const known = new Set(
      [
        ...staysUsable,
        ...unmeasuredVersions.filter(
          (row) => movedAttrLifetime(row.type, row.attribute, 'generated') === 'stays-usable'
        ),
      ].map((row) => `${row.type}.${row.attribute}`)
    );
    const kept = Object.entries(OWNER_VERSION_ATTRS).flatMap(([type, attributes]) =>
      attributes.map((attribute) => `${type}.${attribute}`)
    );
    expect(kept.filter((key) => !known.has(key))).toEqual([]);
  });

  it('names no type whose identifier an update can move', () => {
    expect(Object.keys(OWNER_VERSION_ATTRS).filter((type) => UPDATABLE_IDENTIFIER_FIELDS.has(type))).toEqual([]);
  });

  // Not versions a reader can pin: a version-of-a-version type replaces or never moves, an engine or
  // software version is the service's, a revision's description and time name no revision, a scaling plan's
  // version is part of its id, and the S3 Files number is only the token its next update must send.
  it('leaves exactly the reviewed version attributes no rule settles', () => {
    const left = unmeasuredVersions
      .filter((row) => !isKept(row.type, row.attribute))
      .map((row) => `${row.type}.${row.attribute}`)
      .sort();
    expect(left).toMatchInlineSnapshot(`
      [
        "AWS::Athena::WorkGroup.WorkGroupConfiguration.EngineVersion.EffectiveEngineVersion",
        "AWS::Athena::WorkGroup.WorkGroupConfigurationUpdates.EngineVersion.EffectiveEngineVersion",
        "AWS::AutoScalingPlans::ScalingPlan.ScalingPlanVersion",
        "AWS::IoT::SoftwarePackageVersion.PackageVersionArn",
        "AWS::Lex::BotVersion.BotVersion",
        "AWS::MSK::Configuration.LatestRevision.CreationTime",
        "AWS::MSK::Configuration.LatestRevision.Description",
        "AWS::OpenSearchService::Domain.ServiceSoftwareOptions.CurrentVersion",
        "AWS::OpenSearchService::Domain.ServiceSoftwareOptions.NewVersion",
        "AWS::RDS::CustomDBEngineVersion.DBEngineVersionArn",
        "AWS::S3Files::FileSystem.SynchronizationConfiguration.LatestVersionNumber",
        "AWS::SageMaker::ImageVersion.ImageVersionArn",
        "AWS::SageMaker::ImageVersion.Version",
        "AWS::Wisdom::MessageTemplateVersion.MessageTemplateVersionArn",
        "AWS::Wisdom::MessageTemplateVersion.MessageTemplateVersionNumber",
      ]
    `);
  });

  // A new row fails here until it is added to OWNER_VERSION_ATTRS or reviewed into this list: a version
  // an update deletes (ManagedPolicy.DefaultVersionId), one a revert does not mint
  // (LaunchTemplate.DefaultVersionNumber), a value that is no version of the owner.
  it('leaves exactly the reviewed rows to the value the revert answers', () => {
    const left = staysUsable
      .filter((row) => !isKept(row.type, row.attribute))
      .map((row) => `${row.type}.${row.attribute}`)
      .sort();
    expect(left).toMatchInlineSnapshot(`
      [
        "AWS::ARCRegionSwitch::Plan.Version",
        "AWS::AmazonMQ::Broker.ConfigurationRevision",
        "AWS::AmazonMQ::Broker.EngineVersionCurrent",
        "AWS::AppConfig::Extension.VersionNumber",
        "AWS::AppTest::TestCase.LatestVersion",
        "AWS::AppTest::TestCase.TestCaseVersion",
        "AWS::Bedrock::Agent.AgentVersion",
        "AWS::Bedrock::AutomatedReasoningPolicy.Version",
        "AWS::Bedrock::Flow.Version",
        "AWS::Bedrock::Guardrail.Version",
        "AWS::Bedrock::Prompt.Version",
        "AWS::BedrockAgentCore::HarnessEndpoint.LiveVersion",
        "AWS::BedrockAgentCore::RuntimeEndpoint.LiveVersion",
        "AWS::BedrockAgentCore::RuntimeEndpoint.TargetVersion",
        "AWS::CloudExtensions::ProfileEntry.LatestVersion",
        "AWS::CloudExtensions::ProfileEntry.ResolvedVersion",
        "AWS::CloudTrail::Trail.SnsTopicArn",
        "AWS::CodePipeline::Pipeline.Version",
        "AWS::CodeStarConnections::SyncConfiguration.OwnerId",
        "AWS::CodeStarConnections::SyncConfiguration.ProviderType",
        "AWS::CodeStarConnections::SyncConfiguration.RepositoryName",
        "AWS::ComputeOptimizer::AutomationRule.RuleRevision",
        "AWS::Connect::DataTable.LockVersion",
        "AWS::Connect::DataTableAttribute.LockVersion",
        "AWS::DSQL::Cluster.PolicyVersion",
        "AWS::DataSync::LocationAzureBlob.LocationUri",
        "AWS::DataSync::LocationEFS.LocationUri",
        "AWS::DataSync::LocationFSxLustre.LocationUri",
        "AWS::DataSync::LocationFSxONTAP.LocationUri",
        "AWS::DataSync::LocationFSxOpenZFS.LocationUri",
        "AWS::DataSync::LocationFSxWindows.LocationUri",
        "AWS::DataSync::LocationHDFS.LocationUri",
        "AWS::DataSync::LocationNFS.LocationUri",
        "AWS::DataSync::LocationObjectStorage.LocationUri",
        "AWS::DataSync::LocationS3.LocationUri",
        "AWS::DataSync::LocationSMB.LocationUri",
        "AWS::DataZone::FormType.Revision",
        "AWS::DevOpsAgent::Asset.Version",
        "AWS::EC2::FcaPolicy.LatestVersion",
        "AWS::EC2::FcaPolicy.VersionExpectedEffectiveAt",
        "AWS::EC2::LaunchTemplate.DefaultVersionNumber",
        "AWS::EC2::PrefixList.Version",
        "AWS::EKS::Capability.Version",
        "AWS::ElastiCache::ServerlessCache.FullEngineVersion",
        "AWS::EventSchemas::Schema.VersionCreatedDate",
        "AWS::FSx::FileSystem.OntapInterclusterIpAddresses",
        "AWS::IAM::ManagedPolicy.DefaultVersionId",
        "AWS::IAM::OIDCProvider.IdentityStoreArn",
        "AWS::IAM::SAMLProvider.IdentityStoreArn",
        "AWS::ImageBuilder::Image.LatestVersion",
        "AWS::ImageBuilder::Image.LatestVersion.Arn",
        "AWS::ImageBuilder::Image.LatestVersion.Major",
        "AWS::ImageBuilder::Image.LatestVersion.Minor",
        "AWS::ImageBuilder::Image.LatestVersion.Patch",
        "AWS::Invoicing::ProcurementPortalPreference.Version",
        "AWS::IoT::FleetMetric.Version",
        "AWS::IoT::Stream.StreamVersion",
        "AWS::Lambda::MicrovmImage.LatestFailedImageVersion",
        "AWS::Lambda::RuntimeAlias.RuntimeVersionArn",
        "AWS::LicenseManager::Grant.Version",
        "AWS::LicenseManager::License.Version",
        "AWS::Logs::DeliverySource.ResourceArns",
        "AWS::MSK::ClusterPolicy.CurrentVersion",
        "AWS::MSK::Replicator.CurrentVersion",
        "AWS::NetworkSecurityManager::Deployment.Version",
        "AWS::NetworkSecurityManager::Policy.Version",
        "AWS::NetworkSecurityManager::Rule.Version",
        "AWS::NetworkSecurityManager::Scope.Version",
        "AWS::NetworkSecurityManager::Template.Version",
        "AWS::ODB::AutonomousDatabaseBackup.DbVersion",
        "AWS::QuickSight::Brand.VersionStatus",
        "AWS::QuickSight::Dashboard.Version",
        "AWS::QuickSight::Dashboard.Version.CreatedTime",
        "AWS::QuickSight::Dashboard.Version.DataSetArns",
        "AWS::QuickSight::Dashboard.Version.Description",
        "AWS::QuickSight::Dashboard.Version.Errors",
        "AWS::QuickSight::Dashboard.Version.Sheets",
        "AWS::QuickSight::Dashboard.Version.SourceEntityArn",
        "AWS::QuickSight::Dashboard.Version.Status",
        "AWS::QuickSight::Dashboard.Version.ThemeArn",
        "AWS::QuickSight::Template.Version",
        "AWS::QuickSight::Template.Version.CreatedTime",
        "AWS::QuickSight::Template.Version.DataSetConfigurations",
        "AWS::QuickSight::Template.Version.Description",
        "AWS::QuickSight::Template.Version.Errors",
        "AWS::QuickSight::Template.Version.Sheets",
        "AWS::QuickSight::Template.Version.SourceEntityArn",
        "AWS::QuickSight::Template.Version.Status",
        "AWS::QuickSight::Template.Version.ThemeArn",
        "AWS::QuickSight::Theme.Version",
        "AWS::QuickSight::Theme.Version.BaseThemeId",
        "AWS::QuickSight::Theme.Version.Configuration",
        "AWS::QuickSight::Theme.Version.Configuration.DataColorPalette",
        "AWS::QuickSight::Theme.Version.Configuration.Sheet",
        "AWS::QuickSight::Theme.Version.Configuration.Typography",
        "AWS::QuickSight::Theme.Version.Configuration.UIColorPalette",
        "AWS::QuickSight::Theme.Version.CreatedTime",
        "AWS::QuickSight::Theme.Version.Description",
        "AWS::QuickSight::Theme.Version.Errors",
        "AWS::QuickSight::Theme.Version.Status",
        "AWS::RAM::Permission.Version",
        "AWS::RAM::PermissionAssociation.PermissionVersion",
        "AWS::RDS::DBInstance.CertificateDetails",
        "AWS::RDS::DBInstance.CertificateDetails.CAIdentifier",
        "AWS::ResilienceHubV2::TestTemplate.Version",
        "AWS::S3::Bucket.MetadataConfiguration.AnnotationTableConfiguration.TableArn",
        "AWS::S3::Bucket.MetadataConfiguration.AnnotationTableConfiguration.TableName",
        "AWS::S3::Bucket.MetadataConfiguration.Destination",
        "AWS::S3::Bucket.MetadataConfiguration.InventoryTableConfiguration.TableArn",
        "AWS::S3::Bucket.MetadataConfiguration.InventoryTableConfiguration.TableName",
        "AWS::S3::Bucket.MetadataConfiguration.JournalTableConfiguration.TableArn",
        "AWS::S3::Bucket.MetadataConfiguration.JournalTableConfiguration.TableName",
        "AWS::S3::Bucket.MetadataTableConfiguration.S3TablesDestination.TableArn",
        "AWS::S3::Bucket.MetadataTableConfiguration.S3TablesDestination.TableNamespace",
        "AWS::SCN::Instance.VersionNumber",
        "AWS::SSM::OpsItem.Version",
        "AWS::SageMaker::ClusterSchedulerConfig.ClusterSchedulerConfigVersion",
        "AWS::SageMaker::ComputeQuota.ComputeQuotaVersion",
        "AWS::SageMaker::MlflowApp.MlflowVersion",
        "AWS::SageMaker::ModelCard.ModelCardVersion",
        "AWS::SageMaker::PartnerApp.CurrentVersionEolDate",
        "AWS::WellArchitected::Profile.ProfileVersion",
        "AWS::WorkSpacesThinClient::Environment.PendingSoftwareSetVersion",
      ]
    `);
  });
});
