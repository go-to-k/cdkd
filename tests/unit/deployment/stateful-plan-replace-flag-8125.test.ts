/**
 * go-to-k/cdkd#8125: every caller of the stateful replacement refusals passes
 * the run's own `--replace`, so the declared-name collision arm (#8122) is
 * worded for what the run will do. `--replace` deletes first where the holder
 * proof keys the name (`replaceFreesKeptName`), so the collision the arm
 * names cannot happen there.
 *
 * Three layers: the parameter is REQUIRED at each of the three refusals (a type-level fence,
 * checked by `typecheck:test`), the deploy plan passes the engine's flag
 * (driven through `DeployEngine.deploy`), and the plan's finder words every
 * named stateful type exactly as the resource's guard does under either value.
 */
import { describe, it, expect, expectTypeOf, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { findStatefulTemplateReplacementRefusals } from '../../../src/deployment/deploy-engine/deploy-flow/plan-checks.js';
import { refuseStatefulPropertyReplacement } from '../../../src/deployment/deploy-engine/update-replace/preflight.js';
import {
  declaredNamePropertyFor,
  replaceFreesKeptName,
} from '../../../src/deployment/deploy-engine/update-replace/declared-name.js';
import { refuseStatefulReplaceResourceTargets } from '../../../src/deployment/replace-resource-targets.js';
import { STATEFUL_TYPES } from '../../../src/provisioning/stateful-types.js';
import { CdkdError } from '../../../src/utils/error-handler.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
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

const NAMED_ARM = '--force-stateful-recreation alone cannot replace it';
const BARE_FLAG = 'Re-run with --force-stateful-recreation';
const TARGET_CLAUSE = 'the template declares';

describe('the refusals take --replace as a required parameter', () => {
  it('types', () => {
    expectTypeOf<Parameters<typeof refuseStatefulPropertyReplacement>[0]['replace']>().toEqualTypeOf<boolean>();
    expectTypeOf<Parameters<typeof refuseStatefulReplaceResourceTargets>[0]['replace']>().toEqualTypeOf<boolean>();
    expectTypeOf<Parameters<typeof findStatefulTemplateReplacementRefusals>[0]['replace']>().toEqualTypeOf<boolean>();
  });
});

// ---------------------------------------------------------------------------
// The deploy's plan, driven through the engine with the real diff: a named
// table whose kept TableName collides create-first, and frees under --replace.

const STACK = 'replace-flag-plan-stack';
const REGION = 'us-east-1';
const TABLE_TYPE = 'AWS::DynamoDB::Table';
const NAME = 'kept-table';
const KEY_PK = [{ AttributeName: 'pk', KeyType: 'HASH' }];
const KEY_PK_SK = [...KEY_PK, { AttributeName: 'sk', KeyType: 'RANGE' }];
const ATTRS_PK = [{ AttributeName: 'pk', AttributeType: 'S' }];
const ATTRS_PK_SK = [...ATTRS_PK, { AttributeName: 'sk', AttributeType: 'S' }];

function tableProps(v2: 'key' | 'billing' | 'none'): Record<string, unknown> {
  return {
    TableName: NAME,
    KeySchema: v2 === 'key' ? KEY_PK_SK : KEY_PK,
    AttributeDefinitions: v2 === 'key' ? ATTRS_PK_SK : ATTRS_PK,
    BillingMode: v2 === 'billing' ? 'PROVISIONED' : 'PAY_PER_REQUEST',
    ...(v2 === 'billing' && {
      ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 1 },
    }),
  };
}

const template = (v2: 'key' | 'billing'): CloudFormationTemplate => ({
  Resources: { Table: { Type: TABLE_TYPE, Properties: tableProps(v2) } },
});

function priorState(): StackState {
  const properties = tableProps('none');
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    resources: {
      Table: {
        physicalId: NAME,
        resourceType: TABLE_TYPE,
        properties,
        observedProperties: properties,
        attributes: {},
        dependencies: [],
        provisionedBy: 'sdk',
      } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  };
}

const errorText = async (p: Promise<unknown>): Promise<string> => {
  const error = await p.then(
    () => undefined,
    (e: unknown) => e
  );
  const out: string[] = [];
  for (let e = error; e instanceof Error; e = e.cause) out.push(e.message);
  return out.join('\n');
};

describe('DeployEngine - the plan refusal reads the run --replace (go-to-k/cdkd#8125)', () => {
  let provider: Record<'create' | 'update' | 'delete' | 'getAttribute', ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    provider = {
      create: vi.fn().mockResolvedValue({ physicalId: 'new', attributes: {} }),
      update: vi.fn((_id: string, physicalId: string) =>
        Promise.resolve({ physicalId, wasReplaced: false })
      ),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
    };
  });

  function makeEngine(options: Record<string, unknown>): DeployEngine {
    return new DeployEngine(
      {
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
      } as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      new DagBuilder(),
      new DiffCalculator(),
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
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
    provider.create.mock.calls.length +
    provider.update.mock.calls.length +
    provider.delete.mock.calls.length;

  it('premise: the holder proof keys the table name, so --replace frees it', () => {
    expect(declaredNamePropertyFor(TABLE_TYPE)).toBe('TableName');
    expect(replaceFreesKeptName(TABLE_TYPE)).toBe(true);
  });

  it('template replacement without --replace: the named arm', async () => {
    const text = await errorText(makeEngine({}).deploy(STACK, template('key')));
    expect(text).toContain('Table (AWS::DynamoDB::Table) requires replacement');
    expect(text).toContain(NAMED_ARM);
    expect(providerCalls()).toBe(0);
  });

  it('template replacement under --replace: only the flag', async () => {
    const text = await errorText(makeEngine({ replace: true }).deploy(STACK, template('key')));
    expect(text).toContain('Table (AWS::DynamoDB::Table) requires replacement');
    expect(text).not.toContain(NAMED_ARM);
    expect(text).toContain(BARE_FLAG);
    expect(providerCalls()).toBe(0);
  });

  const replaceResource = { replaceResources: { stackName: STACK, logicalIds: new Set(['Table']) } };

  it('--replace-resource without --replace: names the declared name', async () => {
    const text = await errorText(makeEngine(replaceResource).deploy(STACK, template('billing')));
    expect(text).toContain('--replace-resource names a stateful resource');
    expect(text).toContain(`${TARGET_CLAUSE} TableName`);
    expect(providerCalls()).toBe(0);
  });

  it('--replace-resource under --replace: no collision clause', async () => {
    const text = await errorText(
      makeEngine({ ...replaceResource, replace: true }).deploy(STACK, template('billing'))
    );
    expect(text).toContain('--replace-resource names a stateful resource');
    expect(text).not.toContain(TARGET_CLAUSE);
    expect(providerCalls()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Every named stateful type x --replace: the plan's finder words the refusal
// exactly as the resource's guard does, and the --replace-resource line names
// the collision exactly where the run would meet it.

const IMMUTABLE = 'SomeImmutableProperty';
const NAMED = [...STATEFUL_TYPES]
  .map((t) => [t, declaredNamePropertyFor(t)] as const)
  .filter((row): row is readonly [string, string] => row[1] !== undefined);
const CASES = NAMED.flatMap(([t, p]) => [
  [t, p, false],
  [t, p, true],
] as const);

function guardMessage(change: ResourceChange, record: ResourceState, replace: boolean): string {
  try {
    refuseStatefulPropertyReplacement(
      { forceStatefulRecreation: false, replace, stackRegion: REGION },
      {
        change,
        currentProps: change.currentProperties ?? {},
        currentResource: record,
        logicalId: 'Res',
        oldResourceType: record.resourceType,
        resourceType: change.resourceType,
        typeChanged: false,
      }
    );
  } catch (error) {
    if (error instanceof CdkdError && error.code === 'STATEFUL_REPLACE_BLOCKED') return error.message;
    throw error;
  }
  return '';
}

describe('every named stateful type x --replace', () => {
  it('covers a real population (floor)', () => {
    // 2026-12-12: 53 named types, both sides of replaceFreesKeptName present.
    expect(NAMED.length).toBeGreaterThanOrEqual(50);
    expect(NAMED.some(([t]) => replaceFreesKeptName(t))).toBe(true);
    expect(NAMED.some(([t]) => !replaceFreesKeptName(t))).toBe(true);
  });

  it.each(CASES)('%s (%s kept), replace=%s: plan == resource guard', (resourceType, property, replace) => {
    const record = { physicalId: 'old', resourceType, properties: { [property]: 'kept' } } as ResourceState;
    const change = {
      logicalId: 'Res',
      changeType: 'UPDATE',
      resourceType,
      currentProperties: { [property]: 'kept', [IMMUTABLE]: 'a' },
      desiredProperties: { [property]: 'kept', [IMMUTABLE]: 'b' },
      propertyChanges: [{ path: IMMUTABLE, oldValue: 'a', newValue: 'b', requiresReplacement: true }],
    } as ResourceChange;
    const plan = findStatefulTemplateReplacementRefusals({
      changes: new Map([['Res', change]]),
      state: { resources: { Res: record } },
      template: { Resources: { Res: { Type: resourceType, Properties: change.desiredProperties } } },
      stackName: 'S', stackRegion: REGION,
      replace,
    });
    const guard = guardMessage(change, record, replace);
    expect(guard).not.toBe('');
    expect(plan).toEqual([guard]);
  });

  it.each(CASES)('%s (%s kept), replace=%s: --replace-resource names the collision iff the run meets it', (resourceType, property, replace) => {
    let message = '';
    try {
      refuseStatefulReplaceResourceTargets({
        targetIds: ['Res'],
        state: {
          resources: { Res: { physicalId: 'old', resourceType, properties: { [property]: 'kept' } } },
        } as unknown as StackState,
        template: { Resources: { Res: { Type: resourceType, Properties: { [property]: 'kept' } } } },
        forceStatefulRecreation: false,
        replace,
      });
    } catch (error) {
      if (!(error instanceof CdkdError && error.code === 'STATEFUL_REPLACE_BLOCKED')) throw error;
      message = error.message;
    }
    expect(message).not.toBe('');
    expect(message.includes(`${TARGET_CLAUSE} ${property}`)).toBe(
      !(replace && replaceFreesKeptName(resourceType))
    );
  });
});
