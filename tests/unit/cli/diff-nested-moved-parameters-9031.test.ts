/**
 * go-to-k/cdkd#9031 (recurrence of #6796 / #8789): a nested stack reads its
 * parent through `Parameters`, and the diff previewed the child with the
 * parent's RECORDED values, so a change the parent's own plan moves was not
 * shown for the child and both `--fail-on` checks passed.
 *
 * The invariant: a value read by a nested stack is previewed as changing
 * exactly when a reader of the same value in the parent stack is. It is
 * generated over every upstream type and attribute the in-place and sibling
 * tables name, every changed property, the way the upstream changes, and the
 * shape of the read, and drives the whole walk (`buildDiffTree`).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: async () => {
        throw Object.assign(new Error('not in this test'), { name: 'TypeNotFoundException' });
      },
    })),
  };
});

vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-sts')>();
  return {
    ...actual,
    STSClient: vi.fn(() => ({
      send: vi.fn().mockResolvedValue({
        Account: '123456789012',
        Arn: 'arn:aws:iam::123456789012:user/test',
      }),
      destroy: vi.fn(),
    })),
  };
});

import { buildDiffTree } from '../../../src/cli/commands/diff-recursive.js';
import type { DiffTreeNode } from '../../../src/cli/commands/diff-recursive.js';
import { CrossStackPreview } from '../../../src/analyzer/cross-stack-preview.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import {
  IN_PLACE_UPDATE_ATTRS_MOVED_BY,
  IN_PLACE_UPDATE_DERIVED_ATTRS,
  REF_READ,
} from '../../../src/analyzer/diff-calculator/shared.js';
import { SIBLING_MOVED_ATTRS } from '../../../src/analyzer/diff-calculator/sibling-moved-attrs.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const REGION = 'us-east-1';
type Bag = Record<string, unknown>;

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdkd-9031-'));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const record = (resourceType: string, properties: Bag, attributes: Bag = {}): ResourceState => ({
  resourceType,
  physicalId: 'physical-id',
  properties,
  attributes,
});
const stateOf = (
  stackName: string,
  resources: Record<string, ResourceState>,
  outputs: Bag = {}
): StackState =>
  ({ stackName, region: REGION, version: 16, lastModified: 0, outputs, resources }) as StackState;

const nestedRow = (asset: string, Parameters: Bag): CloudFormationTemplate['Resources'][string] => ({
  Type: 'AWS::CloudFormation::Stack',
  Properties: { TemplateURL: 'https://example.com/t.json', Parameters },
  Metadata: { 'aws:asset:path': asset },
});
const nestedRecord = (Parameters: Bag, attributes: Bag = {}): ResourceState =>
  record('AWS::CloudFormation::Stack', { TemplateURL: 'https://example.com/t.json', Parameters }, attributes);

const write = (name: string, template: CloudFormationTemplate): string => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(template));
  return file;
};

async function walk(
  template: CloudFormationTemplate,
  states: Record<string, StackState>,
  nested: Record<string, string>,
  crossStackPreview = new CrossStackPreview()
): Promise<DiffTreeNode> {
  const backend = {
    listStacks: async () => [],
    getState: async (name: string) =>
      Object.hasOwn(states, name)
        ? { state: structuredClone(states[name]), etag: 'e' }
        : null,
  } as unknown as S3StateBackend;
  return buildDiffTree({
    stackName: 'P',
    displayName: 'P',
    region: REGION,
    template: structuredClone(template),
    nestedTemplates: nested,
    recursive: true,
    stateBackend: backend,
    diffCalculator: new DiffCalculator(),
    crossStackPreview,
    cfnFallback: false,
    isNestedChild: false,
  });
}

const moves = (node: DiffTreeNode, id: string): boolean =>
  node.changes.get(id)!.changeType === 'UPDATE';
const childOf = (node: DiffTreeNode, name: string): DiffTreeNode =>
  node.children.find((c) => c.stackName === name)!;

const reader = (value: unknown): CloudFormationTemplate['Resources'][string] => ({
  Type: 'AWS::SQS::Queue',
  Properties: { QueueName: value },
});
const paramReaderTemplate: CloudFormationTemplate = {
  Parameters: { In: { Type: 'String' } },
  Resources: { Reader: reader({ Ref: 'In' }) },
} as unknown as CloudFormationTemplate;

/** Every upstream type with the attributes and properties worth reading and changing. */
const TYPES = (() => {
  const byType = new Map<string, { attrs: Set<string>; props: Set<string> }>();
  const entry = (type: string) => {
    if (!byType.has(type)) {
      byType.set(type, {
        attrs: new Set(['Arn', 'Value', REF_READ]),
        props: new Set(['Value', 'Description']),
      });
    }
    return byType.get(type)!;
  };
  for (const [type, attrs] of Object.entries(IN_PLACE_UPDATE_DERIVED_ATTRS)) {
    for (const attr of attrs) entry(type).attrs.add(attr);
  }
  for (const [type, byAttr] of Object.entries(IN_PLACE_UPDATE_ATTRS_MOVED_BY)) {
    for (const [attr, props] of Object.entries(byAttr)) {
      entry(type).attrs.add(attr);
      for (const prop of props) entry(type).props.add(prop);
    }
  }
  for (const [type, byAttr] of Object.entries(SIBLING_MOVED_ATTRS)) {
    for (const attr of Object.keys(byAttr)) entry(type).attrs.add(attr);
  }
  for (const type of ['AWS::SSM::Parameter', 'Custom::Thing']) entry(type);
  return [...byType]
    .filter(([type]) => type !== 'AWS::CloudFormation::Stack')
    .map(([type, e]) => ({ type, attrs: [...e.attrs], props: [...e.props] }));
})();

const caseArb = fc.constantFrom(...TYPES).chain(({ type, attrs, props }) =>
  fc.record({
    type: fc.constant(type),
    attr: fc.constantFrom(...attrs),
    changed: fc.uniqueArray(fc.constantFrom(...props), { maxLength: 2 }),
    change: fc.constantFrom('in-place', 'replaced'),
    shape: fc.constantFrom('plain', 'join', 'if'),
  })
);

describe('a nested stack reads what its parent moves (go-to-k/cdkd#9031)', () => {
  it('is previewed as changing exactly when a reader in the parent stack is', async () => {
    const child = write('reader.json', paramReaderTemplate);
    const seen = { moved: 0, still: 0 };
    await fc.assert(
      fc.asyncProperty(caseArb, async ({ type, attr, changed, change, shape }) => {
        const read =
          attr === REF_READ ? { Ref: 'Up' } : { 'Fn::GetAtt': ['Up', attr] };
        const value =
          shape === 'plain'
            ? read
            : shape === 'join'
              ? { 'Fn::Join': ['', ['p-', read]] }
              : { 'Fn::If': ['On', read, 'literal'] };
        const old = attr === REF_READ ? 'physical-id' : 'v';
        const recorded = shape === 'join' ? `p-${old}` : old;
        const properties = Object.fromEntries(changed.map((p) => [p, 'old']));
        const upstreamType = change === 'replaced' ? 'AWS::SNS::Topic' : type;
        const upstreamProps = change === 'replaced' ? { TopicName: 'old' } : properties;
        const states = {
          P: stateOf('P', {
            Up: record(upstreamType, upstreamProps, { [attr]: 'v' }),
            Same: record('AWS::SQS::Queue', { QueueName: recorded }),
            Kid: nestedRecord({ In: recorded }),
          }),
          'P~Kid': stateOf('P~Kid', { Reader: record('AWS::SQS::Queue', { QueueName: recorded }) }),
        };
        const template = {
          Conditions: { On: { 'Fn::Equals': ['a', 'a'] } },
          Resources: {
            Up: {
              Type: upstreamType,
              Properties: Object.fromEntries(Object.keys(upstreamProps).map((p) => [p, 'new'])),
            },
            Same: reader(value),
            Kid: nestedRow('reader.json', { In: value }),
          },
        } as unknown as CloudFormationTemplate;
        const node = await walk(template, states, { Kid: child });
        const same = moves(node, 'Same');
        seen[same ? 'moved' : 'still']++;
        expect(moves(childOf(node, 'P~Kid'), 'Reader')).toBe(same);
      }),
      { numRuns: 400 }
    );
    expect(seen.moved).toBeGreaterThan(50);
    expect(seen.still).toBeGreaterThan(20);
  });

  const ssm = (Value: string) => ({
    Type: 'AWS::SSM::Parameter',
    Properties: { Type: 'String', Value },
  });
  const ssmRecord = record('AWS::SSM::Parameter', { Type: 'String', Value: 'v1' }, { Value: 'v1' });
  const val = { 'Fn::GetAtt': ['Up', 'Value'] };
  const readerRecord = record('AWS::SQS::Queue', { QueueName: 'v1' });

  /** Parent value -> nested A -> A's output -> nested B, with B declared first. */
  const siblings = (upValue: string, aDescription: string) => {
    write('b.json', paramReaderTemplate);
    write('a.json', {
      Parameters: { In: { Type: 'String' } },
      Resources: {
        Inner: ssm('x'),
        Note: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: aDescription } },
      },
      Outputs: { Moved: { Value: { Ref: 'In' } }, Still: { Value: 'fixed' } },
    } as unknown as CloudFormationTemplate);
    return {
      template: {
        Resources: {
          B: nestedRow('b.json', { In: { 'Fn::GetAtt': ['A', 'Outputs.Moved'] } }),
          C: nestedRow('b.json', { In: { 'Fn::GetAtt': ['A', 'Outputs.Still'] } }),
          A: {
            ...nestedRow('a.json', { In: val }),
            Properties: {
              TemplateURL: `https://example.com/${aDescription}.json`,
              Parameters: { In: val },
            },
          },
          Up: ssm(upValue),
        },
      } as unknown as CloudFormationTemplate,
      states: {
        P: stateOf('P', {
          Up: ssmRecord,
          A: nestedRecord({ In: 'v1' }, { 'Outputs.Moved': 'v1', 'Outputs.Still': 'fixed' }),
          B: nestedRecord({ In: 'v1' }),
          C: nestedRecord({ In: 'fixed' }),
        }),
        'P~A': stateOf(
          'P~A',
          {
            Inner: record('AWS::SSM::Parameter', { Type: 'String', Value: 'x' }),
            Note: record('AWS::SSM::Parameter', { Type: 'String', Value: 'n1' }),
          },
          { Moved: 'v1', Still: 'fixed' }
        ),
        'P~B': stateOf('P~B', { Reader: readerRecord }),
        'P~C': stateOf('P~C', { Reader: record('AWS::SQS::Queue', { QueueName: 'fixed' }) }),
      },
      nested: {
        A: path.join(dir, 'a.json'),
        B: path.join(dir, 'b.json'),
        C: path.join(dir, 'b.json'),
      },
    };
  };

  it('follows a moved value through one nested stack into its sibling, whatever the order', async () => {
    const { template, states, nested } = siblings('v2', 'n1');
    const node = await walk(template, states, nested);
    expect(moves(childOf(node, 'P~B'), 'Reader')).toBe(true);
    expect(moves(childOf(node, 'P~C'), 'Reader')).toBe(false);
    expect(node.children.map((c) => c.stackName)).toEqual(['P~B', 'P~C', 'P~A']);
  });

  it("leaves a sibling unchanged when the producer nested stack updates but its outputs don't", async () => {
    const { template, states, nested } = siblings('v1', 'n2');
    const node = await walk(template, states, nested);
    expect(node.changes.get('A')!.changeType).toBe('UPDATE');
    expect(moves(childOf(node, 'P~A'), 'Note')).toBe(true);
    expect(moves(childOf(node, 'P~B'), 'Reader')).toBe(false);
    expect(moves(childOf(node, 'P~C'), 'Reader')).toBe(false);
  });

  it('reaches a grandchild through the child parameter', async () => {
    write('leaf.json', paramReaderTemplate);
    const mid = write('mid.json', {
      Parameters: { In: { Type: 'String' } },
      Resources: { G: nestedRow('leaf.json', { In: { 'Fn::Sub': '${In}' } }) },
    } as unknown as CloudFormationTemplate);
    const node = await walk(
      { Resources: { Up: ssm('v2'), Kid: nestedRow('mid.json', { In: val }) } } as never,
      {
        P: stateOf('P', { Up: ssmRecord, Kid: nestedRecord({ In: 'v1' }) }),
        'P~Kid': stateOf('P~Kid', { G: nestedRecord({ In: 'v1' }) }),
        'P~Kid~G': stateOf('P~Kid~G', { Reader: readerRecord }),
      },
      { Kid: mid }
    );
    const grandchild = childOf(childOf(node, 'P~Kid'), 'P~Kid~G');
    expect(moves(grandchild, 'Reader')).toBe(true);
  });

  it('does not preview the declared Default for a parameter the parent supplies', async () => {
    const child = write('default.json', {
      Parameters: { In: { Type: 'String', Default: 'v1' } },
      Resources: { Reader: reader({ Ref: 'In' }) },
    } as unknown as CloudFormationTemplate);
    const preview = new CrossStackPreview();
    preview.record(REGION, 'Producer', {
      exports: new Map([['x', { kind: 'unknown', producerStack: 'Producer' }]]),
      outputs: new Map(),
    });
    const node = await walk(
      { Resources: { Kid: nestedRow('default.json', { In: { 'Fn::ImportValue': 'x' } }) } } as never,
      {
        P: stateOf('P', { Kid: nestedRecord({ In: 'v1' }) }),
        'P~Kid': stateOf('P~Kid', { Reader: readerRecord }),
      },
      { Kid: child },
      preview
    );
    expect(moves(childOf(node, 'P~Kid'), 'Reader')).toBe(true);
  });

  it('shows an Fn::If over a moved value as unknown and warns about a gated resource', async () => {
    const child = write('cond.json', {
      Parameters: { In: { Type: 'String' } },
      Conditions: { C: { 'Fn::Equals': [{ Ref: 'In' }, 'v1'] } },
      Resources: {
        Reader: reader({ 'Fn::If': ['C', 'v1', 'other'] }),
        Gated: { ...reader('g'), Condition: 'C' },
      },
    } as unknown as CloudFormationTemplate);
    const run = (upValue: string) =>
      walk(
        { Resources: { Up: ssm(upValue), Kid: nestedRow('cond.json', { In: val }) } } as never,
        {
          P: stateOf('P', { Up: ssmRecord, Kid: nestedRecord({ In: 'v1' }) }),
          'P~Kid': stateOf('P~Kid', {
            Reader: readerRecord,
            Gated: record('AWS::SQS::Queue', { QueueName: 'g' }),
          }),
        },
        { Kid: child }
      );
    warn.mockClear();
    expect(moves(childOf(await run('v1'), 'P~Kid'), 'Reader')).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    const node = await run('v2');
    expect(moves(childOf(node, 'P~Kid'), 'Reader')).toBe(true);
    expect(warn.mock.calls.flat().join('\n')).toContain('Gated depend on a condition over a value');
  });

  it('counts a moved CIDR for --fail-on=broadening and a moved create-only value as a replacement', async () => {
    const child = write('checks.json', {
      Parameters: { In: { Type: 'String' } },
      Resources: {
        Sg: {
          Type: 'AWS::EC2::SecurityGroup',
          Properties: {
            GroupDescription: 'd',
            SecurityGroupIngress: [
              { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: { Ref: 'In' } },
            ],
          },
        },
        Sub: {
          Type: 'AWS::SNS::Subscription',
          Properties: { Protocol: 'sqs', TopicArn: { Ref: 'In' } },
        },
      },
    } as unknown as CloudFormationTemplate);
    const run = async (upValue: string) =>
      childOf(
        await walk(
          { Resources: { Up: ssm(upValue), Kid: nestedRow('checks.json', { In: val }) } } as never,
          {
            P: stateOf('P', { Up: ssmRecord, Kid: nestedRecord({ In: 'v1' }) }),
            'P~Kid': stateOf('P~Kid', {
              Sg: record('AWS::EC2::SecurityGroup', {
                GroupDescription: 'd',
                SecurityGroupIngress: [
                  { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: 'v1' },
                ],
              }),
              Sub: record('AWS::SNS::Subscription', { Protocol: 'sqs', TopicArn: 'v1' }),
            }),
          },
          { Kid: child }
        ),
        'P~Kid'
      );
    const still = await run('v1');
    expect((await still.securityDiff!()).broadening).toBe(false);
    expect(still.destructiveChanges).toEqual([]);
    const moved = await run('v2');
    expect((await moved.securityDiff!()).broadening).toBe(true);
    expect(moved.destructiveChanges.map((c) => c.logicalId)).toEqual(['Sub']);
  });

  it("shows a reader of a NoEcho custom resource's value, masked, only when the parent updates it", async () => {
    const child = write('noecho.json', paramReaderTemplate);
    const run = (version: string) =>
      walk(
        {
          Resources: {
            Cr: { Type: 'Custom::Thing', Properties: { ServiceToken: 'arn:x', Version: version } },
            Kid: nestedRow('noecho.json', { In: { 'Fn::GetAtt': ['Cr', 'Value'] } }),
          },
        } as never,
        {
          P: stateOf('P', {
            Cr: {
              ...record('Custom::Thing', { ServiceToken: 'arn:x', Version: '1' }, { Value: '***' }),
              noEchoAttributeNames: ['Value'],
            } as unknown as ResourceState,
            Kid: nestedRecord({ In: '***' }),
          }),
          'P~Kid': stateOf('P~Kid', { Reader: record('AWS::SQS::Queue', { QueueName: '***' }) }),
        },
        { Kid: child }
      );
    expect(moves(childOf(await run('1'), 'P~Kid'), 'Reader')).toBe(false);
    const moved = childOf(await run('2'), 'P~Kid').changes.get('Reader')!;
    expect(moved.changeType).toBe('UPDATE');
    expect(moved.propertyChanges![0]).toMatchObject({ oldValue: '***', newValue: { Ref: '***' } });
  });
});
