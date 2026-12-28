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
import {
  markUnmeasuredMoves,
  replacingByRow,
  withoutUnmeasuredMoves,
} from '../../../src/analyzer/diff-calculator/unmeasured-moves.js';
import {
  noteRevisionMove,
  revisionMovesOfReRecords,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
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
      for (const attribute of t.propertyAttributes ?? []) {
        if (verdictOf(t.type, attribute) !== 'unchanged') wrong.push(`${t.type}.${attribute}: property`);
      }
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
      expect(verdictOf(type, 'Endpoint')).toBe('unmeasured');
      expect(verdictOf(type, REF_READ)).toBe('unchanged');
    }
  );

  it('a type name that is an Object.prototype key is no table hit', () => {
    expect(verdictOf('constructor', 'Endpoint')).toBe('unmeasured');
  });

  it('an attribute or a member newer than the audit may move', () => {
    expect(verdictOf('AWS::EC2::NetworkInterface', 'BrandNewAttr')).toBe('unmeasured');
    expect(verdictOf('AWS::SQS::Queue', 'BrandNewAttr')).toBe('unmeasured');
    expect(
      verdictOf('AWS::ServiceCatalog::CloudFormationProvisionedProduct', 'Outputs.FunctionArn')
    ).not.toBe('unchanged');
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
        propertyChanges: [
          {
            path: 'Value',
            inPlacePropagated: true,
            requiresReplacement: false,
            unmeasuredMove: 'row',
          },
        ],
      });
      // The export guard judges the plan main would have made.
      expect(withoutUnmeasuredMoves(changes).get('Reader')?.changeType).toBe('NO_CHANGE');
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
      ).toMatchObject([{ exportName: 'S:Out', reason: 'deferred', unmeasured: true }]);
    }
  );
});

describe('the reported stack (go-to-k/cdkd#9627)', () => {
  it('an edited product artifact plans its reader and the replacement of its association', async () => {
    const id = {
      'Fn::Select': [0, { 'Fn::Split': ['|', { 'Fn::GetAtt': ['Pr', 'ProvisioningArtifactIds'] }] }],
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
    // Measured, so the export guard judges it too.
    expect(withoutUnmeasuredMoves(changes)).toEqual(changes);
  });

  const PRODUCT = 'AWS::ServiceCatalog::CloudFormationProduct';
  const a = (Name: string | undefined, url: string, Description?: string) => ({
    ...(Name !== undefined && { Name }),
    ...(Description !== undefined && { Description }),
    Info: { LoadTemplateFromURL: url },
  });
  const flag = (value: unknown) => ({ ReplaceProvisioningArtifacts: value });
  // [label, recorded, desired, ids move, names move], as measured with CloudFormation.
  it.each([
    ['the product description', { Description: 'a' }, { Description: 'b' }, false, false],
    ['an artifact description', [a('v1', 'u', 'x')], [a('v1', 'u', 'y')], false, false],
    ['an artifact name', [a('v1', 'u')], [a('v2', 'u')], true, true],
    ['an artifact template', [a('v1', 'u')], [a('v1', 'w')], true, true],
    ['an added artifact', [a('v1', 'u')], [a('v1', 'u'), a('v2', 'u')], true, true],
    ['an unnamed artifact', [a(undefined, 'u')], [a(undefined, 'w')], true, true],
    ['an unresolved list', [a('v1', 'u')], { Ref: 'P' }, true, true],
    ['the flag set', flag(false), flag(true), true, true],
    ['the flag cleared', flag(true), flag(false), false, false],
    ['the flag cleared in another spelling', flag(true), flag('False'), false, false],
    ['the flag removed', flag(true), {}, false, false],
    [
      'the product description while the flag is set',
      { Description: 'a', ...flag(true) },
      { Description: 'b', ...flag(true) },
      true,
      true,
    ],
    [
      'the product description under a flag only the deploy knows',
      { Description: 'a', ...flag(true) },
      { Description: 'b', ...flag({ Ref: 'P' }) },
      true,
      true,
    ],
  ] as const)('%s', (_label, recorded, desired, ids, names) => {
    const listed = (v: unknown): Record<string, unknown> =>
      Array.isArray(v) || (v as object).hasOwnProperty('Ref')
        ? { ProvisioningArtifactParameters: v }
        : (v as Record<string, unknown>);
    const [currentProperties, desiredProperties] = [listed(recorded), listed(desired)];
    const change: ResourceChange = {
      logicalId: 'Pr',
      resourceType: PRODUCT,
      changeType: 'UPDATE',
      currentProperties,
      desiredProperties,
      propertyChanges: [
        ...new Set([...Object.keys(currentProperties), ...Object.keys(desiredProperties)]),
      ]
        .filter(
          (k) => JSON.stringify(currentProperties[k]) !== JSON.stringify(desiredProperties[k])
        )
        .map((path) => ({
          path,
          oldValue: currentProperties[path],
          newValue: desiredProperties[path],
          requiresReplacement: false,
        })),
    };
    const moves = (attribute: string): boolean =>
      readsInPlaceMovedValue({ 'Fn::GetAtt': ['Pr', attribute] }, new Map([['Pr', change]]));
    expect([moves('ProvisioningArtifactIds'), moves('ProvisioningArtifactNames')]).toEqual([
      ids,
      names,
    ]);
  });

  it.each([
    ['by name, whatever the order', 'v1|v2', 'pa-old1|pa-keep2', 'v2|v1', 'pa-keep2|pa-new1'],
    ['by the only one gone', 'v1|v2', 'pa-old1|pa-keep2', 'v2|v0', 'pa-keep2|pa-new1'],
  ])('a rollback moves a reader of one artifact id: %s', (_label, n1, ids1, n2, ids2) => {
    const record = (names: string, ids: string) => ({
      physicalId: 'prod-1',
      resourceType: PRODUCT,
      properties: {},
      attributes: { ProvisioningArtifactIds: ids, ProvisioningArtifactNames: names },
    });
    const moves = new Map();
    noteRevisionMove(
      moves,
      {
        logicalId: 'Pr',
        changeType: 'UPDATE',
        resourceType: PRODUCT,
        previousState: record(n1, ids1),
      } as never,
      { Pr: record(n2, ids2) } as never
    );
    expect([...moves.get('Pr')]).toEqual([
      [ids1, ids2],
      ['pa-old1', 'pa-new1'],
    ]);
  });

  it.each([
    ['no names on one side', undefined, 'pa-a|pa-b', 'v1|v2', 'pa-c|pa-d'],
    ['the same name twice', 'v1|v1', 'pa-a|pa-b', 'v1|v1', 'pa-c|pa-d'],
    ['more names than ids', 'v1|v2|v3', 'pa-a|pa-b', 'v1|v2|v3', 'pa-c|pa-d'],
    ['two gone under other names', 'v1|v2', 'pa-a|pa-b', 'w1|w2', 'pa-c|pa-d'],
  ])('a rollback pairs no single id with %s', (_label, n1, ids1, n2, ids2) => {
    const record = (names: string | undefined, ids: string) => ({
      physicalId: 'prod-1',
      resourceType: PRODUCT,
      properties: {},
      attributes: { ProvisioningArtifactIds: ids, ProvisioningArtifactNames: names },
    });
    const moves = new Map();
    noteRevisionMove(
      moves,
      {
        logicalId: 'Pr',
        changeType: 'UPDATE',
        resourceType: PRODUCT,
        previousState: record(n1, ids1),
      } as never,
      { Pr: record(n2, ids2) } as never
    );
    expect([...moves.get('Pr')]).toEqual([[ids1, ids2]]);
  });

  // Only a move the template proves may refuse the deploy up front.
  it.each([
    ['a renamed artifact', [a('v1', 'u')], [a('v2', 'u')], 'changed', 'unmeasured'],
['a new template', [a('v1', 'u')], [a('v1', 'w')], 'changed', 'unmeasured'],
    ['a new template beside another artifact', [a('v1', 'u'), a('v2', 'u')], [a('v1', 'w'), a('v2', 'u')], 'unmeasured', 'unmeasured'],
    ['an added artifact', [a('v1', 'u')], [a('v1', 'u'), a('v2', 'u')], 'unmeasured', 'unmeasured'],
    ['artifacts in another order', [a('v1', 'u'), a('v2', 'u')], [a('v2', 'u'), a('v1', 'u')], 'unmeasured', 'unmeasured'],
    ['a name only the deploy knows', [a('v1', 'u')], [a({ Ref: 'X' } as never, 'u')], 'unmeasured', 'unmeasured'],
  ])('%s: what the plan is certain of', (_label, oldValue, newValue, ids, names) => {
    const verdict = (attr: string) =>
      inPlaceMoveVerdict(
        PRODUCT,
        new Set([attr]),
        new Set(['ProvisioningArtifactParameters']),
        (prop) => (prop === 'ProvisioningArtifactParameters' ? { oldValue, newValue } : undefined)
      );
    expect(verdict('ProvisioningArtifactIds')).toBe(ids);
    expect(verdict('ProvisioningArtifactNames')).toBe(names);
  });

  it.each([
    ['a rollback that brings a second artifact back', 'pa-keep1|pa-old2', 'pa-keep1', 'pa-keep1|pa-back2'],
    ['a rollback from one artifact to two', 'pa-keep1', 'pa-keep1', 'pa-keep1|pa-back2'],
    ['a rollback from two artifacts to three', 'pa-k1|pa-k2|pa-old3', 'pa-k1|pa-k2', 'pa-k1|pa-k2|pa-back3'],
  ])('%s never puts the whole list where a part of it was', (_label, before, forward, after) => {
    const record = (ids: string) => ({
      physicalId: 'prod-1',
      resourceType: PRODUCT,
      properties: {},
      attributes: {
        ProvisioningArtifactIds: ids,
        ProvisioningArtifactNames: ids.split('|').map((_id, i) => `v${i + 1}`).join('|'),
      },
    });
    const moves = new Map();
    noteRevisionMove(
      moves,
      { logicalId: 'Pr', changeType: 'UPDATE', resourceType: PRODUCT, previousState: record(before) } as never,
      { Pr: record(after) } as never,
      new Map([['ProvisioningArtifactIds', forward]]),
      record(forward) as never
    );
    expect(moves.get('Pr')?.get(forward)).toBeUndefined();
  });

  it('a rollback also moves a reader that kept one id of the failed deploy', () => {
    const record = (names: string, ids: string) => ({
      physicalId: 'prod-1',
      resourceType: PRODUCT,
      properties: {},
      attributes: { ProvisioningArtifactIds: ids, ProvisioningArtifactNames: names },
    });
    const moves = new Map();
    noteRevisionMove(
      moves,
      {
        logicalId: 'Pr',
        changeType: 'UPDATE',
        resourceType: PRODUCT,
        previousState: record('v1|v2', 'pa-old1|pa-keep2'),
      } as never,
      { Pr: record('v1|v2', 'pa-back1|pa-keep2') } as never,
      undefined,
      record('w1|v2', 'pa-fwd1|pa-keep2') as never
    );
    expect(moves.get('Pr')?.get('pa-fwd1')).toBe('pa-back1');
    expect(moves.get('Pr')?.get('pa-old1')).toBe('pa-back1');
  });

  it('a drift revert moves a reader of one artifact id too', () => {
    const attributes = (names: string, ids: string) => ({
      ProvisioningArtifactIds: ids,
      ProvisioningArtifactNames: names,
    });
    const found = revisionMovesOfReRecords(
      {
        Pr: {
          physicalId: 'prod-1',
          resourceType: PRODUCT,
          properties: {},
          attributes: attributes('v1|v2', 'pa-old1|pa-keep2'),
        } as never,
      },
      new Map([
        ['Pr', { physicalId: 'prod-1', attributes: attributes('v2|v1', 'pa-keep2|pa-new1') }],
      ]) as never
    );
    expect(found.get('Pr')?.get('pa-old1')).toBe('pa-new1');
  });

  it('a version name that only moves in this deploy moves the ids', async () => {
    const properties = (display: string, name: unknown, Description: string) => ({
      F: { DisplayName: display, ProviderName: 'p' },
      Pr: { Name: 'n', Owner: 'o', ProvisioningArtifactParameters: [a(name as string, 'u', Description)] },
    });
    const old = properties('v1', 'v1', 'x');
    const next = properties('v2', { 'Fn::GetAtt': ['F', 'PortfolioName'] }, 'y');
    const PORTFOLIO = 'AWS::ServiceCatalog::Portfolio';
    // The product comes first, so the reader is judged before the product's row is.
    const changes = await new DiffCalculator().calculateDiff(
      {
        version: 1,
        stackName: 's',
        region: 'us-east-1',
        outputs: {},
        lastModified: 0,
        resources: {
          Reader: {
            physicalId: 'r',
            resourceType: 'AWS::SSM::Parameter',
            properties: { Type: 'String', Value: 'pa-1' },
            attributes: {},
            dependencies: ['Pr'],
          },
          Pr: {
            physicalId: 'prod-1',
            resourceType: PRODUCT,
            properties: old.Pr,
            attributes: { ProvisioningArtifactIds: 'pa-1', ProvisioningArtifactNames: 'v1' },
            dependencies: ['F'],
          },
          F: {
            physicalId: 'port-1',
            resourceType: PORTFOLIO,
            properties: old.F,
            attributes: { PortfolioName: 'v1' },
            dependencies: [],
          },
        },
      } as never,
      {
        Resources: {
          Reader: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Type: 'String', Value: { 'Fn::GetAtt': ['Pr', 'ProvisioningArtifactIds'] } },
          },
          Pr: { Type: PRODUCT, Properties: next.Pr },
          F: { Type: PORTFOLIO, Properties: next.F },
        },
      } as unknown as CloudFormationTemplate,
      async (value) =>
        JSON.parse(
          JSON.stringify(value)
            .replaceAll('{"Fn::GetAtt":["F","PortfolioName"]}', '"v1"')
            .replaceAll('{"Fn::GetAtt":["Pr","ProvisioningArtifactIds"]}', '"pa-1"')
        )
    );
    expect(changes.get('Reader')?.changeType).toBe('UPDATE');
  });

  it('a reader with its own change keeps it, without the replacement only the move may bring', () => {
    const row = (path: string, extra: object) => ({
      path,
      oldValue: 'a',
      newValue: 'b',
      requiresReplacement: true,
      inPlacePropagated: true as const,
      ...extra,
    });
    const own = row('Own', {});
    const raised = row('Raised', { requiresReplacement: false });
    const change: ResourceChange = {
      logicalId: 'R',
      resourceType: 'AWS::SQS::Queue',
      changeType: 'UPDATE',
      propertyChanges: [own, raised],
    };
    const changes = new Map([['R', change]]);
    const before = replacingByRow(changes);
    raised.requiresReplacement = true;
    markUnmeasuredMoves(changes, before);
    expect(
      withoutUnmeasuredMoves(changes)
        .get('R')
        ?.propertyChanges?.map((pc) => [pc.path, pc.requiresReplacement])
    ).toEqual([
      ['Own', true],
      ['Raised', false],
    ]);
  });

  it.each(['nestedChildHeal', 'nestedStackTagsChanged'] as const)(
    'the settled plan keeps a row that runs for %s alone',
    (flag) => {
      const row: ResourceChange = {
        logicalId: 'Child',
        resourceType: 'AWS::CloudFormation::Stack',
        changeType: 'UPDATE',
        propertyChanges: [
          {
            path: 'Parameters',
            oldValue: 'a',
            newValue: 'b',
            requiresReplacement: false,
            unmeasuredMove: 'row',
          },
        ],
      };
      const typeWithout = (change: ResourceChange) =>
        withoutUnmeasuredMoves(new Map([['Child', change]])).get('Child')?.changeType;
      expect(typeWithout(row)).toBe('NO_CHANGE');
      expect(typeWithout({ ...row, [flag]: true })).toBe('UPDATE');
    }
  );
});
