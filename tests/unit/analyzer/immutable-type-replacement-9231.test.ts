import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#9231: a type without an update handler (`ProvisioningType: IMMUTABLE`) is replaced
 * by every change, also one of a property its schema does not list as create-only.
 */

const registry = vi.hoisted(() => ({ provisioningType: 'IMMUTABLE', fail: false, calls: 0 }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: (command: { input: { TypeName: string } }) => {
        registry.calls++;
        if (registry.fail) {
          return Promise.reject(
            Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' })
          );
        }
        const isConfig = command.input.TypeName === 'AWS::MediaPackage::PackagingConfiguration';
        return Promise.resolve({
          ProvisioningType: isConfig ? registry.provisioningType : 'FULLY_MUTABLE',
          Schema: JSON.stringify({
            createOnlyProperties: isConfig ? ['/properties/Id'] : ['/properties/Fixed'],
            additionalProperties: false,
          }),
        });
      },
    },
  }),
}));

import { ChangeAllowance } from '../../../src/analyzer/allow-change.js';
import { findDestructiveChanges } from '../../../src/analyzer/destructive-changes.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import {
  NO_UPDATE_HANDLER_REASON,
  refusedUpdateVerdict,
} from '../../../src/analyzer/diff-calculator/immutable-type-replacement.js';
import { diffTreeToJson } from '../../../src/cli/commands/diff-recursive/json.js';
import { renderDiffTree } from '../../../src/cli/commands/diff-recursive/render.js';
import type { DiffTreeNode } from '../../../src/cli/commands/diff-recursive/types.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { findStatefulTemplateReplacementRefusals } from '../../../src/deployment/deploy-engine/deploy-flow/plan-checks.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { PropertyChange, ResourceChange, StackState } from '../../../src/types/state.js';

const CONFIG = 'AWS::MediaPackage::PackagingConfiguration';
const READER = 'AWS::MediaPackage::Channel';
const BASE = { Id: 'cfg', PackagingGroupId: 'group', HlsPackage: { SegmentDurationSeconds: 6 } };

function stateOf(provisionedBy: 'sdk' | 'cc-api' | undefined = 'cc-api'): StackState {
  const record = (resourceType: string, physicalId: string, properties: Record<string, unknown>) => ({
    resourceType,
    physicalId,
    properties,
    attributes: {},
    dependencies: [],
    ...(provisionedBy && { provisionedBy }),
  });
  return {
    version: 16,
    stackName: 'S',
    region: 'us-east-1',
    resources: {
      Config: record(CONFIG, 'cfg', BASE),
      Reader: record(READER, 'reader', { Id: 'r', Fixed: 'cfg' }),
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
}

const templateOf = (
  properties: Record<string, unknown>,
  extra: Record<string, unknown> = {}
): CloudFormationTemplate =>
  ({
    Resources: {
      Config: { Type: CONFIG, Properties: { ...BASE, ...properties }, ...extra },
      Reader: { Type: READER, Properties: { Id: 'r', Fixed: { Ref: 'Config' } } },
    },
  }) as unknown as CloudFormationTemplate;

const resolveRefs = async (value: unknown): Promise<unknown> =>
  JSON.parse(JSON.stringify(value).replaceAll('{"Ref":"Config"}', '"cfg"'));

const plan = (
  properties: Record<string, unknown>,
  provisionedBy?: 'sdk' | 'cc-api',
  extra?: Record<string, unknown>
) =>
  new DiffCalculator().calculateDiff(
    stateOf(provisionedBy),
    templateOf(properties, extra),
    resolveRefs
  );

const NEXT = { HlsPackage: { SegmentDurationSeconds: 4 } };

describe('an update of a type without an update handler (#9231)', () => {
  beforeEach(() => {
    clearCreateOnlyPropertiesCache();
    Object.assign(registry, { provisioningType: 'IMMUTABLE', fail: false, calls: 0 });
  });

  it('is planned as a replacement, for display and approval only', async () => {
    const change = (await plan(NEXT)).get('Config')!;
    expect(change.providerReplacement).toBe(NO_UPDATE_HANDLER_REASON);
    expect(change.updateUnsupported).toBe('will');
    expect(change.propertyChanges?.some((pc) => pc.requiresReplacement)).toBe(false);
  });

  it('is listed as destructive, with the order the deploy uses', async () => {
    const changes = await plan(NEXT);
    const found = findDestructiveChanges('S', changes.values(), stateOf().resources, templateOf(NEXT));
    expect(found.find((c) => c.logicalId === 'Config')).toMatchObject({
      impact: 'WILL_REPLACE',
      earlyDelete: 'recreate',
    });
    const retained = templateOf(NEXT, { UpdateReplacePolicy: 'Retain' });
    const kept = findDestructiveChanges('S', changes.values(), stateOf().resources, retained);
    expect(kept.find((c) => c.logicalId === 'Config')).not.toHaveProperty('earlyDelete');
  });

  it('lists a resource that reads it through a create-only property', async () => {
    const changes = await plan(NEXT);
    const found = findDestructiveChanges('S', changes.values(), stateOf().resources, templateOf(NEXT));
    expect(found.find((c) => c.logicalId === 'Reader')?.impact).toBe('MAY_REPLACE');
  });

  it('reads the registry no more often than for a type with an update handler', async () => {
    await plan(NEXT);
    const immutable = registry.calls;
    clearCreateOnlyPropertiesCache();
    registry.calls = 0;
    registry.provisioningType = 'FULLY_MUTABLE';
    await plan({ ...NEXT, Id: 'other' });
    expect(immutable).toBeLessThanOrEqual(registry.calls);
  });

  it.each([
    ['the type has an update handler', () => (registry.provisioningType = 'FULLY_MUTABLE'), 'cc-api', NEXT],
    ['the registry cannot be read', () => (registry.fail = true), 'cc-api', NEXT],
    ['an SDK provider manages the resource', () => undefined, 'sdk', NEXT],
    ['nothing changed', () => undefined, 'cc-api', {}],
    ['a create-only property replaces it anyway', () => undefined, 'cc-api', { ...NEXT, Id: 'new' }],
  ] as const)('adds no mark when %s', async (_name, arrange, provisionedBy, properties) => {
    arrange();
    const change = (await plan(properties, provisionedBy)).get('Config')!;
    expect(change.providerReplacement).toBeUndefined();
    expect(change.updateUnsupported).toBeUndefined();
  });

  it('is shown by cdkd diff, in text and JSON', async () => {
    const changes = await plan(NEXT);
    const node = {
      stackName: 'S',
      displayName: 'S',
      region: 'us-east-1',
      changes,
      outputChanges: [],
      adoptedOrphans: [],
      blocking: [],
      unreadable: [],
      unreadableContainers: [],
      unreadableOrphans: [],
      destructiveChanges: [],
      ccApiRoutes: new Map(),
      children: [],
    } as unknown as DiffTreeNode;
    const lines: string[] = [];
    renderDiffTree(node, true, (line: string) => lines.push(line));
    expect(lines.join('\n')).toContain(`[requires replacement: ${NO_UPDATE_HANDLER_REASON}`);
    const json = diffTreeToJson(node).changes.find((c) => c.logicalId === 'Config');
    expect(json).toMatchObject({
      providerReplacement: NO_UPDATE_HANDLER_REASON,
      updateUnsupported: 'will',
    });
  });

  it.each([
    ['the changed property', [`destructive=${CONFIG}#HlsPackage`], 0],
    ['the whole resource', [`destructive=${CONFIG}`], 0],
    ['another property', [`destructive=${CONFIG}#DashPackage`], 1],
  ])('--allow-change for %s', async (_name, rules, left) => {
    const changes = await plan(NEXT);
    const records = stateOf().resources;
    const { changes: open } = new ChangeAllowance(rules).filter({
      check: 'destructive',
      changes: [changes.get('Config')!],
      records,
    });
    expect(findDestructiveChanges('S', open, records)).toHaveLength(left);
  });
});

describe('a create-only property and another one change together (#9231)', () => {
  beforeEach(() => {
    clearCreateOnlyPropertiesCache();
    Object.assign(registry, { provisioningType: 'IMMUTABLE', fail: false, calls: 0 });
  });

  it.each([
    [['#Id'], 'WILL_REPLACE'],
    [['#HlsPackage'], 'WILL_REPLACE'],
    [['#Id', '#HlsPackage'], undefined],
  ])('rules for %s leave %s', async (properties, impact) => {
    const changes = await plan({ ...NEXT, Id: 'new' });
    const records = stateOf().resources;
    const { changes: open } = new ChangeAllowance(
      properties.map((p) => `destructive=${CONFIG}${p}`)
    ).filter({ check: 'destructive', changes: [changes.get('Config')!], records });
    expect(findDestructiveChanges('S', open, records)[0]?.impact).toBe(impact);
  });
});

describe('the stateful guard at plan time (#9231)', () => {
  beforeEach(() => {
    clearCreateOnlyPropertiesCache();
    Object.assign(registry, { provisioningType: 'IMMUTABLE', fail: false, calls: 0 });
  });

  const refusals = async (extra: Record<string, unknown> = {}, next: Record<string, unknown> = NEXT) =>
    findStatefulTemplateReplacementRefusals({
      changes: await plan(next, 'cc-api', extra),
      state: { resources: stateOf().resources },
      template: templateOf(next, extra),
      stackRegion: 'us-east-1',
      replace: false,
    });

  it('refuses the replacement before the deploy starts', async () => {
    const found = await refusals();
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('cannot be updated in place by the provisioning layer');
    expect(found[0]).toContain('--force-stateful-recreation');
  });

  it('lets UpdateReplacePolicy: Retain through', async () => {
    expect(await refusals({ UpdateReplacePolicy: 'Retain' })).toEqual([]);
  });

  it('does not judge a value the plan cannot settle', async () => {
    expect(await refusals({}, { HlsPackage: '{{resolve:ssm:/p}}' })).toEqual([]);
  });
});

describe('refusedUpdateVerdict', () => {
  const row = (flags: Partial<PropertyChange>): PropertyChange =>
    ({ path: 'P', oldValue: 1, newValue: 2, requiresReplacement: false, ...flags }) as PropertyChange;
  it.each([
    ['a plain change', [row({})], 'will'],
    ['a value another change may move', [row({ inPlacePropagated: true })], 'may'],
    ['a value known only after the deploy', [row({ newValueKnownAfterDeploy: true })], 'may'],
    ['a re-sent unsettled value', [row({ unsettled: true })], 'may'],
    ['a plain change beside an uncertain one', [row({ unsettled: true }), row({})], 'will'],
    ['a certain replacement', [row({ requiresReplacement: true }), row({})], undefined],
    ['a possible replacement alone', [row({ requiresReplacement: true, replacementPropagated: true })], undefined],
    ['a re-check of a NoEcho value alone', [row({ noEchoPromoted: true })], undefined],
    ['no property', [], undefined],
  ] as const)('%s', (_name, propertyChanges, expected) => {
    expect(refusedUpdateVerdict({ propertyChanges: [...propertyChanges] })).toBe(expected);
  });

  it('an uncertain one is a possible replacement', () => {
    const change = {
      logicalId: 'Config',
      changeType: 'UPDATE',
      resourceType: CONFIG,
      propertyChanges: [row({ unsettled: true })],
      providerReplacement: NO_UPDATE_HANDLER_REASON,
      updateUnsupported: 'may',
    } as ResourceChange;
    expect(findDestructiveChanges('S', [change], stateOf().resources)[0]?.impact).toBe('MAY_REPLACE');
  });
});
