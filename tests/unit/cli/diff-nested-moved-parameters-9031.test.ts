/**
 * go-to-k/cdkd#9031 (recurrence of #6796 / #8789): a nested stack reads its
 * parent through `Parameters`, and the diff previewed the child with the
 * parent's RECORDED values, so a change the parent's own plan moves was not
 * shown for the child and both `--fail-on` checks passed.
 *
 * The invariant: a value read by a nested stack is previewed as changing
 * exactly when a reader of the same value in the parent stack is. It is
 * generated over every upstream type and attribute the in-place and sibling
 * tables name, every changed property, an in-place change or a replacement, and
 * the shape of the read, and drives the whole walk (`buildDiffTree`). A value
 * moved by another resource, a condition or another nested stack has its own
 * case below.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const { debug, warn, listStacks } = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
  listStacks: vi.fn(),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug,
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

// The live read behind `Fn::GetAtt` of an instance's public address.
vi.mock('@aws-sdk/client-ec2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ec2')>();
  return {
    ...actual,
    EC2Client: vi.fn(() => ({
      send: async () => ({
        Reservations: [
          { Instances: [{ InstanceId: 'physical-id', PublicIpAddress: 'v1', State: { Name: 'running' } }] },
        ],
      }),
      destroy: vi.fn(),
    })),
  };
});

import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import { buildDiffTree } from '../../../src/cli/commands/diff-recursive.js';
import type { DiffTreeNode } from '../../../src/cli/commands/diff-recursive.js';
import { CrossStackPreview, movedValueReader } from '../../../src/analyzer/cross-stack-preview.js';
import { ChangeAllowance } from '../../../src/analyzer/allow-change.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import {
  IN_PLACE_UPDATE_ATTRS_MOVED_BY,
  IN_PLACE_UPDATE_DERIVED_ATTRS,
  REF_READ,
} from '../../../src/analyzer/diff-calculator/shared.js';
import { SIBLING_MOVED_ATTRS } from '../../../src/analyzer/diff-calculator/sibling-moved-attrs.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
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
    listStacks: async () => {
      listStacks();
      return Object.values(states).map((s) => ({ stackName: s.stackName, region: REGION }));
    },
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
  }, CONTENDED_CASE_TIMEOUT_MS);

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

  /** One nested stack `Kid` fed `parameters`, with the parent's other resources and records. */
  const oneChild = async (
    args: {
    child: unknown;
    parameters: Bag;
    recordedParameters: Bag;
    childRecords: Record<string, ResourceState>;
    parent?: Bag;
    parentRecords?: Record<string, ResourceState>;
    conditions?: Bag;
    },
    preview?: CrossStackPreview
  ): Promise<DiffTreeNode> => {
    const file = write('one.json', args.child as CloudFormationTemplate);
    return walk(
      {
        ...(args.conditions && { Conditions: args.conditions }),
        Resources: { ...args.parent, Kid: nestedRow('one.json', args.parameters) },
      } as never,
      {
        P: stateOf('P', { ...args.parentRecords, Kid: nestedRecord(args.recordedParameters) }),
        'P~Kid': stateOf('P~Kid', args.childRecords),
      },
      { Kid: file },
      preview
    );
  };
  const childReader = async (
    parent: Bag,
    parentRecords: Record<string, ResourceState>,
    value: unknown,
    conditions?: Bag
  ): Promise<boolean> =>
    moves(
      childOf(
        await oneChild({
          child: paramReaderTemplate,
          parameters: { In: value },
          recordedParameters: { In: 'v1' },
          childRecords: { Reader: readerRecord },
          parent,
          parentRecords,
          ...(conditions && { conditions }),
        }),
        'P~Kid'
      ),
      'Reader'
    );

  it('follows an attribute another resource of the parent moves', async () => {
    const instance = { Type: 'AWS::EC2::Instance', Properties: { ImageId: 'ami-1' } };
    const instanceRecord = record('AWS::EC2::Instance', { ImageId: 'ami-1' }, { PublicIp: 'v1' });
    const read = { 'Fn::GetAtt': ['Host', 'PublicIp'] };
    const eip = {
      Type: 'AWS::EC2::EIPAssociation',
      Properties: { InstanceId: { Ref: 'Host' }, AllocationId: 'eipalloc-1' },
    };
    const records = { Host: instanceRecord };
    expect(await childReader({ Host: instance }, records, read)).toBe(false);
    expect(await childReader({ Host: instance, Eip: eip }, records, read)).toBe(true);
  });

  it('follows the name of a record set its provider replaces', async () => {
    const zone = { HostedZoneId: 'Z1', Type: 'A', TTL: '60', ResourceRecords: ['1.1.1.1'] };
    const run = (Name: string) =>
      childReader(
        { Rec: { Type: 'AWS::Route53::RecordSet', Properties: { ...zone, Name } } },
        {
          Rec: {
            ...record('AWS::Route53::RecordSet', { ...zone, Name: 'a.example.com' }),
            physicalId: 'v1',
          },
        },
        { Ref: 'Rec' }
      );
    expect(await run('a.example.com')).toBe(false);
    expect(await run('b.example.com')).toBe(true);
  });

  it('ignores a moved value in the branch the parent does not take', async () => {
    const value = { 'Fn::If': ['Off', val, 'v1'] };
    const conditions = { Off: { 'Fn::Equals': ['a', 'b'] } };
    expect(await childReader({ Up: ssm('v2') }, { Up: ssmRecord }, value, conditions)).toBe(false);
  });

  it('follows a computed attribute name of a changed resource', async () => {
    const value = { 'Fn::GetAtt': ['Up', { Ref: 'AWS::Region' }] };
    const records = { Up: { ...ssmRecord, attributes: { [REGION]: 'v1' } } };
    expect(await childReader({ Up: ssm('v1') }, records, value)).toBe(false);
    expect(await childReader({ Up: ssm('v2') }, records, value)).toBe(true);
  });

  /** Nested A's output `O` feeds nested B, and nothing else moves B. */
  const intoSibling = async (args: {
    output: unknown;
    aParameters?: Bag;
    aRecordedParameters?: Bag;
    aDeclares?: Bag;
    aConditions?: Bag;
    aStored?: unknown;
    parentStored?: unknown;
    aNote?: string;
    preview?: CrossStackPreview;
  }): Promise<boolean> => {
    const stored = args.aStored ?? 'v1';
    const parentStored = args.parentStored ?? stored;
    const a = write('out-a.json', {
      Parameters: args.aDeclares ?? { In: { Type: 'String' } },
      ...(args.aConditions && { Conditions: args.aConditions }),
      Resources: { Note: ssm(args.aNote ?? 'n1') },
      Outputs: { O: { Value: args.output } },
    } as unknown as CloudFormationTemplate);
    const b = write('out-b.json', paramReaderTemplate);
    const row = nestedRow('out-a.json', args.aParameters ?? { In: val });
    const node = await walk(
      {
        Resources: {
          B: nestedRow('out-b.json', { In: { 'Fn::GetAtt': ['A', 'Outputs.O'] } }),
          A: {
            ...row,
            Properties: { ...row.Properties, TemplateURL: 'https://example.com/new.json' },
          },
          Up: ssm('v2'),
        },
      } as never,
      {
        P: stateOf('P', {
          Up: ssmRecord,
          A: nestedRecord(args.aRecordedParameters ?? { In: 'v1' }, { 'Outputs.O': parentStored }),
          B: nestedRecord({ In: parentStored }),
        }),
        'P~A': stateOf(
          'P~A',
          { Note: record('AWS::SSM::Parameter', { Type: 'String', Value: 'n1' }) },
          { O: stored }
        ),
        'P~B': stateOf('P~B', { Reader: record('AWS::SQS::Queue', { QueueName: parentStored }) }),
      },
      { A: a, B: b },
      args.preview
    );
    return moves(childOf(node, 'P~B'), 'Reader');
  };

  it('follows a nested output chosen by a condition over a moved value', async () => {
    const aConditions = { C: { 'Fn::Equals': [{ Ref: 'In' }, 'v1'] } };
    const output = { 'Fn::If': ['C', 'v1', 'other'] };
    expect(await intoSibling({ output, aConditions })).toBe(true);
    expect(await intoSibling({ output, aConditions, aParameters: { In: 'v1' } })).toBe(false);
  });

  it('follows a nested output that imports an export this run cannot preview', async () => {
    const preview = new CrossStackPreview();
    preview.record(REGION, 'Producer', {
      exports: new Map([['x', { kind: 'unknown', producerStack: 'Producer' }]]),
      outputs: new Map(),
    });
    expect(await intoSibling({ output: { 'Fn::ImportValue': 'x' }, preview })).toBe(true);
  });

  // These records hold no `nestedOutputDigests`, so the deploy sends the value again;
  // `nested-output-unchecked-9738` covers the records that do.
  it('follows a masked nested output of an earlier record whatever feeds it', async () => {
    const masked = {
      output: { Ref: 'In' },
      aDeclares: { In: { Type: 'String', NoEcho: true }, Other: { Type: 'String', Default: 'o' } },
      aStored: '***',
    };
    expect(await intoSibling({ ...masked, aParameters: { In: 'v2' } })).toBe(true);
    expect(await intoSibling({ ...masked, aParameters: { In: 'v1' }, aNote: 'n2' })).toBe(true);
    expect(
      await intoSibling({
        ...masked,
        aParameters: { In: 'v1', Other: 'p' },
        aRecordedParameters: { In: 'v1', Other: 'o' },
      })
    ).toBe(true);
  });

  it('follows a masked nested output of an earlier record whatever its text becomes', async () => {
    const aDeclares = {
      In: { Type: 'String', NoEcho: true },
      Other: { Type: 'String', Default: 'o' },
    };
    const same = { aDeclares, aStored: '***', aParameters: { In: 'v1' } };
    expect(await intoSibling({ ...same, output: 'public' })).toBe(true);
    expect(await intoSibling({ ...same, output: 'v1-public' })).toBe(true);
    expect(await intoSibling({ ...same, output: { 'Fn::Base64': { Ref: 'In' } } })).toBe(true);
    expect(await intoSibling({ ...same, output: { Ref: 'In' } })).toBe(true);
    const other = {
      ...same,
      aConditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
      aParameters: { In: 'v1', Other: 'p' },
      aRecordedParameters: { In: 'v1', Other: 'o' },
    };
    const either = (a: string, b: string) => ({ 'Fn::If': ['Yes', { Ref: a }, { Ref: b }] });
    expect(await intoSibling({ ...other, output: either('In', 'Other') })).toBe(true);
  });

  it('follows a masked nested output whose condition or masked input changes', async () => {
    const aDeclares = {
      In: { Type: 'String' },
      Sec: { Type: 'String', NoEcho: true },
      Other: { Type: 'String', Default: 'o' },
    };
    expect(
      await intoSibling({
        output: { 'Fn::If': ['C', { Ref: 'Sec' }, 'x'] },
        aDeclares,
        aConditions: { C: { 'Fn::Equals': [{ Ref: 'In' }, 'v2'] } },
        aStored: '***',
        aParameters: { In: 'v2', Sec: 's' },
        aRecordedParameters: { In: 'v1', Sec: 's' },
      })
    ).toBe(true);
    expect(
      await intoSibling({
        output: { Ref: 'In' },
        aDeclares: { ...aDeclares, In: { Type: 'String', NoEcho: true } },
        aStored: '***',
        aParameters: { In: '***', Other: 'p' },
        aRecordedParameters: { In: '***', Other: 'o' },
      })
    ).toBe(true);
    expect(
      await intoSibling({ output: 'v1', aParameters: { In: 'v1' }, parentStored: '***' })
    ).toBe(false);
  });

  it('prunes an Fn::If only on a condition the deploy cannot change', () => {
    const template = { Resources: { New: ssm('n') } } as unknown as CloudFormationTemplate;
    const change = { logicalId: 'New', changeType: 'CREATE', resourceType: 'AWS::SSM::Parameter' };
    const reads = (settledConditions: Record<string, boolean>): boolean =>
      movedValueReader({
        changes: new Map([['New', change as ResourceChange]]),
        template,
        conditions: { C: true },
        settledConditions,
      })({ 'Fn::If': ['C', 'x', { Ref: 'New' }] });
    expect(reads({})).toBe(true);
    expect(reads({ C: true })).toBe(false);
  });

  it('keeps no placeholder text for an Fn::Sub over a value only the deploy knows', async () => {
    const preview = new CrossStackPreview();
    preview.record(REGION, 'Prod', {
      exports: new Map([['x', { kind: 'unknown', producerStack: 'Prod' }]]),
      outputs: new Map([['O', { kind: 'unknown', producerStack: 'Prod' }]]),
    });
    for (const inner of [
      { 'Fn::ImportValue': 'x' },
      { 'Fn::GetStackOutput': { StackName: 'Prod', OutputName: 'O' } },
      { 'Fn::If': ['C', 'a', 'b'] },
    ]) {
      const value = { 'Fn::Sub': ['${X}-q', { X: inner }] };
      const node = await oneChild(
        {
          child: {
            Parameters: { In: { Type: 'String' } },
            Conditions: { C: { 'Fn::Equals': [{ Ref: 'In' }, 'v1'] } },
            Resources: { Reader: reader(value) },
          },
          parameters: { In: val },
          recordedParameters: { In: 'v1' },
          childRecords: { Reader: record('AWS::SQS::Queue', { QueueName: 'a-q' }) },
          parent: { Up: ssm('v2') },
          parentRecords: { Up: ssmRecord },
        },
        preview
      );
      const change = childOf(node, 'P~Kid').changes.get('Reader')!;
      expect(change.propertyChanges![0]!.newValue).toEqual(value);
    }
  });

  it("follows a nested output a killed deploy left ahead of the parent's record", async () => {
    const args = { output: 'fixed2', aStored: 'fixed2', aParameters: { In: 'v1' } };
    expect(await intoSibling({ ...args, parentStored: 'fixed' })).toBe(true);
    expect(await intoSibling(args)).toBe(false);
  });

  describe('--fail-on=broadening over a value only the deploy decides', () => {
    const OPEN = { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: '0.0.0.0/0' };
    const NARROW = { ...OPEN, CidrIp: '10.0.0.0/8' };
    const none = { Ref: 'AWS::NoValue' };
    const statement = (Resource: string) => ({ Effect: 'Allow', Action: 's3:*', Resource });
    const document = (Statement: unknown) => ({ Version: '2012-10-17', Statement });
    const either = (a: unknown, b: unknown) => ({ 'Fn::If': ['C', a, b] });
    const sg = (rules: unknown) => ({
      Type: 'AWS::EC2::SecurityGroup',
      Properties: { GroupDescription: 'd', SecurityGroupIngress: rules },
    });
    const managed = (Statement: unknown) => ({
      Type: 'AWS::IAM::ManagedPolicy',
      Properties: { PolicyDocument: document(Statement) },
    });
    const SHAPES: Record<string, [unknown, { Type: string; Properties: Bag }]> = {
      'one rule of a list': [sg([NARROW, either(none, OPEN)]), sg([NARROW])],
      'the whole rule list': [sg(either([NARROW], [OPEN])), sg([NARROW])],
      'one CIDR': [sg([{ ...OPEN, CidrIp: either('10.0.0.0/8', '0.0.0.0/0') }]), sg([NARROW])],
      'one statement': [
        managed([statement('a'), either(none, statement('*'))]),
        managed([statement('a')]),
      ],
      'the statement list': [
        managed(either([statement('a')], [statement('*')])),
        managed([statement('a')]),
      ],
      'the CIDR through Fn::Sub, Fn::Split and Fn::Select': [
        sg([
          {
            ...OPEN,
            CidrIp: {
              'Fn::Select': [0, { 'Fn::Split': ['v1', { 'Fn::Sub': '10.0.0.0/8${In}' }] }],
            },
          },
        ]),
        sg([NARROW]),
      ],
    };
    const targetNode = async (desired: unknown, recorded: { Type: string; Properties: Bag }, up: string) =>
      childOf(
        await oneChild({
          child: {
            Parameters: { In: { Type: 'String' } },
            Conditions: { C: { 'Fn::Equals': [{ Ref: 'In' }, 'v1'] } },
            Resources: { Target: desired },
          },
          parameters: { In: val },
          recordedParameters: { In: 'v1' },
          childRecords: { Target: record(recorded.Type, recorded.Properties) },
          parent: { Up: ssm(up) },
          parentRecords: { Up: ssmRecord },
        }),
        'P~Kid'
      );

    it('counts a grant through a Fn::Sub variable named like a description', async () => {
      for (const name of ['Tags', 'Description']) {
        const Resource = { 'Fn::Sub': [`x/\${${name}}`, { [name]: either('a', '*') }] };
        const desired = managed([{ ...statement('x/a'), Resource }]);
        const node = await targetNode(desired, managed([statement('x/a')]), 'v2');
        expect((await node.securityDiff!()).broadening).toBe(true);
      }
    });

    it('does not count a description only the deploy decides', async () => {
      const Description = either('a', 'b');
      const ingress = (extra: Bag) => ({
        Type: 'AWS::EC2::SecurityGroupIngress',
        Properties: { GroupId: 'sg-1', ...NARROW, ...extra },
      });
      for (const [desired, recorded] of [
        [ingress({ Description }), ingress({ Description: 'a' })],
        [sg([{ ...NARROW, Description }]), sg([{ ...NARROW, Description: 'a' }])],
      ] as const) {
        const node = await targetNode(desired, recorded, 'v2');
        expect(moves(node, 'Target')).toBe(true);
        expect((await node.securityDiff!()).broadening).toBe(false);
      }
    });

    it('lists an undecided rule --allow-change lets through', async () => {
      const node = await targetNode(sg([NARROW, either(none, OPEN)]), sg([NARROW]), 'v2');
      const allowance = new ChangeAllowance(['AWS::EC2::SecurityGroup#SecurityGroupIngress']);
      expect((await node.securityDiff!(allowance)).broadening).toBe(false);
      expect((await node.securityDiff!()).rendered).toContain(
        "depend on a condition the parent stack's deploy decides"
      );
      expect((await node.checkChanges!(allowance, 'broadening')).allowed).toMatchObject([
        { logicalId: 'Target', property: 'SecurityGroupIngress' },
      ]);
    });

    for (const [name, [desired, recorded]] of Object.entries(SHAPES)) {
      it(`counts ${name}, and only when the value moves`, async () => {
        const run = async (up: string) =>
          (await (await targetNode(desired, recorded, up)).securityDiff!()).broadening;
        expect(await run('v2')).toBe(true);
        expect(await run('v1')).toBe(false);
      });
    }
  });

  it('warns about a gated output, and not on a first deploy', async () => {
    const child = write('gated.json', {
      Parameters: { In: { Type: 'String' } },
      Conditions: { C: { 'Fn::Equals': [{ Ref: 'In' }, 'v1'] } },
      Resources: { Note: ssm('n1') },
      Outputs: { GatedOut: { Condition: 'C', Value: 'x' } },
    } as unknown as CloudFormationTemplate);
    const template = {
      Resources: { Up: ssm('v2'), Kid: nestedRow('gated.json', { In: val }) },
    } as never;
    const states = {
      P: stateOf('P', { Up: ssmRecord, Kid: nestedRecord({ In: 'v1' }) }),
      'P~Kid': stateOf('P~Kid', {
        Note: record('AWS::SSM::Parameter', { Type: 'String', Value: 'n1' }),
      }),
    };
    warn.mockClear();
    await walk(template, states, { Kid: child });
    expect(warn.mock.calls.flat().join('\n')).toContain('GatedOut depend on a condition');
    warn.mockClear();
    await walk(template, {}, { Kid: child });
    expect(warn.mock.calls.flat().join('\n')).not.toContain('depend on a condition');
  });

  describe('a credential beside a moved value', () => {
    const SECRET = 'q7Zk2mVx9Lw4-Tn8Rb3Yc6Hd1';
    const b64 = (text: string) => Buffer.from(text).toString('base64');
    const joined = { 'Fn::Join': ['', [{ Ref: 'Q' }, '|', { Ref: 'P' }]] };
    const NEW = { Ref: 'New' };
    const SHAPES: Record<string, [unknown, string]> = {
      'Base64 of a Join': [{ 'Fn::Base64': joined }, b64(`v1|${SECRET}`)],
      'Base64 of a Join whose text is edited too': [
        { 'Fn::Base64': { 'Fn::Join': ['', [{ Ref: 'Q' }, '|t2|', { Ref: 'P' }]] } },
        b64(`v1|t1|${SECRET}`),
      ],
      'Base64 of a Sub whose text is edited too': [
        { 'Fn::Base64': { 'Fn::Sub': ['${Q}|t2|${X}', { X: { Ref: 'P' } }] } },
        b64(`v1|t1|${SECRET}`),
      ],
      'Base64 of an If whose text is edited too': [
        {
          'Fn::Base64': { 'Fn::If': ['C', { 'Fn::Join': ['', ['t2', { Ref: 'P' }]] }, 'n'] },
        },
        b64(`t1${SECRET}`),
      ],
      "Base64 of the nested stack's own credential, edited too": [
        {
          'Fn::Base64': {
            'Fn::Sub': '${Q}|t2|${Own.ClientSecret}',
          },
        },
        b64(`v1|t1|${SECRET}x`),
      ],
      'Base64 whose text no longer holds the credential': [
        { 'Fn::Base64': { 'Fn::Join': ['', [{ Ref: 'Q' }, '|t2']] } },
        b64(`v1|t1|${SECRET}`),
      ],
      'double Base64 of a value that fails beside it': [
        {
          'Fn::Base64': {
            'Fn::Base64': {
              'Fn::Join': [
                '',
                ['t2', { 'Fn::Select': [9, { 'Fn::Split': [',', 'a,b'] }] }, { Ref: 'P' }],
              ],
            },
          },
        },
        b64(b64(`t1${SECRET}`)),
      ],
      'double Base64 inside one Fn::Sub': [
        {
          'Fn::Sub': [
            '${AWS::Region}${Id}${Token}',
            { Id: NEW, Token: { 'Fn::Base64': { 'Fn::Base64': { Ref: 'P' } } } },
          ],
        },
        b64(b64(SECRET)),
      ],
      'Base64 beside a resource being created': [
        { 'Fn::Base64': { 'Fn::Join': ['', [NEW, 't2', { Ref: 'P' }]] } },
        b64(`t1${SECRET}`),
      ],
      'Base64 of a Sub': [{ 'Fn::Base64': { 'Fn::Sub': '${Q}|${P}' } }, b64(`v1|${SECRET}`)],
      'Base64 of an If': [{ 'Fn::Base64': { 'Fn::If': ['C', { Ref: 'P' }, 'n'] } }, b64(SECRET)],
      'a Join': [joined, `v1|${SECRET}`],
      'a piece of a Split': [
        {
          'Fn::If': ['C', { 'Fn::Select': [0, { 'Fn::Split': ['-', { Ref: 'P' }] }] }, 'n'],
        },
        SECRET.split('-')[0]!,
      ],
    };
    const client = (attributes: Bag) =>
      record('AWS::Cognito::UserPoolClient', { UserPoolId: 'u' }, attributes);

    for (const [name, [value, recorded]] of Object.entries(SHAPES)) {
      it(`keeps ${name} masked on the recorded side`, async () => {
        const policy = (prefix: unknown) => ({
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Action: 's3:ListBucket',
              Resource: '*',
              Condition: { StringEquals: { 's3:prefix': prefix } },
            },
          ],
        });
        const rolePolicy = (prefix: unknown) => ({
          AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] },
          Policies: [{ PolicyName: 'p', PolicyDocument: policy(prefix) }],
        });
        debug.mockClear();
        const node = await oneChild({
          child: {
            Parameters: { P: { Type: 'String' }, Q: { Type: 'String' } },
            Conditions: { C: { 'Fn::Equals': [{ Ref: 'Q' }, 'v1'] } },
            Resources: {
              Host: { Type: 'AWS::EC2::Instance', Properties: { ImageId: 'ami-1', UserData: value } },
              Own: { Type: 'AWS::Cognito::UserPoolClient', Properties: { UserPoolId: 'u' } },
              New: ssm('n'),
              Launch: {
                Type: 'AWS::AutoScaling::LaunchConfiguration',
                Properties: { ImageId: 'ami-1', InstanceType: 't3.micro', UserData: value },
              },
              Grant: { Type: 'AWS::IAM::Role', Properties: rolePolicy(value) },
            },
          },
          parameters: { P: { 'Fn::GetAtt': ['Client', 'ClientSecret'] }, Q: val },
          recordedParameters: { P: SECRET, Q: 'v1' },
          childRecords: {
            Host: record('AWS::EC2::Instance', { ImageId: 'ami-1', UserData: recorded }),
            Own: client({ ClientSecret: `${SECRET}x` }),
            Launch: record('AWS::AutoScaling::LaunchConfiguration', {
              ImageId: 'ami-1',
              InstanceType: 't3.micro',
              UserData: recorded,
            }),
            Grant: record('AWS::IAM::Role', rolePolicy(recorded)),
          },
          parent: {
            Up: ssm('v2'),
            Client: { Type: 'AWS::Cognito::UserPoolClient', Properties: { UserPoolId: 'u' } },
          },
          parentRecords: { Up: ssmRecord, Client: client({ ClientSecret: SECRET }) },
        });
        const change = childOf(node, 'P~Kid').changes.get('Host')!;
        expect(change.changeType).toBe('UPDATE');
        const { rendered } = await childOf(node, 'P~Kid').securityDiff!();
        const logged = debug.mock.calls
          .flat()
          .filter((line) => String(line).includes('requires replacement (from'))
          .join('\n');
        expect(rendered).toContain('s3:ListBucket');
        expect(logged).toContain('requires replacement (from');
        for (const shown of [JSON.stringify(change.propertyChanges), rendered, logged]) {
          expect(
            shown.split('\n').filter((l) => [SECRET, b64(SECRET), recorded].some((x) => l.includes(x)))
          ).toEqual([]);
        }
      });
    }

    it('keeps a passed value masked when the parent cannot resolve it', async () => {
      const preview = new CrossStackPreview();
      preview.record(REGION, 'Prod', {
        exports: new Map([['x', { kind: 'unknown', producerStack: 'Prod' }]]),
        outputs: new Map(),
      });
      const imported = { 'Fn::ImportValue': 'x' };
      const beside = {
        'Fn::Join': ['', [{ Ref: 'New' }, { 'Fn::GetAtt': ['Client', 'ClientSecret'] }]],
      };
      for (const passed of [imported, beside]) {
        const piece = `${SECRET.slice(0, 6)}/${SECRET.slice(6)}`;
        const node = await walk(
          {
            Resources: {
              Client: {
                Type: 'AWS::Cognito::UserPoolClient',
                Properties: { UserPoolId: 'u' },
              },
              New: ssm('n'),
              Kid: nestedRow('passed.json', { Imp: passed }),
            },
          } as never,
          {
            Prod: {
              ...stateOf('Prod', { Client: client({ ClientSecret: SECRET }) }, { O: SECRET, x: SECRET }),
              exportNames: ['x'],
            } as StackState,
            P: stateOf('P', {
              Client: client({ ClientSecret: SECRET }),
              Kid: nestedRecord({ Imp: '***' }),
            }),
            'P~Kid': stateOf('P~Kid', {
              Host: record('AWS::EC2::Instance', { ImageId: 'ami-1', UserData: piece }),
            }),
          },
          {
            Kid: write('passed.json', {
              Parameters: { Imp: { Type: 'String' } },
              Resources: {
                Host: {
                  Type: 'AWS::EC2::Instance',
                  Properties: { ImageId: 'ami-1', UserData: { 'Fn::Sub': 't2${Imp}' } },
                },
              },
            } as unknown as CloudFormationTemplate),
          },
          preview
        );
        const change = childOf(node, 'P~Kid').changes.get('Host')!;
        expect(change.changeType).toBe('UPDATE');
        expect(change.propertyChanges![0]!.oldValue).toBe('***');
      }
    });

    it('reads and withholds nothing for the branch a settled condition skips', async () => {
      const preview = new CrossStackPreview();
      listStacks.mockClear();
      const run = async (unused: unknown) => {
        const node = await oneChild(
          {
            child: {
              Parameters: { Q: { Type: 'String' } },
              Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
              Resources: {
                Reader: reader({ 'Fn::If': ['Yes', { Ref: 'Q' }, unused] }),
                Own: { Type: 'AWS::Cognito::UserPoolClient', Properties: { UserPoolId: 'u' } },
              },
            },
            parameters: { Q: val },
            recordedParameters: { Q: 'v1' },
            childRecords: {
              Reader: record('AWS::SQS::Queue', { QueueName: 'v1' }),
              Own: client({ ClientSecret: SECRET }),
            },
            parent: { Up: ssm('v2') },
            parentRecords: { Up: ssmRecord },
          },
          preview
        );
        return childOf(node, 'P~Kid').changes.get('Reader')!.propertyChanges![0]!.oldValue;
      };
      expect(await run({ 'Fn::GetAtt': ['Own', 'ClientSecret'] })).toBe('v1');
      expect(await run({ 'Fn::ImportValue': 'unused' })).toBe('v1');
      expect(listStacks).not.toHaveBeenCalled();
    });

    it('reads the producer once however many values import from it', async () => {
      const preview = new CrossStackPreview();
      preview.record(REGION, 'Prod', {
        exports: new Map([['x', { kind: 'unknown', producerStack: 'Prod' }]]),
        outputs: new Map(),
      });
      const ids = Array.from({ length: 12 }, (_, i) => `R${i}`);
      listStacks.mockClear();
      const node = await walk(
        { Resources: Object.fromEntries(ids.map((id) => [id, reader({ 'Fn::ImportValue': 'x' })])) } as never,
        { P: stateOf('P', Object.fromEntries(ids.map((id) => [id, readerRecord]))) },
        {},
        preview
      );
      expect(ids.every((id) => moves(node, id))).toBe(true);
      expect(listStacks.mock.calls.length).toBeLessThanOrEqual(1);
    });

    it('keeps the Base64 of a passed credential masked when only the text beside it changes', async () => {
      const node = await oneChild({
        child: {
          Parameters: { P: { Type: 'String' } },
          Resources: {
            Host: {
              Type: 'AWS::EC2::Instance',
              Properties: {
                ImageId: 'ami-1',
                UserData: { 'Fn::Base64': { 'Fn::Join': ['', ['new', { Ref: 'P' }]] } },
              },
            },
          },
        },
        parameters: { P: { 'Fn::GetAtt': ['Client', 'ClientSecret'] } },
        recordedParameters: { P: SECRET },
        childRecords: {
          Host: record('AWS::EC2::Instance', { ImageId: 'ami-1', UserData: b64('old') }),
        },
        parent: {
          Client: { Type: 'AWS::Cognito::UserPoolClient', Properties: { UserPoolId: 'u' } },
        },
        parentRecords: { Client: client({ ClientSecret: SECRET }) },
      });
      const change = childOf(node, 'P~Kid').changes.get('Host')!;
      expect(change.changeType).toBe('UPDATE');
      expect(JSON.stringify(change.propertyChanges).includes(b64(SECRET))).toBe(false);
    });

    for (const [name, value, recorded] of [
      ['Base64', { 'Fn::Base64': { 'Fn::ImportValue': 'x' } }, b64(SECRET)],
      [
        'Base64, with its text edited too,',
        { 'Fn::Base64': { 'Fn::Join': ['', ['t2', { 'Fn::ImportValue': 'x' }]] } },
        b64(`t1${SECRET}`),
      ],
      ['a Join', { 'Fn::Join': ['', ['p|', { 'Fn::ImportValue': 'x' }]] }, `p|${SECRET}`],
      ['the value itself', { 'Fn::ImportValue': 'x' }, SECRET],
      ['a stack output', { 'Fn::GetStackOutput': { StackName: 'Prod', OutputName: 'O' } }, SECRET],
      [
        'Base64 of a stack output, with its text edited too,',
        {
          'Fn::Base64': {
            'Fn::Join': ['', ['t2', { 'Fn::GetStackOutput': { StackName: 'Prod', OutputName: 'O' } }]],
          },
        },
        b64(`t1${SECRET}`),
      ],
    ] as const) {
      it(`keeps ${name} of an export another stack moves masked`, async () => {
        const preview = new CrossStackPreview();
        preview.record(REGION, 'Prod', {
          exports: new Map([['x', { kind: 'unknown', producerStack: 'Prod' }]]),
          outputs: new Map([['O', { kind: 'unknown', producerStack: 'Prod' }]]),
        });
        const producer = {
          ...stateOf('Prod', { Client: client({ ClientSecret: SECRET }) }, { O: SECRET, x: SECRET }),
          exportNames: ['x'],
        } as StackState;
        const node = await walk(
          {
            Resources: {
              Host: { Type: 'AWS::EC2::Instance', Properties: { ImageId: 'ami-1', UserData: value } },
            },
          } as never,
          {
            Prod: producer,
            P: stateOf('P', {
              Host: record('AWS::EC2::Instance', { ImageId: 'ami-1', UserData: recorded }),
            }),
          },
          {},
          preview
        );
        const shown = JSON.stringify(node.changes.get('Host')!.propertyChanges);
        expect(node.changes.get('Host')!.changeType).toBe('UPDATE');
        expect([SECRET, b64(SECRET), recorded].filter((text) => shown.includes(text))).toEqual([]);
      });
    }
  });
});
