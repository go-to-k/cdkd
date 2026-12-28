/**
 * go-to-k/cdkd#7963: a stateful resource the TEMPLATE replaces is refused at
 * the plan, before any provider call, not when the DAG reaches it after every
 * other row has run. `cdkd diff` previews the same refusal as a warning.
 *
 * The engine cases drive `DeployEngine.deploy` with the REAL `DiffCalculator`,
 * `DagBuilder` and `IntrinsicFunctionResolver`; only the providers are doubles.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { findStatefulTemplateReplacementRefusals } from '../../../src/deployment/deploy-engine/deploy-flow/plan-checks.js';
import { refuseStatefulPropertyReplacement } from '../../../src/deployment/deploy-engine/update-replace/preflight.js';
import { deployRefusalWarnings } from '../../../src/cli/commands/diff-recursive/refusals.js';
import { STATEFUL_TYPES } from '../../../src/provisioning/stateful-types.js';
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

const STACK = 'stateful-plan-stack';
const REGION = 'us-east-1';
const FN_TYPE = 'AWS::Lambda::Function';
const TABLE_TYPE = 'AWS::DynamoDB::Table';
const OLD_FN = 'fn-a';
const NEW_FN = 'fn-b';
const KEY_PK = [{ AttributeName: 'pk', KeyType: 'HASH' }];
const KEY_PK_SK = [...KEY_PK, { AttributeName: 'sk', KeyType: 'RANGE' }];
const ATTRS_PK = [{ AttributeName: 'pk', AttributeType: 'S' }];
const ATTRS_PK_SK = [...ATTRS_PK, { AttributeName: 'sk', AttributeType: 'S' }];

/**
 * v2 renames the function (a non-stateful replacement) and adds a sort key to
 * the table (a stateful one). The table reads the function's name, so the
 * function's replacement runs FIRST: the order in which the pre-#7963 guard
 * refused only after the function had been replaced.
 */
function template(opts: { v2: boolean; retain?: boolean }): CloudFormationTemplate {
  return {
    Resources: {
      Fn: {
        Type: FN_TYPE,
        Properties: { FunctionName: opts.v2 ? NEW_FN : OLD_FN, Runtime: 'nodejs22.x' },
      },
      Table: {
        Type: TABLE_TYPE,
        ...(opts.retain === true && { UpdateReplacePolicy: 'Retain' }),
        Properties: {
          KeySchema: opts.v2 ? KEY_PK_SK : KEY_PK,
          AttributeDefinitions: opts.v2 ? ATTRS_PK_SK : ATTRS_PK,
          BillingMode: 'PAY_PER_REQUEST',
          Tags: [{ Key: 'fn', Value: { Ref: 'Fn' } }],
        },
      },
    },
  };
}

const rec = (
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[]
): ResourceState =>
  ({
    physicalId,
    resourceType,
    properties,
    observedProperties: properties,
    attributes: {},
    dependencies,
    provisionedBy: 'sdk',
  }) as ResourceState;

function priorState(): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    resources: {
      Fn: rec(OLD_FN, FN_TYPE, { FunctionName: OLD_FN, Runtime: 'nodejs22.x' }, []),
      Table: rec(
        'table-old',
        TABLE_TYPE,
        {
          KeySchema: KEY_PK,
          AttributeDefinitions: ATTRS_PK,
          BillingMode: 'PAY_PER_REQUEST',
          Tags: [{ Key: 'fn', Value: OLD_FN }],
        },
        ['Fn']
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
      Promise.resolve({
        physicalId: logicalId === 'Fn' ? String(props['FunctionName']) : `table-new`,
        attributes: {},
      })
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

describe('DeployEngine - stateful template replacement at the plan (go-to-k/cdkd#7963)', () => {
  let sdk: Provider;
  let stateBackend: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    sdk = makeProvider();
    stateBackend = {
      getState: vi.fn().mockResolvedValue({ state: priorState(), etag: 'etag-old' }),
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

  function makeEngine(options: Record<string, unknown> = {}, provisionedBy: 'sdk' | 'cc-api' = 'sdk'): DeployEngine {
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
        getProviderFor: vi.fn().mockReturnValue({ provider: sdk, provisionedBy }),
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

  function backupUpdate(change: Record<string, unknown>): CloudFormationTemplate {
    const type = 'AWS::ODB::AutonomousDatabaseBackup';
    const props = { AutonomousDatabaseId: 'db-original', DisplayName: 'original', RetentionPeriodInDays: 90 };
    const arn = 'arn:aws:odb:us-east-1:123:autonomous-database-backup/backup-original';
    const resources = { Backup: { ...rec(arn, type, props, []), provisionedBy: 'cc-api' } };
    stateBackend['getState']!.mockResolvedValue({ state: { ...priorState(), resources }, etag: 'etag-old' });
    return { Resources: { Backup: { Type: type, Properties: { ...props, ...change } } } };
  }

  it.each(['DisplayName', 'AutonomousDatabaseId'])(
    'requires explicit opt-in before replacing an ODB backup when %s changes (#8286)',
    async (key) => {
      const next = backupUpdate({ [key]: 'replacement' });
      const error = await errorOf(makeEngine({}, 'cc-api').deploy(STACK, next));
      expect(chain(error).map((link) => link.code)).toContain('STATEFUL_REPLACE_BLOCKED');
      expect(providerCalls()).toBe(0);

      await makeEngine({ forceStatefulRecreation: true }, 'cc-api').deploy(STACK, next);
      expect(sdk.create).toHaveBeenCalledTimes(1);
      expect(sdk.delete).toHaveBeenCalledTimes(1);
    }
  );

  it('allows an in-place ODB backup retention update without replacement consent (#8286)', async () => {
    await makeEngine({}, 'cc-api').deploy(STACK, backupUpdate({ RetentionPeriodInDays: 120 }));
    expect(sdk.update).toHaveBeenCalledTimes(1);
    expect(sdk.create).not.toHaveBeenCalled();
    expect(sdk.delete).not.toHaveBeenCalled();
  });

  it('refuses before any provider call, with the guard text naming the property and the flag', async () => {
    const error = await errorOf(makeEngine().deploy(STACK, template({ v2: true })));
    const links = chain(error);
    expect(links.map((l) => l.code)).toContain('STATEFUL_REPLACE_BLOCKED');
    const text = links.map((l) => l.message).join('\n');
    expect(text).toContain(
      'Table (AWS::DynamoDB::Table) requires replacement (immutable property changed: KeySchema) but it is a stateful resource'
    );
    expect(text).toContain('--force-stateful-recreation');
    // Pre-#7963 the function was replaced (create + delete) before the refusal.
    expect(providerCalls()).toBe(0);
    expect(stateBackend['appendRollbackJournalSegment']).not.toHaveBeenCalled();
  });

  it('refuses under --dry-run too, which previews a plan the deploy would not run', async () => {
    const error = await errorOf(makeEngine({ dryRun: true }).deploy(STACK, template({ v2: true })));
    expect(chain(error).map((l) => l.code)).toContain('STATEFUL_REPLACE_BLOCKED');
    expect(providerCalls()).toBe(0);
  });

  it('replaces both under --force-stateful-recreation', async () => {
    await makeEngine({ forceStatefulRecreation: true }).deploy(STACK, template({ v2: true }));
    expect(sdk.create.mock.calls.map((c) => c[0]).sort()).toEqual(['Fn', 'Table']);
  });

  it('needs no confirmation under UpdateReplacePolicy: Retain', async () => {
    await makeEngine().deploy(STACK, template({ v2: true, retain: true }));
    expect(sdk.create.mock.calls.map((c) => c[0]).sort()).toEqual(['Fn', 'Table']);
  });

  it('leaves a --recreate-via-cc-api target to its own probe', async () => {
    const error = await errorOf(
      makeEngine({
        recreateTargets: {
          stackName: STACK,
          viaCcApi: new Set(['Table']),
          viaSdkProvider: new Set(),
        },
      }).deploy(STACK, template({ v2: true }))
    );
    // Not the plan's refusal: the flag-targeted id is exempt from it.
    expect(chain(error).map((l) => l.message).join('\n')).not.toContain(
      'Table (AWS::DynamoDB::Table) requires replacement'
    );
  });
});

// ---------------------------------------------------------------------------
// The finder over the population of change shapes: it refuses exactly where
// the resource's guard would refuse a replacement the plan already knows is
// certain, and never on a shape the deploy settles at run time.

type Shape =
  | 'certain'
  | 'type-change'
  | 'prefix-rename'
  | 'in-place-ceiling'
  | 'replacement-propagated'
  | 'noecho-promoted'
  | 'legacy-spelling'
  | 'masked-old'
  | 'masked-span-new'
  | 'reference-new'
  | 'intrinsic-new'
  | 'known-after-deploy'
  | 'masked-expression'
  | 'no-replacement';

const SHAPES: readonly Shape[] = [
  'certain',
  'type-change',
  'prefix-rename',
  'in-place-ceiling',
  'replacement-propagated',
  'noecho-promoted',
  'legacy-spelling',
  'masked-old',
  'masked-span-new',
  'reference-new',
  'intrinsic-new',
  'known-after-deploy',
  'masked-expression',
  'no-replacement',
];
/** The shapes the plan knows replace for certain. */
const CERTAIN: ReadonlySet<Shape> = new Set([
  'certain',
  'type-change',
  'prefix-rename',
  'known-after-deploy',
  'masked-expression',
]);

function changeOf(shape: Shape, resourceType: string): ResourceChange {
  const pc = (over: Partial<PropertyChange> = {}): PropertyChange =>
    ({
      path: 'Name',
      oldValue: 'a',
      newValue: 'b',
      requiresReplacement: true,
      ...over,
    }) as PropertyChange;
  const base = {
    logicalId: 'R',
    changeType: 'UPDATE' as const,
    resourceType,
    currentProperties: { Name: 'a' },
  };
  switch (shape) {
    case 'certain':
      return { ...base, propertyChanges: [pc()] };
    case 'type-change':
      return { ...base, resourceType: 'AWS::SNS::Topic', propertyChanges: [] };
    case 'prefix-rename':
      return {
        ...base,
        propertyChanges: [pc({ requiresReplacement: false })],
        prefixRename: 'adds-prefix',
      };
    case 'in-place-ceiling':
      return { ...base, propertyChanges: [pc({ inPlacePropagated: true })] };
    case 'replacement-propagated':
      return { ...base, propertyChanges: [pc({ replacementPropagated: true })] };
    case 'noecho-promoted':
      return { ...base, propertyChanges: [pc({ noEchoPromoted: true })] };
    case 'legacy-spelling':
      return {
        ...base,
        propertyChanges: [pc({ oldValue: '{{resolve:secretsmanager:s}}', newValue: 'plain' })],
      };
    // Values the deploy settles at the resource (a readback, MACs, the
    // resolver), never at the plan.
    case 'masked-old':
      return { ...base, propertyChanges: [pc({ oldValue: '***' })] };
    case 'masked-span-new':
      return { ...base, propertyChanges: [pc({ newValue: { Inner: ['x', 'pre***post'] } })] };
    case 'reference-new':
      return {
        ...base,
        propertyChanges: [pc({ newValue: 'db-{{resolve:secretsmanager:s:SecretString:u}}' })],
      };
    case 'intrinsic-new':
      return { ...base, propertyChanges: [pc({ newValue: { 'Fn::GetAtt': ['Other', 'Arn'] } })] };
    // A producer's pre-update value: it may resolve back to the recorded one.
    case 'known-after-deploy':
      return { ...base, propertyChanges: [pc({ newValueKnownAfterDeploy: true })] };
    case 'masked-expression':
      return { ...base, propertyChanges: [pc({ maskedExpressionChanged: true })] };
    case 'no-replacement':
      return { ...base, propertyChanges: [pc({ requiresReplacement: false })] };
  }
}

/** Whether the resource's guard refuses this record, ignoring the plan's certainty. */
function guardRefuses(change: ResourceChange, record: ResourceState): boolean {
  try {
    refuseStatefulPropertyReplacement(
      { forceStatefulRecreation: false, replace: false, stackRegion: REGION },
      {
        change,
        currentProps: change.currentProperties ?? {},
        currentResource: record,
        logicalId: 'R',
        oldResourceType: record.resourceType,
        resourceType: change.resourceType,
        typeChanged: record.resourceType !== change.resourceType,
      }
    );
    return false;
  } catch {
    return true;
  }
}

describe('findStatefulTemplateReplacementRefusals - population (go-to-k/cdkd#7963)', () => {
  // Every always-stateful type, plus two that are not stateful at all.
  const types = [...STATEFUL_TYPES, FN_TYPE, 'AWS::SQS::QueuePolicy'];

  it('covers a real population', () => {
    expect(STATEFUL_TYPES.size).toBeGreaterThan(20);
  });

  for (const shape of SHAPES) {
    for (const retain of [false, true]) {
      for (const exempt of [false, true]) {
        it(`${shape}${retain ? ', Retain' : ''}${exempt ? ', exempt' : ''}`, () => {
          let refusedSomewhere = 0;
          for (const resourceType of types) {
            const change = changeOf(shape, resourceType);
            const record = rec('r-old', resourceType, { Name: 'a' }, []);
            const found = findStatefulTemplateReplacementRefusals({
              changes: new Map([['R', change]]),
              state: { resources: { R: record } },
              template: {
                Resources: {
                  R: {
                    Type: change.resourceType,
                    ...(retain && { UpdateReplacePolicy: 'Retain' }),
                  },
                },
              },
              stackName: 'S', stackRegion: REGION,
              replace: false,
              ...(exempt && { exempt: new Set(['R']) }),
            });
            const expected = CERTAIN.has(shape) && !retain && !exempt && guardRefuses(change, record);
            expect({ resourceType, refused: found.length > 0 }).toEqual({
              resourceType,
              refused: expected,
            });
            if (found.length > 0) refusedSomewhere++;
          }
          // A certain shape with no exemption reaches the guard on every
          // stateful type; any other shape on none.
          expect(refusedSomewhere > 0).toBe(CERTAIN.has(shape) && !retain && !exempt);
        });
      }
    }
  }
});

describe('findStatefulTemplateReplacementRefusals - pairs of rows (go-to-k/cdkd#8844)', () => {
  const UNREADABLE: ReadonlySet<Shape> = new Set([
    'legacy-spelling',
    'masked-old',
    'masked-span-new',
    'reference-new',
    'intrinsic-new',
  ]);
  for (const first of SHAPES) {
    for (const second of SHAPES) {
      it(`${first} + ${second}`, () => {
        for (const resourceType of STATEFUL_TYPES) {
          const a = changeOf(first, resourceType);
          const b = changeOf(second, resourceType);
          const change: ResourceChange = {
            ...a,
            ...b,
            resourceType: first === 'type-change' ? a.resourceType : b.resourceType,
            currentProperties: { Name: 'a', Other: 'a' },
            propertyChanges: [
              ...(a.propertyChanges ?? []),
              ...(b.propertyChanges ?? []).map((pc) => ({ ...pc, path: 'Other' })),
            ],
          };
          const record = rec('r-old', resourceType, { Name: 'a', Other: 'a' }, []);
          const pair = [first, second];
          const certain =
            pair.includes('type-change') ||
            pair.includes('certain') ||
            (pair.some((shape) => CERTAIN.has(shape)) &&
              !pair.some((shape) => UNREADABLE.has(shape)));
          const found = findStatefulTemplateReplacementRefusals({
            changes: new Map([['R', change]]),
            state: { resources: { R: record } },
            template: { Resources: { R: { Type: change.resourceType } } },
            stackName: 'S', stackRegion: REGION,
            replace: false,
          });
          expect({ resourceType, refused: found.length > 0 }).toEqual({
            resourceType,
            refused: certain && guardRefuses(change, record),
          });
        }
      });
    }
  }
});

describe('findStatefulTemplateReplacementRefusals - what a pending row says', () => {
  const messageOf = (resourceType: string, rows: PropertyChange[], replace = false): string => {
    const change: ResourceChange = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType,
      currentProperties: Object.fromEntries(rows.map((r) => [r.path, r.oldValue])),
      desiredProperties: Object.fromEntries(rows.map((r) => [r.path, r.newValue])),
      propertyChanges: rows,
    };
    const found = findStatefulTemplateReplacementRefusals({
      changes: new Map([['R', change]]),
      state: { resources: { R: rec('r-old', resourceType, change.currentProperties!, []) } },
      template: { Resources: { R: { Type: resourceType } } },
      stackName: 'S', stackRegion: REGION,
      replace,
    });
    expect(found).toHaveLength(1);
    return found[0]!;
  };
  const row = (path: string, over: Partial<PropertyChange> = {}): PropertyChange => ({
    path,
    oldValue: 'a',
    newValue: 'b',
    requiresReplacement: true,
    ...over,
  });
  const pendingRow = (path: string) =>
    row(path, { newValue: { 'Fn::GetAtt': ['P', 'X'] }, replacementPropagated: true });
  const COLLIDES = /cannot tell yet whether (\w+) changes: if it stays the same/;

  it('names only the proven row as changed', () => {
    const text = messageOf('AWS::ECR::Repository', [
      row('RepositoryName'),
      pendingRow('EncryptionConfiguration'),
    ]);
    expect(text).toContain('(immutable property changed: RepositoryName)');
    expect(text).not.toMatch(COLLIDES);
  });

  it.each([
    ['a type CloudFormation keeps the name of', 'AWS::CloudFront::KeyValueStore', 'ImportSource', 'Name'],
    ['a declared name', 'AWS::DynamoDB::Table', 'KeySchema', 'TableName'],
  ])('warns that a pending name may collide: %s', (_label, type, path, name) => {
    expect(COLLIDES.exec(messageOf(type, [row(path), pendingRow(name)]))?.[1]).toBe(name);
    // Both proven: the name moves, so nothing collides.
    expect(messageOf(type, [row(path), row(name)])).not.toMatch(COLLIDES);
    // `--replace` deletes the old holder first.
    expect(messageOf(type, [row(path), pendingRow(name)], true)).not.toMatch(COLLIDES);
  });

  it('warns when only the recorded name is unreadable', () => {
    const text = messageOf('AWS::DynamoDB::Table', [
      row('KeySchema'),
      row('TableName', { oldValue: '{{resolve:ssm:/name}}' }),
    ]);
    expect(COLLIDES.exec(text)?.[1]).toBe('TableName');
  });

  it('does not call a known name undecided for its pending scope', () => {
    const text = messageOf('AWS::CodeArtifact::Repository', [
      row('DomainOwner'),
      pendingRow('DomainName'),
      row('RepositoryName', { newValue: 'a', requiresReplacement: false }),
    ]);
    expect(text).not.toMatch(COLLIDES);
  });

  it('credits no measured replacement to a pending row', () => {
    const text = messageOf('AWS::SageMaker::Domain', [row('AuthMode'), pendingRow('VpcId')]);
    expect(text).not.toContain('VpcId');
  });
});

describe('findStatefulTemplateReplacementRefusals - accepted create-only drops (#2790)', () => {
  const find = (record: ResourceState) =>
    findStatefulTemplateReplacementRefusals({
      changes: new Map([['R', changeOf('certain', TABLE_TYPE)]]),
      state: { resources: { R: record } },
      template: { Resources: { R: { Type: TABLE_TYPE } } },
      stackName: 'S', stackRegion: REGION,
      replace: false,
    });

  it('leaves a record with accepted drops to the resource, where #2790 refuses it first', () => {
    const record = {
      ...rec('t', TABLE_TYPE, { Name: 'a' }, []),
      acceptedCreateOnlyDrops: ['Name'],
    } as ResourceState;
    expect(find(record)).toEqual([]);
  });

  it('still refuses the same record without them', () => {
    expect(find(rec('t', TABLE_TYPE, { Name: 'a' }, []))).toHaveLength(1);
  });
});

describe('cdkd diff - the plan-time stateful refusal as a warning (go-to-k/cdkd#7963)', () => {
  const change = changeOf('certain', TABLE_TYPE);
  const resources = { R: rec('t', TABLE_TYPE, { Name: 'a' }, []) };
  const options = {
    template: { Resources: { R: { Type: TABLE_TYPE } } },
    ccRouteUnavailableReason: undefined,
    conditionSettled: () => true,
    stackName: 'S', stackRegion: REGION,
  };

  it('warns that the deploy refuses without --force-stateful-recreation', async () => {
    const reasons = await deployRefusalWarnings(new Map([['R', change]]), resources, options);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain(
      'cdkd deploy refuses this stateful replacement at its plan, before any change; the refusal says what lifts it:'
    );
    expect(reasons[0]).toContain('Re-run with --force-stateful-recreation');
    expect(reasons[0]).toContain('R (AWS::DynamoDB::Table) requires replacement');
  });

  it('leaves a --replace-resource target to its own preview', async () => {
    const reasons = await deployRefusalWarnings(new Map([['R', change]]), resources, {
      ...options,
      replaceResources: new Set(['R']),
    });
    expect(reasons).toEqual([]);
  });
});
