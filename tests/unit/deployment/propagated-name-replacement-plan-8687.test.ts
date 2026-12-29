/**
 * go-to-k/cdkd#8687: a stateful resource whose create-only property reads a
 * resource this deploy RENAMES (a literal change of its create-only name),
 * through a read that embeds the name (`Ref`, or a name-derived attribute such
 * as an ARN), is certainly replaced. The plan-time stateful refusal (#7963)
 * names it before any resource changes, and `cdkd diff` previews it. Every
 * other propagated row keeps the deploy's run-time decision.
 *
 * The engine cases drive `DeployEngine.deploy` with the REAL `DiffCalculator`,
 * `DagBuilder` and `IntrinsicFunctionResolver`; only the providers are doubles.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { findStatefulTemplateReplacementRefusals } from '../../../src/deployment/deploy-engine/deploy-flow/plan-checks.js';
import {
  isNameDerivedPropagatedReplacement,
  NAME_DERIVED_READS,
} from '../../../src/deployment/propagated-name-replacement.js';
import { deployRefusalWarnings } from '../../../src/cli/commands/diff-recursive/refusals.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type {
  PropertyChange,
  ResourceChange,
  ResourceState,
  StackState,
} from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

const renderer = {
  start: vi.fn(),
  stop: vi.fn(),
  addTask: vi.fn(),
  removeTask: vi.fn(),
  updateTaskLabel: vi.fn(),
  printAbove: (write: () => void) => write(),
};
vi.mock('../../../src/utils/live-renderer.js', () => ({ getLiveRenderer: () => renderer }));

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const STACK = 'name-propagation-stack';
const REGION = 'us-east-1';
const BUS_TYPE = 'AWS::Events::EventBus';
const ARCHIVE_TYPE = 'AWS::Events::Archive';
const RULE_TYPE = 'AWS::Events::Rule';
const busArn = (name: string): string => `arn:aws:events:${REGION}:123456789012:event-bus/${name}`;
const PATTERN = { source: ['my.app'] };

const rec = (
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[],
  attributes: Record<string, unknown> = {}
): ResourceState =>
  ({
    physicalId,
    resourceType,
    properties,
    observedProperties: properties,
    attributes,
    dependencies,
    provisionedBy: 'sdk',
  }) as ResourceState;

/** The issue's app: a named bus, a named archive of it, and a rule on it. */
function busTemplate(opts: {
  busName?: string;
  sourceSpelling?: 'getatt' | 'getatt-string' | 'join';
  retainArchive?: boolean;
}): CloudFormationTemplate {
  const sourceArn =
    opts.sourceSpelling === 'getatt-string'
      ? { 'Fn::GetAtt': 'Bus.Arn' }
      : opts.sourceSpelling === 'join'
        ? { 'Fn::Join': ['', [{ 'Fn::GetAtt': ['Bus', 'Arn'] }]] }
        : { 'Fn::GetAtt': ['Bus', 'Arn'] };
  return {
    Resources: {
      Bus: { Type: BUS_TYPE, Properties: { Name: opts.busName ?? 'busa' } },
      Archive: {
        Type: ARCHIVE_TYPE,
        ...(opts.retainArchive === true && { UpdateReplacePolicy: 'Retain' }),
        Properties: { ArchiveName: 'arch', SourceArn: sourceArn, EventPattern: PATTERN },
      },
      Rule: {
        Type: RULE_TYPE,
        Properties: { EventBusName: { Ref: 'Bus' }, EventPattern: PATTERN },
      },
    },
  };
}

function busState(): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    resources: {
      Bus: rec('busa', BUS_TYPE, { Name: 'busa' }, [], { Arn: busArn('busa'), Name: 'busa' }),
      Archive: rec(
        'arch',
        ARCHIVE_TYPE,
        { ArchiveName: 'arch', SourceArn: busArn('busa'), EventPattern: PATTERN },
        ['Bus'],
        { Arn: `arn:aws:events:${REGION}:123456789012:archive/arch` }
      ),
      Rule: rec(
        'busa|rule-1',
        RULE_TYPE,
        { EventBusName: 'busa', EventPattern: PATTERN },
        ['Bus'],
        { Arn: `arn:aws:events:${REGION}:123456789012:rule/busa/rule-1` }
      ),
    },
    outputs: {},
    lastModified: 0,
  };
}

type Provider = Record<'create' | 'update' | 'delete' | 'getAttribute', ReturnType<typeof vi.fn>>;

function makeProvider(): Provider {
  return {
    create: vi.fn((logicalId: string, _type: string, props: Record<string, unknown>) =>
      Promise.resolve(
        logicalId === 'Bus'
          ? {
              physicalId: String(props['Name']),
              attributes: { Arn: busArn(String(props['Name'])), Name: String(props['Name']) },
            }
          : { physicalId: `${logicalId}-new`, attributes: {} }
      )
    ),
    update: vi.fn((_logicalId: string, physicalId: string) =>
      Promise.resolve({ physicalId, wasReplaced: false })
    ),
    delete: vi.fn().mockResolvedValue(undefined),
    getAttribute: vi.fn(),
  };
}

const errorOf = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => undefined,
    (e: unknown) => e
  );

const chain = (error: unknown): Array<{ code?: unknown; message: string }> => {
  const out: Array<{ code?: unknown; message: string }> = [];
  for (let e = error; e instanceof Error; e = e.cause) {
    out.push({ code: (e as { code?: unknown }).code, message: e.message });
  }
  return out;
};

describe('DeployEngine - a stateful reader of a renamed resource (go-to-k/cdkd#8687)', () => {
  let sdk: Provider;
  let stateBackend: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.restoreAllMocks();
    sdk = makeProvider();
    stateBackend = {
      getState: vi.fn().mockResolvedValue({ state: busState(), etag: 'etag-old' }),
      saveState: vi.fn().mockResolvedValue('etag-new'),
      appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      markRollbackJournalSuperseded: vi.fn().mockResolvedValue(undefined),
      popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
    };
  });

  function makeEngine(options: Record<string, unknown> = {}): DeployEngine {
    return new DeployEngine(
      stateBackend as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      new DagBuilder(),
      new DiffCalculator(),
      {
        getProvider: vi.fn().mockReturnValue(sdk),
        getProviderFor: vi.fn().mockReturnValue({ provider: sdk, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
        ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
      } as never,
      { dryRun: false, ...options } as never,
      REGION,
      {
        updateForStack: vi.fn().mockResolvedValue(undefined),
        prefetch: vi.fn().mockResolvedValue(undefined),
        lookup: vi.fn().mockResolvedValue(null),
        loadCount: 1,
        patchEntry: vi.fn().mockResolvedValue(undefined),
      } as never
    );
  }

  const providerCalls = (): number =>
    sdk.create.mock.calls.length + sdk.update.mock.calls.length + sdk.delete.mock.calls.length;

  it.each(['getatt', 'getatt-string'] as const)(
    'refuses a bus rename before any provider call when a named archive reads its ARN (%s)',
    async (sourceSpelling) => {
      const error = await errorOf(makeEngine().deploy(STACK, busTemplate({ busName: 'busb', sourceSpelling })));
      const links = chain(error);
      expect(links.map((l) => l.code)).toContain('STATEFUL_REPLACE_BLOCKED');
      expect(links.map((l) => l.message).join('\n')).toContain(
        'Archive (AWS::Events::Archive) requires replacement (immutable property changed: SourceArn)'
      );
      // Pre-#8687 the bus and the rule were replaced before the refusal.
      expect(providerCalls()).toBe(0);
      expect(stateBackend['appendRollbackJournalSegment']).not.toHaveBeenCalled();
    }
  );

  it('previews the same refusal as a `cdkd diff` warning, from the plan the deploy computed', async () => {
    const spy = vi.spyOn(DiffCalculator.prototype, 'calculateDiff');
    await errorOf(makeEngine({ dryRun: true }).deploy(STACK, busTemplate({ busName: 'busb' })));
    const changes = await spy.mock.results[0]!.value;
    const archiveRow = (changes as Map<string, ResourceChange>)
      .get('Archive')!
      .propertyChanges!.find((pc) => pc.path === 'SourceArn')!;
    // The row the issue printed: a propagated ceiling over an intrinsic.
    expect(archiveRow.replacementPropagated).toBe(true);
    const warnings = await deployRefusalWarnings(changes, busState().resources, {
      template: busTemplate({ busName: 'busb' }),
      ccRouteUnavailableReason: undefined,
      conditionSettled: () => true,
      stackName: 'S', stackRegion: REGION,
    });
    expect(warnings.join('\n')).toContain(
      'Archive (AWS::Events::Archive) requires replacement (immutable property changed: SourceArn)'
    );
    expect(providerCalls()).toBe(0);
  });

  it('keeps the run-time decision for a reader the plan cannot prove (Fn::Join)', async () => {
    await errorOf(makeEngine().deploy(STACK, busTemplate({ busName: 'busb', sourceSpelling: 'join' })));
    // The plan let it through: the bus was replaced before the resource's guard.
    expect(sdk.create.mock.calls.map((c) => c[0])).toContain('Bus');
  });

  it('needs no confirmation under UpdateReplacePolicy: Retain', async () => {
    await makeEngine().deploy(STACK, busTemplate({ busName: 'busb', retainArchive: true }));
    expect(sdk.create.mock.calls.map((c) => c[0]).sort()).toEqual(['Archive', 'Bus', 'Rule']);
  });

  it('replaces all three under --force-stateful-recreation', async () => {
    await makeEngine({ forceStatefulRecreation: true }).deploy(STACK, busTemplate({ busName: 'busb' }));
    expect(sdk.create.mock.calls.map((c) => c[0]).sort()).toEqual(['Archive', 'Bus', 'Rule']);
  });
});

// ---------------------------------------------------------------------------
// The finder over the input space: every reference shape a reader can hold,
// every producer change, and every (type, read) the table knows or not.

const READER_TYPE = ARCHIVE_TYPE; // stateful, declares its name
const READER_RECORD_NAME = 'arch';

function producerChange(
  type: string,
  nameProp: string,
  nameRow: Partial<PropertyChange> | undefined,
  over: Partial<ResourceChange> = {}
): ResourceChange {
  return {
    logicalId: 'P',
    changeType: 'UPDATE',
    resourceType: type,
    currentProperties: { [nameProp]: 'old-name' },
    desiredProperties: { [nameProp]: 'new-name' },
    propertyChanges:
      nameRow === undefined
        ? []
        : [
            {
              path: nameProp,
              oldValue: 'old-name',
              newValue: 'new-name',
              requiresReplacement: true,
              ...nameRow,
            } as PropertyChange,
          ],
    ...over,
  };
}

function readerRow(over: Partial<PropertyChange> = {}, value: unknown = 'prefix/old-name'): PropertyChange {
  return {
    path: 'SourceArn',
    oldValue: value,
    newValue: { Ref: 'P' },
    requiresReplacement: true,
    replacementPropagated: true,
    ...over,
  } as PropertyChange;
}

function run(opts: {
  producerType: string;
  producer: ResourceChange | undefined;
  readerValue: unknown;
  row?: PropertyChange;
  producerRecordType?: string;
  /** The producer's template name value; the change's new name by default. */
  producerTemplateName?: unknown;
}): { certain: boolean; refused: boolean } {
  const row = opts.row ?? readerRow();
  const reader: ResourceChange = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: READER_TYPE,
    currentProperties: { ArchiveName: READER_RECORD_NAME, SourceArn: row.oldValue },
    propertyChanges: [row],
  };
  const changes = new Map<string, ResourceChange>([['R', reader]]);
  if (opts.producer !== undefined) changes.set('P', opts.producer);
  const state = {
    resources: {
      R: rec(READER_RECORD_NAME, READER_TYPE, { ArchiveName: READER_RECORD_NAME, SourceArn: row.oldValue }, ['P']),
      P: rec('old-name', opts.producerRecordType ?? opts.producerType, {}, []),
    },
  };
  const template: CloudFormationTemplate = {
    Resources: {
      R: {
        Type: READER_TYPE,
        Properties: { ArchiveName: READER_RECORD_NAME, SourceArn: opts.readerValue },
      },
      P: {
        Type: opts.producerType,
        Properties: {
          [NAME_DERIVED_READS[opts.producerType]?.name ?? 'Name']:
            'producerTemplateName' in opts
              ? opts.producerTemplateName
              : (opts.producer?.propertyChanges?.find(
                  (row) => row.path === (NAME_DERIVED_READS[opts.producerType]?.name ?? 'Name')
                )?.newValue ?? 'new-name'),
        },
      },
    },
  };
  const input = { changes, state, template, stackName: 'S' };
  return {
    certain: isNameDerivedPropagatedReplacement(row, 'R', input),
    // The reader's refusal only: a stateful producer is refused on its own.
    refused: findStatefulTemplateReplacementRefusals({
      ...input,
      stackRegion: REGION,
      replace: false,
    }).some((m) => m.includes(`R (${READER_TYPE}) requires replacement`)),
  };
}

describe('isNameDerivedPropagatedReplacement - the (type, read) table (go-to-k/cdkd#8687)', () => {
  const types = Object.keys(NAME_DERIVED_READS);

  it('covers a real population', () => {
    expect(types.length).toBeGreaterThanOrEqual(10);
  });

  for (const type of types) {
    const derivation = NAME_DERIVED_READS[type]!;
    const reads: Array<{ label: string; value: unknown; listed: boolean }> = [
      { label: 'Ref', value: { Ref: 'P' }, listed: derivation.ref },
      ...derivation.attributes.flatMap((attr) => [
        { label: `GetAtt [P, ${attr}]`, value: { 'Fn::GetAtt': ['P', attr] }, listed: true },
        { label: `GetAtt "P.${attr}"`, value: { 'Fn::GetAtt': `P.${attr}` }, listed: true },
      ]),
      // An attribute no row lists (the bus's policy, a stream's id).
      { label: 'GetAtt unlisted', value: { 'Fn::GetAtt': ['P', 'NotNameDerived'] }, listed: false },
    ];
    const producers: Array<{ label: string; change: ResourceChange | undefined; renames: boolean }> = [
      { label: 'renamed', change: producerChange(type, derivation.name, {}), renames: true },
      // Replaced through another create-only change: the name, and so the
      // value read, may stay the same.
      {
        label: 'replaced, name kept',
        change: producerChange(type, derivation.name, undefined, {
          propertyChanges: [
            { path: 'Other', oldValue: 'a', newValue: 'b', requiresReplacement: true } as PropertyChange,
          ],
        }),
        renames: false,
      },
      {
        label: 'name row in place',
        change: producerChange(type, derivation.name, { requiresReplacement: false }),
        renames: false,
      },
      {
        label: 'name row a ceiling',
        change: producerChange(type, derivation.name, { replacementPropagated: true }),
        renames: false,
      },
      {
        label: 'name intrinsic',
        change: producerChange(type, derivation.name, { newValue: { 'Fn::Sub': '${AWS::StackName}-x' } }),
        renames: false,
      },
      {
        label: 'name masked',
        change: producerChange(type, derivation.name, { newValue: '***' }),
        renames: false,
      },
      {
        label: 'name dynamic reference',
        change: producerChange(type, derivation.name, {
          newValue: '{{resolve:ssm:/name}}',
        }),
        renames: false,
      },
      {
        label: 'case-only rename',
        change: producerChange(type, derivation.name, { newValue: 'OLD-NAME' }),
        renames: false,
      },
      { label: 'unchanged', change: { ...producerChange(type, derivation.name, undefined), changeType: 'NO_CHANGE' }, renames: false },
      { label: 'absent', change: undefined, renames: false },
      {
        label: 'type change',
        change: producerChange(type, derivation.name, {}, { resourceType: 'AWS::SNS::Subscription' }),
        renames: false,
      },
      {
        label: 'prefix rename',
        change: producerChange(type, derivation.name, {}, { prefixRename: 'drops-prefix' }),
        renames: false,
      },
      {
        label: 'stack prefix added',
        change: producerChange(type, derivation.name, { newValue: 'S-old-name' }),
        renames: true,
      },
      {
        label: 'stack prefix dropped',
        change: producerChange(type, derivation.name, { oldValue: 'S-new-name' }),
        // The recorded read holds `old-name`, not this name.
        renames: false,
      },
    ];
    for (const read of reads) {
      for (const producer of producers) {
        it(`${type} ${read.label}, producer ${producer.label}`, () => {
          const expected = read.listed && producer.renames;
          expect(
            run({ producerType: type, producer: producer.change, readerValue: read.value })
          ).toEqual({ certain: expected, refused: expected });
        });
      }
    }
  }
});

describe('isNameDerivedPropagatedReplacement - reader shapes (go-to-k/cdkd#8687)', () => {
  const renamedBus = producerChange(BUS_TYPE, 'Name', {});
  const certainOf = (readerValue: unknown, row?: PropertyChange, producerType = BUS_TYPE) =>
    run({ producerType, producer: renamedBus, readerValue, ...(row && { row }) });

  it('proves a plain Ref of a renamed bus', () => {
    expect(certainOf({ Ref: 'P' })).toEqual({ certain: true, refused: true });
  });

  it.each([
    ['Fn::Join', { 'Fn::Join': ['', ['x', { Ref: 'P' }]] }],
    ['Fn::Sub', { 'Fn::Sub': 'x${P}' }],
    ['Fn::Sub with a map', { 'Fn::Sub': ['x${N}', { N: { Ref: 'P' } }] }],
    ['Fn::If', { 'Fn::If': ['C', { Ref: 'P' }, 'x'] }],
    ['Fn::Select', { 'Fn::Select': [0, [{ Ref: 'P' }]] }],
    ['a pseudo parameter', { Ref: 'AWS::StackName' }],
    ['a literal', 'prefix/old-name'],
    ['a Ref with extra keys', { Ref: 'P', Extra: 1 }],
    ['a malformed GetAtt', { 'Fn::GetAtt': ['P'] }],
    ['a GetAtt without an attribute', { 'Fn::GetAtt': 'P.' }],
  ])('leaves %s to the deploy', (_label, value) => {
    expect(certainOf(value)).toEqual({ certain: false, refused: false });
  });

  it('leaves a read of a type the table does not list to the deploy', () => {
    expect(
      run({
        producerType: 'AWS::Events::Connection',
        producer: producerChange('AWS::Events::Connection', 'Name', {}),
        readerValue: { 'Fn::GetAtt': ['P', 'Arn'] },
      })
    ).toEqual({ certain: false, refused: false });
  });

  it.each([
    ['an intrinsic', { Ref: 'Role' }],
    ['another literal', 'other-name'],
    ['absent', undefined],
  ])('leaves a producer whose template name is %s (the plan read a resolved value) to the deploy', (_label, name) => {
    expect(
      run({ producerType: BUS_TYPE, producer: renamedBus, readerValue: { Ref: 'P' }, producerTemplateName: name })
    ).toEqual({ certain: false, refused: false });
  });

  it.each([
    ['an underscore', 'old-name', 'new_name'],
    ['a dot', 'old-name', 'new.name'],
    ['a slash', 'old-name', '/new/name'],
    ['a doubled hyphen', 'old-name', 'new--name'],
    ['a leading hyphen', 'old-name', '-new-name'],
    ['a trailing hyphen', 'old-name', 'new-name-'],
    ['a name past 63 characters', 'old-name', `n${'x'.repeat(63)}`],
    ['an underscore in the old name', 'old_name', 'new-name'],
  ])('leaves a name cdkd may rewrite (%s) to the deploy', (_label, oldName, newName) => {
    expect(
      run({
        producerType: BUS_TYPE,
        producer: producerChange(BUS_TYPE, 'Name', { oldValue: oldName, newValue: newName }),
        readerValue: { Ref: 'P' },
        row: readerRow({}, `prefix/${oldName}`),
      })
    ).toEqual({ certain: false, refused: false });
  });

  it('does not take an old name matching the ARN head for the name segment', () => {
    expect(
      run({
        producerType: 'AWS::IAM::Role',
        producer: producerChange('AWS::IAM::Role', 'RoleName', { oldValue: 'aws', newValue: 'aws2' }),
        readerValue: { 'Fn::GetAtt': ['P', 'Arn'] },
        row: readerRow({}, 'arn:aws:iam::123456789012:role/Other-aws'),
      })
    ).toEqual({ certain: false, refused: false });
  });

  it('leaves a rename that may only add a stack prefix back to the deploy', () => {
    // Recorded `S-new-name`, declared `new-name`: a run prefixing user names
    // creates `S-new-name` again, so the read may not move.
    expect(
      run({
        producerType: 'AWS::IAM::Role',
        producer: producerChange('AWS::IAM::Role', 'RoleName', { oldValue: 'S-new-name' }),
        readerValue: { Ref: 'P' },
        row: readerRow({}, 'prefix/S-new-name'),
      })
    ).toEqual({ certain: false, refused: false });
  });

  it('leaves a producer whose record has another type to the deploy', () => {
    expect(
      run({
        producerType: BUS_TYPE,
        producer: renamedBus,
        readerValue: { Ref: 'P' },
        producerRecordType: 'AWS::SNS::Topic',
      })
    ).toEqual({ certain: false, refused: false });
  });

  it.each([
    ['not propagated', readerRow({ replacementPropagated: false, newValue: 'x' })],
    ['an in-place ceiling', readerRow({ inPlacePropagated: true })],
    ['a NoEcho promotion', readerRow({ noEchoPromoted: true })],
    ['a nested create-only ceiling', readerRow({ nestedCreateOnlyCeiling: true })],
    ['no replacement', readerRow({ requiresReplacement: false })],
  ])('never proves a reader row that is %s', (_label, row) => {
    expect(certainOf({ Ref: 'P' }, row).certain).toBe(false);
  });

  it.each([
    ['masked', '***'],
    ['a masked id segment', 'prefix/****name'],
    ['a dynamic reference', '{{resolve:ssm:/arn}}'],
    ['a value that does not hold the old name', 'prefix/something-else'],
    ['not a string', { Arn: 'prefix/old-name' }],
    ['the old name inside a longer segment', 'prefix/old-names'],
    ['the old name ending a longer segment', 'prefix/my-old-name'],
    ['the old name before a slash', 'prefix/old-name/x'],
  ])('never proves a reader whose recorded value is %s', (_label, value) => {
    expect(certainOf({ Ref: 'P' }, readerRow({}, value))).toEqual({ certain: false, refused: false });
  });

  it.each([
    ['the name itself', 'old-name'],
    ['an ARN ending in it', 'arn:aws:events:us-east-1:123456789012:event-bus/old-name'],
    ['a colon-separated ARN', 'arn:aws:sns:us-east-1:123456789012:old-name'],
    ['a log group ARN', 'arn:aws:logs:us-east-1:123456789012:log-group:old-name:*'],
    ['a queue URL', 'https://sqs.us-east-1.amazonaws.com/123456789012/old-name'],
  ])('proves a reader whose recorded value holds the old name as %s', (_label, value) => {
    expect(certainOf({ Ref: 'P' }, readerRow({}, value))).toEqual({ certain: true, refused: true });
  });

  it('refuses a proven reader row beside a replacing row that cannot settle', () => {
    const reader: ResourceChange = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: READER_TYPE,
      currentProperties: { ArchiveName: READER_RECORD_NAME, SourceArn: 'prefix/old-name' },
      propertyChanges: [
        readerRow(),
        { path: 'EventPattern', oldValue: 'a', newValue: { Ref: 'Q' }, requiresReplacement: true },
      ],
    };
    const found = findStatefulTemplateReplacementRefusals({ stackName: 'S',
      changes: new Map([
        ['R', reader],
        ['P', renamedBus],
      ]),
      state: {
        resources: {
          R: rec(READER_RECORD_NAME, READER_TYPE, { ArchiveName: READER_RECORD_NAME }, ['P']),
          P: rec('old-name', BUS_TYPE, {}, []),
        },
      },
      template: {
        Resources: {
          R: { Type: READER_TYPE, Properties: { SourceArn: { Ref: 'P' } } },
          P: { Type: BUS_TYPE, Properties: { Name: 'new-name' } },
        },
      },
      stackRegion: REGION,
      replace: false,
    });
    expect(found).toEqual([expect.stringMatching(/^R \(.*requires replacement/)]);
  });
});

describe('isNameDerivedPropagatedReplacement - chains (go-to-k/cdkd#8687)', () => {
  // A (bus, renamed) -> B (archive, replaced by propagation, name kept) -> C
  // reads B's ARN: B keeps its name, so C's value may not move.
  it('does not carry the proof through a replaced reader that keeps its name', () => {
    const a = producerChange(BUS_TYPE, 'Name', {});
    const b: ResourceChange = {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      currentProperties: { TopicName: 'topic' },
      propertyChanges: [readerRow({ path: 'TopicName' })],
    };
    const cRow = readerRow({ oldValue: 'arn:aws:sns:us-east-1:123456789012:topic' });
    const changes = new Map<string, ResourceChange>([
      ['P', a],
      ['B', b],
      ['C', { logicalId: 'C', changeType: 'UPDATE', resourceType: READER_TYPE, propertyChanges: [cRow] }],
    ]);
    expect(
      isNameDerivedPropagatedReplacement(cRow, 'C', {
        changes,
        state: {
          resources: {
            P: rec('old-name', BUS_TYPE, {}, []),
            B: rec('topic', 'AWS::SNS::Topic', {}, ['P']),
          },
        },
        template: {
          Resources: {
            P: { Type: BUS_TYPE, Properties: {} },
            B: { Type: 'AWS::SNS::Topic', Properties: { TopicName: 'topic' } },
            C: { Type: READER_TYPE, Properties: { SourceArn: { Ref: 'B' } } },
          },
        },
      })
    ).toBe(false);
  });
});
