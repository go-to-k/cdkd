/**
 * go-to-k/cdkd#7409: a credential attribute (an IAM access key's
 * `SecretAccessKey`) masked in its own stack kept its masking only there. When
 * it left through an Output it printed in clear text:
 *
 *  1. CHILD TO PARENT: a nested child's Output built from it is recorded on the
 *     parent's `AWS::CloudFormation::Stack` row as `Outputs.<Key>`, and a
 *     parent consumer of `Fn::GetAtt [Child, Outputs.<Key>]` printed it in the
 *     parent's diff;
 *  2. ACROSS STACKS: a consumer reading a producer's credential through
 *     `Fn::ImportValue` / `Fn::GetStackOutput` printed it in its own diff
 *     (the producer unchanged, so the value comes from the producer's state).
 */

import { describe, expect, it, vi } from 'vite-plus/test';

const debugLines = vi.hoisted(() => [] as string[]);
const warnLines = vi.hoisted(() => [] as string[]);
// Each debug line as printed, through the sink masker `ConsoleLogger` applies.
vi.mock('../../../src/utils/logger.js', async () => {
  const { currentLogLineMasker: sink } = await import('../../../src/utils/log-line-masker.js');
  const fns = {
    setLevel: vi.fn(),
    debug: (...args: unknown[]) => {
      const line = args.map(String).join(' ');
      debugLines.push(sink()?.(line) ?? line);
    },
    info: vi.fn(),
    warn: (...args: unknown[]) => warnLines.push(args.map(String).join(' ')),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));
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

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDiffTree, computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { recordProducerCredentialNeedles } from '../../../src/deployment/intrinsic-resolver/cross-stack/producer-credentials.js';
import { reresolveCrossStackValue } from '../../../src/deployment/intrinsic-resolver/cross-stack.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { printingCorpusOf } from '../../../src/deployment/secret-redaction.js';
import { displaySecretSegmentsOfState } from '../../../src/provisioning/secret-physical-id.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const KEY_SECRET = 'test-only-secret-access-key-value-007409';

function stateWith(
  stackName: string,
  resources: StackState['resources'],
  outputs: Record<string, unknown> = {}
): StackState {
  return { stackName, region: 'us-east-1', resources, outputs, version: 16, lastModified: 0 };
}

/** The stack holding the access key: a nested child, or a cross-stack producer. */
const keyHolder = (stackName: string, outputs: Record<string, unknown>): StackState =>
  stateWith(
    stackName,
    {
      K: {
        physicalId: 'key-id-example-7409',
        resourceType: 'AWS::IAM::AccessKey',
        properties: { UserName: 'demo-u' },
        attributes: { Id: 'key-id-example-7409', SecretAccessKey: KEY_SECRET },
        dependencies: [],
      },
    },
    outputs
  );

const consumerRecord = (value: string, dependencies: string[] = []) => ({
  physicalId: '/demo/7409',
  resourceType: 'AWS::SSM::Parameter',
  properties: { Type: 'String', Value: value },
  attributes: {},
  dependencies,
});

const backendOf = (states: Record<string, StackState>): S3StateBackend =>
  ({
    getState: async (name: string) => (states[name] ? { state: states[name], etag: 'e' } : null),
    listStacks: async () =>
      Object.keys(states).map((stackName) => ({ stackName, region: 'us-east-1' })),
  }) as unknown as S3StateBackend;

const shownRows = (result: { changes: Map<string, { propertyChanges?: unknown }> }): string =>
  JSON.stringify([...result.changes.values()].map((c) => c.propertyChanges ?? []));

const valueRow = (result: Awaited<ReturnType<typeof computeStackDiff>>) =>
  result.changes.get('P')?.propertyChanges?.find((pc) => pc.path === 'Value');

describe("a nested child's Output carrying a credential, in the parent's diff (go-to-k/cdkd#7409)", () => {
  const parentTemplate = {
    Resources: {
      Child: {
        Type: 'AWS::CloudFormation::Stack',
        Properties: { TemplateURL: 'https://example.invalid/child.json' },
      },
      P: {
        Type: 'AWS::SSM::Parameter',
        Properties: {
          Type: 'String',
          Value: { 'Fn::Join': ['', [{ 'Fn::GetAtt': ['Child', 'Outputs.Key'] }, '-x']] },
        },
      },
    },
  } as unknown as CloudFormationTemplate;

  const parentState = (marked: boolean): StackState =>
    stateWith('S', {
      Child: {
        physicalId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/S-Child/1',
        resourceType: 'AWS::CloudFormation::Stack',
        properties: { TemplateURL: 'https://example.invalid/child.json' },
        attributes: { 'Outputs.Key': KEY_SECRET, 'Outputs.Plain': 'plain-output-value' },
        ...(marked && { secretNamedAttributes: ['Outputs.Key'] }),
        dependencies: [],
      },
      P: consumerRecord(KEY_SECRET, ['Child']),
    });

  it.each([
    ['a row recorded with the marker', true],
    ['a row recorded before the marker existed (read-side heal from the child state)', false],
  ])('masks both sides: %s', async (_label, marked) => {
    const states = { S: parentState(marked), 'S~Child': keyHolder('S~Child', { Key: KEY_SECRET }) };
    const backend = backendOf(states);
    const getState = vi.spyOn(backend, 'getState');
    const result = await computeStackDiff(
      states.S,
      parentTemplate,
      'us-east-1',
      'S',
      backend,
      new DiffCalculator()
    );
    const row = valueRow(result);
    // Premise: the consumer's row is rendered.
    expect(row).toBeDefined();
    expect(row?.oldValue).toBe('***');
    expect(row?.newValue).toBe('***-x');
    expect(shownRows(result)).not.toContain(KEY_SECRET);
    // A marked row is judged by its marker: the child's state is read only to heal an unmarked one.
    const childReads = getState.mock.calls.filter(([name]) => name === 'S~Child').length;
    expect(childReads).toBe(marked ? 0 : 1);
  });

  it('control: an ordinary child output stays visible', async () => {
    const parent = parentState(false);
    parent.resources['P'] = consumerRecord('plain-output-value', ['Child']);
    const template = structuredClone(parentTemplate) as unknown as {
      Resources: Record<string, { Properties: Record<string, unknown> }>;
    };
    template.Resources['P']!.Properties['Value'] = {
      'Fn::Join': ['', [{ 'Fn::GetAtt': ['Child', 'Outputs.Plain'] }, '-x']],
    };
    const states = { S: parent, 'S~Child': keyHolder('S~Child', { Key: KEY_SECRET, Plain: 'plain-output-value' }) };
    const result = await computeStackDiff(
      parent,
      template as unknown as CloudFormationTemplate,
      'us-east-1',
      'S',
      backendOf(states),
      new DiffCalculator()
    );
    const row = valueRow(result);
    expect(row?.oldValue).toBe('plain-output-value');
    expect(row?.newValue).toBe('plain-output-value-x');
  });
});

describe("a producer's exported credential, in the consumer's diff (go-to-k/cdkd#7409)", () => {
  const producer = (): StackState => ({
    ...keyHolder('Prod', { KeyOut: KEY_SECRET, ProdKey: KEY_SECRET, Plain: 'plain-export-value', PlainExport: 'plain-export-value' }),
    exportNames: ['ProdKey', 'PlainExport'],
  });

  const consumerTemplate = (read: unknown) =>
    ({
      Resources: {
        P: {
          Type: 'AWS::SSM::Parameter',
          Properties: { Type: 'String', Value: { 'Fn::Join': ['', [read, '-x']] } },
        },
      },
    }) as unknown as CloudFormationTemplate;

  it.each([
    ['Fn::ImportValue', { 'Fn::ImportValue': 'ProdKey' }],
    ['Fn::GetStackOutput', { 'Fn::GetStackOutput': { StackName: 'Prod', OutputName: 'KeyOut' } }],
  ])('masks both sides through %s', async (_label, read) => {
    const states = { Cons: stateWith('Cons', { P: consumerRecord(KEY_SECRET) }), Prod: producer() };
    const result = await computeStackDiff(
      states.Cons,
      consumerTemplate(read),
      'us-east-1',
      'Cons',
      backendOf(states),
      new DiffCalculator()
    );
    const row = valueRow(result);
    // Premise: the consumer's row is rendered, its new side resolved.
    expect(row).toBeDefined();
    expect(row?.oldValue).toBe('***');
    expect(row?.newValue).toBe('***-x');
    expect(shownRows(result)).not.toContain(KEY_SECRET);
  });

  it('control: an ordinary export stays visible', async () => {
    const states = {
      Cons: stateWith('Cons', { P: consumerRecord('plain-export-value') }),
      Prod: producer(),
    };
    const result = await computeStackDiff(
      states.Cons,
      consumerTemplate({ 'Fn::ImportValue': 'PlainExport' }),
      'us-east-1',
      'Cons',
      backendOf(states),
      new DiffCalculator()
    );
    const row = valueRow(result);
    expect(row?.oldValue).toBe('plain-export-value');
    expect(row?.newValue).toBe('plain-export-value-x');
  });
});

describe("a child output passed to a sibling child's parameter (go-to-k/cdkd#7409)", () => {
  it("masks the credential in the receiving child's rows, the row recorded unmarked", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-7409-'));
    try {
      const childBPath = join(dir, 'b.json');
      writeFileSync(
        childBPath,
        JSON.stringify({
          Parameters: { Key: { Type: 'String' } },
          Resources: {
            P: {
              Type: 'AWS::SSM::Parameter',
              Properties: { Type: 'String', Value: { 'Fn::Join': ['', [{ Ref: 'Key' }, '-x']] } },
            },
          },
        })
      );
      const childAPath = join(dir, 'a.json');
      writeFileSync(childAPath, JSON.stringify({ Resources: {}, Outputs: {} }));
      const getAttKey = { 'Fn::GetAtt': ['ChildA', 'Outputs.Key'] };
      const parent = stateWith('S', {
        ChildA: {
          physicalId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/S-ChildA/1',
          resourceType: 'AWS::CloudFormation::Stack',
          properties: {},
          attributes: { 'Outputs.Key': KEY_SECRET },
          dependencies: [],
        },
        ChildB: {
          physicalId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/S-ChildB/1',
          resourceType: 'AWS::CloudFormation::Stack',
          properties: { Parameters: { Key: KEY_SECRET } },
          attributes: {},
          dependencies: ['ChildA'],
        },
      });
      const template = {
        Resources: {
          ChildA: {
            Type: 'AWS::CloudFormation::Stack',
            Metadata: { 'aws:asset:path': 'a.json' },
            Properties: {},
          },
          ChildB: {
            Type: 'AWS::CloudFormation::Stack',
            Metadata: { 'aws:asset:path': 'b.json' },
            Properties: { Parameters: { Key: getAttKey } },
          },
        },
      } as unknown as CloudFormationTemplate;
      const states: Record<string, StackState> = {
        S: parent,
        'S~ChildA': keyHolder('S~ChildA', { Key: KEY_SECRET }),
        'S~ChildB': stateWith('S~ChildB', { P: consumerRecord(KEY_SECRET) }),
      };
      const tree = await buildDiffTree({
        stackName: 'S',
        displayName: 'S',
        region: 'us-east-1',
        template,
        nestedTemplates: { ChildA: childAPath, ChildB: childBPath },
        recursive: true,
        stateBackend: backendOf(states),
        diffCalculator: new DiffCalculator(),
        isNestedChild: false,
      });
      const childB = tree.children.find((c) => c.stackName === 'S~ChildB');
      const row = childB?.changes.get('P')?.propertyChanges?.find((pc) => pc.path === 'Value');
      // Premise: the receiving child's row is rendered.
      expect(row).toBeDefined();
      expect(row?.oldValue).toBe('***');
      expect(row?.newValue).toBe('***-x');
      expect(shownRows(childB!)).not.toContain(KEY_SECRET);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('recordProducerCredentialNeedles (go-to-k/cdkd#7409)', () => {
  const producerState = keyHolder('Prod', {});
  const noFailure = () => {
    throw new Error('the producer read was expected to succeed');
  };

  it('reads nothing on a context without the sink (every deploy path)', async () => {
    const getState = vi.fn(async () => ({ state: producerState, etag: 'e' }));
    await recordProducerCredentialNeedles(
      { stateBackend: { getState } } as never,
      KEY_SECRET,
      { stackName: 'Prod', region: 'us-east-1' },
      noFailure
    );
    expect(getState).not.toHaveBeenCalled();
  });

  it('records a held credential as a log-only needle, reading the producer once', async () => {
    const getState = vi.fn(async () => ({ state: producerState, etag: 'e' }));
    const sink = new Map<string, string>();
    const context = { stateBackend: { getState }, producerCredentialSink: sink } as never;
    for (const value of [`prefix-${KEY_SECRET}`, 'unrelated-value']) {
      await recordProducerCredentialNeedles(context, value, { stackName: 'Prod', region: 'us-east-1' }, noFailure);
    }
    expect(getState).toHaveBeenCalledTimes(1);
    expect([...printingCorpusOf(sink).keys()]).toEqual([KEY_SECRET]);
    // Log-only: nothing the persistence readers walk.
    expect(sink.size).toBe(0);
  });

  it('judges a short credential only as the whole value (the 16-character embedded floor)', async () => {
    const SHORT = 'da2-short7409';
    const state = stateWith('Prod', {
      Key: {
        physicalId: 'not-an-appsync-id',
        resourceType: 'AWS::AppSync::ApiKey',
        properties: {},
        attributes: { ApiKey: SHORT },
        dependencies: [],
      },
    });
    // Premise: the producer's judge names the short key.
    expect(displaySecretSegmentsOfState(state)).toContain(SHORT);
    const record = async (value: string): Promise<string[]> => {
      const sink = new Map<string, string>();
      await recordProducerCredentialNeedles(
        { stateBackend: { getState: async () => ({ state, etag: 'e' }) }, producerCredentialSink: sink } as never,
        value,
        { stackName: 'Prod', region: 'us-east-1' },
        noFailure
      );
      return [...printingCorpusOf(sink).keys()];
    };
    expect(await record(`x-${SHORT}`)).toEqual([]);
    expect(await record(SHORT)).toEqual([SHORT]);
  });

  it('records nothing, and reports the failure, when the producer cannot be read', async () => {
    const sink = new Map<string, string>();
    const getState = vi.fn(async () => {
      throw new Error('AccessDenied');
    });
    const onFailure = vi.fn();
    await recordProducerCredentialNeedles(
      { stateBackend: { getState }, producerCredentialSink: sink } as never,
      KEY_SECRET,
      { stackName: 'Prod', region: 'us-east-1' },
      onFailure
    );
    expect(printingCorpusOf(sink).size).toBe(0);
    expect(onFailure).toHaveBeenCalledTimes(1);
  });
});

describe("the resolver's reads of another stack's credentials (go-to-k/cdkd#7409)", () => {
  const sinkContext = (getState: ReturnType<typeof vi.fn>, extra: Record<string, unknown> = {}) => {
    const sink = new Map<string, string>();
    return {
      sink,
      context: {
        template: { Resources: {} },
        resources: {},
        stateBackend: { getState },
        producerCredentialSink: sink,
        recordedSecretValues: new Map(),
        ...extra,
      },
    };
  };

  it.each([
    ['a same-account producer', false, 1, [KEY_SECRET]],
    ['a read across an ACCOUNT boundary', true, 0, []],
  ])('%s: reads %#', async (_label, crossAccount, reads, needles) => {
    const getState = vi.fn(async () => ({ state: keyHolder('Prod', {}), etag: 'e' }));
    const { sink, context } = sinkContext(getState);
    const out = await reresolveCrossStackValue(
      new IntrinsicFunctionResolver('us-east-1'),
      KEY_SECRET,
      'us-east-1',
      context as never,
      'origin',
      undefined,
      { kind: 'Fn::GetStackOutput', stackName: 'Prod', region: 'us-east-1', outputKey: 'KeyOut', crossAccount }
    );
    expect(out).toBe(KEY_SECRET);
    expect(getState).toHaveBeenCalledTimes(reads);
    expect([...printingCorpusOf(sink).keys()]).toEqual(needles);
  });

  const nestedRow = (secretNamedAttributes?: string[]) => ({
    Child: {
      physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/S/Child',
      resourceType: 'AWS::CloudFormation::Stack',
      properties: {},
      attributes: { 'Outputs.Key': KEY_SECRET, 'Outputs.Plain': 'plain-output-value' },
      ...(secretNamedAttributes !== undefined && { secretNamedAttributes }),
      dependencies: [],
    },
  });

  it.each([
    ['a row an older cdkd wrote (no list)', undefined, 'S', 'Outputs.Key', 1],
    ['a row whose non-empty list lacks the attribute', ['Outputs.Other'], 'S', 'Outputs.Key', 1],
    ['a row a deploy since #7409 judged (empty list)', [], 'S', 'Outputs.Key', 0],
    ['a row naming the attribute', ['Outputs.Key'], 'S', 'Outputs.Key', 0],
    ['a pass naming no stack', undefined, '', 'Outputs.Key', 0],
  ])('heals a nested output read on %s', async (_label, list, stackName, attribute, reads) => {
    debugLines.length = 0;
    const getState = vi.fn(async () => ({ state: keyHolder('S~Child', { Key: KEY_SECRET }), etag: 'e' }));
    const { sink, context } = sinkContext(getState, { resources: nestedRow(list), stackName });
    await new IntrinsicFunctionResolver('us-east-1').resolve(
      { 'Fn::GetAtt': ['Child', attribute] },
      context as never
    );
    expect(getState).toHaveBeenCalledTimes(reads);
    if (reads > 0) {
      expect(getState).toHaveBeenCalledWith('S~Child', 'us-east-1', { readOnly: true });
      expect([...printingCorpusOf(sink).keys()]).toEqual([KEY_SECRET]);
      // The resolver's own line masks it from this sink alone (no secretNameSink).
      const resolvedLines = debugLines.filter((l) => l.includes('Resolved Fn::GetAtt'));
      expect(resolvedLines.length).toBeGreaterThan(0);
      expect(resolvedLines.join('\n')).not.toContain(KEY_SECRET);
    }
  });

  it('warns once, naming the row, when the child cannot be read (an absent child warns nothing)', async () => {
    for (const [failure, warnings] of [
      [new Error('AccessDenied'), 1],
      [null, 0],
    ] as const) {
      warnLines.length = 0;
      const getState = vi.fn(async () => {
        if (failure instanceof Error) throw failure;
        return null;
      });
      const { context } = sinkContext(getState, { resources: nestedRow(), stackName: 'S' });
      const resolver = new IntrinsicFunctionResolver('us-east-1');
      for (let i = 0; i < 2; i++) {
        await resolver.resolve({ 'Fn::GetAtt': ['Child', 'Outputs.Key'] }, context as never);
      }
      const childWarnings = warnLines.filter((l) => l.includes('nested child of'));
      expect(childWarnings).toHaveLength(warnings);
      if (warnings > 0) expect(childWarnings[0]).toContain('Child');
    }
  });
});
