import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: () =>
        Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDeniedException' })),
    },
  }),
}));

import {
  classifyByRule,
  loadInputs,
  MOVING_RULES,
  classificationKeyFor,
} from '../../../scripts/gen-in-place-attr-coverage.js';
import { SDK_IN_PLACE_ATTR_CLASSIFICATION } from '../../../scripts/in-place-attr-classification.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { UNMEASURED_IN_PLACE_ATTRS } from '../../../src/analyzer/diff-calculator/in-place-cc-derived-attrs.generated.js';
import {
  inPlaceMoveVerdict,
  readsInPlaceMovedValue,
} from '../../../src/analyzer/diff-calculator/in-place-promotion.js';
import { REF_READ } from '../../../src/analyzer/diff-calculator/shared.js';
import { findAffectedExports } from '../../../src/deployment/export-change-guard.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

const UNRELATED = 'UnrelatedSetting9627';
const inputs = loadInputs();

/** Why an edit of another property leaves the attribute alone; undefined when nothing says so. */
function heldStill(type: string, attribute: string): string | undefined {
  const byAttr = SDK_IN_PLACE_ATTR_CLASSIFICATION[type] ?? {};
  const key = classificationKeyFor(byAttr, attribute);
  if (key !== undefined) {
    const row = byAttr[key]!;
    // A nested stack's bare `Outputs` is no readable attribute.
    if (row.kind === 'prefix') return attribute.startsWith(row.prefix) ? undefined : 'no family';
    const { kind } = row;
    return kind === 'never' || kind === 'moved-by' ? kind : undefined;
  }
  const t = inputs.types.find((x) => x.type === type)!;
  const rule = inputs.registered.has(type) ? undefined : classifyByRule(t, attribute);
  return rule !== undefined && !MOVING_RULES.has(rule) ? rule : undefined;
}

const verdictOf = (type: string, attribute: string) =>
  inPlaceMoveVerdict(type, new Set([attribute]), new Set([UNRELATED]), () => undefined);

const upstream = (type: string): ResourceChange => ({
  logicalId: 'Up',
  resourceType: type,
  changeType: 'UPDATE',
  propertyChanges: [{ path: UNRELATED, oldValue: 'a', newValue: 'b', requiresReplacement: false }],
});

describe('an attribute counts as fixed only where the audit says why (go-to-k/cdkd#9627)', () => {
  it('every audited pair: unchanged exactly when a verdict or a rule holds it still', () => {
    const wrong: string[] = [];
    let still = 0;
    let moving = 0;
    for (const t of inputs.types) {
      const extra = inputs.registryOnly[t.type] ?? [];
      for (const attribute of [...t.attributes, ...extra]) {
        const held = extra.includes(attribute) ? undefined : heldStill(t.type, attribute);
        if (held === undefined) moving++;
        else still++;
        if ((verdictOf(t.type, attribute) === 'unchanged') !== (held !== undefined)) {
          wrong.push(`${t.type}.${attribute}: ${held ?? 'nothing holds it still'}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(still).toBeGreaterThan(3000);
    expect(moving).toBeGreaterThan(2000);
  });

  it.each(['AWS::NewService::NewThing', 'MyOrg::Net::Gateway', 'MyOrg::Net::Gateway::MODULE'])(
    'a type no audit knows may move any attribute, never its Ref: %s',
    (type) => {
      expect(verdictOf(type, 'Endpoint')).toBe('after-update');
      expect(verdictOf(type, REF_READ)).toBe('unchanged');
    }
  );

  it('a type name that is an Object.prototype key is no table hit', () => {
    expect(verdictOf('constructor', 'Endpoint')).toBe('after-update');
  });

  const cases = Object.entries(UNMEASURED_IN_PLACE_ATTRS).map(
    ([type, attrs]) => [type, attrs[0]!] as const
  );

  it.each([...cases, ['MyOrg::Net::Gateway', 'Endpoint'] as const])(
    '%s %s: the plan, the cross-stack preview and the export guard all look again',
    async (type, attribute) => {
      const value = { 'Fn::GetAtt': ['Up', attribute] };
      const state = {
        version: 1,
        stackName: 'S',
        resources: {
          Up: {
            physicalId: 'up',
            resourceType: type,
            properties: { [UNRELATED]: 'a' },
            attributes: { [attribute]: 'recorded' },
          },
          Reader: {
            physicalId: 'reader',
            resourceType: 'AWS::SSM::Parameter',
            properties: { Type: 'String', Value: 'recorded' },
            attributes: {},
          },
        },
        outputs: { Out: 'recorded', 'S:Out': 'recorded' },
        exportNames: ['S:Out'],
        lastModified: 0,
      } as unknown as StackState;
      const template = {
        Resources: {
          Up: { Type: type, Properties: { [UNRELATED]: 'b' } },
          Reader: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: value } },
        },
        Outputs: { Out: { Value: value, Export: { Name: 'S:Out' } } },
      } as unknown as CloudFormationTemplate;
      const resolve = (v: unknown): Promise<unknown> =>
        Promise.resolve(
          JSON.parse(JSON.stringify(v).replaceAll(JSON.stringify(value), '"recorded"'))
        );
      const changes = await new DiffCalculator().calculateDiff(state, template, resolve);
      expect(changes.get('Reader')).toMatchObject({
        changeType: 'UPDATE',
        propertyChanges: [{ path: 'Value', inPlacePropagated: true, requiresReplacement: false }],
      });
      expect(readsInPlaceMovedValue(value, new Map([['Up', upstream(type)]]))).toBe(true);
      // `deferred`: judged by the value after the update, never refused at plan time.
      expect(
        await findAffectedExports({
          template,
          conditions: {},
          changes: new Map([['Up', upstream(type)]]),
          currentState: state,
          resolve: () => Promise.resolve('recorded'),
          replaces: () => false,
        })
      ).toMatchObject([{ exportName: 'S:Out', reason: 'deferred' }]);
    }
  );
});

describe('the reported stack (go-to-k/cdkd#9627)', () => {
  it('an edited product artifact plans its reader and the replacement of its association', async () => {
    const id = {
      'Fn::Select': [0, { 'Fn::Split': [',', { 'Fn::GetAtt': ['Pr', 'ProvisioningArtifactIds'] }] }],
    };
    const artifact = (Name: string) => ({
      Name: 'p',
      Owner: 'o',
      ProvisioningArtifactParameters: [{ Name, Info: { LoadTemplateFromURL: 'https://x/t.json' } }],
    });
    const association = { ProductId: 'prod-1', ServiceActionId: 'act-1' };
    const state = {
      version: 1,
      stackName: 'S',
      resources: {
        Pr: {
          physicalId: 'prod-1',
          resourceType: 'AWS::ServiceCatalog::CloudFormationProduct',
          properties: artifact('v1'),
          attributes: { ProvisioningArtifactIds: 'pa-old' },
        },
        Aa: {
          physicalId: 'prod-1|pa-old|act-1',
          resourceType: 'AWS::ServiceCatalog::ServiceActionAssociation',
          properties: { ...association, ProvisioningArtifactId: 'pa-old' },
          attributes: {},
        },
        P1: {
          physicalId: 'p1',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Type: 'String', Value: 'pa-old' },
          attributes: {},
        },
      },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    const template = {
      Resources: {
        Pr: { Type: 'AWS::ServiceCatalog::CloudFormationProduct', Properties: artifact('v2') },
        Aa: {
          Type: 'AWS::ServiceCatalog::ServiceActionAssociation',
          Properties: { ...association, ProvisioningArtifactId: id },
        },
        P1: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: id } },
      },
    } as unknown as CloudFormationTemplate;
    const resolve = (v: unknown): Promise<unknown> =>
      Promise.resolve(JSON.parse(JSON.stringify(v).replaceAll(JSON.stringify(id), '"pa-old"')));
    const changes = await new DiffCalculator().calculateDiff(state, template, resolve);
    expect(changes.get('P1')?.propertyChanges).toMatchObject([
      { path: 'Value', inPlacePropagated: true, requiresReplacement: false },
    ]);
    expect(changes.get('Aa')?.propertyChanges).toMatchObject([
      { path: 'ProvisioningArtifactId', inPlacePropagated: true, requiresReplacement: true },
    ]);
  });
});
