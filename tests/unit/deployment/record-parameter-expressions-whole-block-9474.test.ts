/**
 * The deploy's nested-row recording reads a whole-block `Fn::If` Parameters through its taken
 * branch (go-to-k/cdkd#9474): it marks the parameters a child must mask as the same branch spelled
 * as a plain map does, and records no spelling or expression the plain map does not.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import {
  recordNestedStackParameterExpressions,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import {
  attributionRefusedParameters,
  nestedStackParameterExpressions,
  renderedParameterSpellings,
} from '../../../src/deployment/secret-redaction/nested-stack/parameter-tables.js';

const logSpies = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns = { setLevel: vi.fn(), ...logSpies, child: () => fns };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    ssm: {
      send: vi.fn(async (command: { input?: { Name?: string } }) => {
        if (command.input?.Name === '/app/c') {
          return { Parameter: { Value: 'long-secret-value-9474', Type: 'SecureString' } };
        }
        if (command.input?.Name === '/app/a' || command.input?.Name === '/app/b') {
          return { Parameter: { Value: 'q7', Type: 'SecureString' } };
        }
        const e = new Error('ParameterNotFound');
        e.name = 'ParameterNotFound';
        throw e;
      }),
    },
    secretsManager: { send: vi.fn().mockRejectedValue(new Error('unused')) },
    cloudFormation: { send: () => Promise.reject(new Error('DescribeType unavailable')) },
  }),
}));
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return { ...actual, CloudFormationClient: vi.fn(() => ({ send: () => Promise.reject(new Error('DescribeType unavailable')) })) };
});
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  const { createHmac } = await import('node:crypto');
  class FakeKMSClient {
    async send(command: { input: { Message: Uint8Array } }): Promise<unknown> {
      return {
        KeyId: 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555',
        Mac: new Uint8Array(createHmac('sha256', 'k').update(command.input.Message).digest()),
      };
    }
    destroy(): void {}
  }
  return { ...actual, KMSClient: FakeKMSClient };
});

const { IntrinsicFunctionResolver } = await import(
  '../../../src/deployment/intrinsic-function-resolver.js'
);

const BRANCH = {
  X: { 'Fn::Join': ['', [{ Ref: 'Sep' }, '/', '{{resolve:ssm-secure:/app/a}}']] },
  W: '{{resolve:ssm-secure:/app/b}}',
  B: { 'Fn::Base64': { 'Fn::Join': ['', ['p-', '{{resolve:ssm-secure:/app/a}}']] } },
  L: 'plain-9474',
  C1: { 'Fn::Base64': { 'Fn::Join': ['', ['p-', '{{resolve:ssm-secure:/app/c}}']] } },
  C2: { 'Fn::Join': ['', [{ Ref: 'Sep' }, '/', '{{resolve:ssm-secure:/app/c}}']] },
  C4: { 'Fn::Sub': ['x-${V}-y', { V: '{{resolve:ssm-secure:/app/c}}' }] },
  C5: { 'Fn::Sub': 'z-{{resolve:ssm-secure:/app/c}}-${Sep}' },
  C6: { 'Fn::Join': ['', [{ 'Fn::Select': [0, ['{{resolve:ssm-secure:/app/c}}']] }, '-t']] },
  C3: { 'Fn::Select': [0, { 'Fn::Split': ['-', '{{resolve:ssm-secure:/app/c}}'] }] },
};

async function tables(parameters: unknown, conditions: Record<string, boolean>) {
  const bag: RecordedSecretValues = new Map();
  const source = { TemplateURL: 'https://s3.amazonaws.com/bucket/child.json', Parameters: parameters };
  const context = {
    template: { Parameters: { Sep: { Type: 'String' } }, Resources: {} } as CloudFormationTemplate,
    resources: {},
    parameters: { Sep: 'sep-9474' },
    conditions,
    recordedSecretValues: bag,
  };
  const resolved = await new IntrinsicFunctionResolver('us-east-1').resolve(source, context as never);
  recordNestedStackParameterExpressions(bag, 'AWS::CloudFormation::Stack', resolved, source);
  const entries = (map: unknown) =>
    map instanceof Map ? JSON.stringify([...map].sort(), (_k, v) => (v instanceof Map ? [...v] : v)) : 'none';
  return {
    refused: entries(attributionRefusedParameters.get(bag)),
    expressions: entries(nestedStackParameterExpressions.get(bag)),
    spellings: entries(renderedParameterSpellings.get(bag)),
  };
}

describe('recordNestedStackParameterExpressions over a whole-block Fn::If (#9474)', () => {
  it('marks what the plain map marks, and records nothing it does not', async () => {
    const plain = await tables(structuredClone(BRANCH), {});
    expect(plain.refused).not.toBe('none');
    for (const [verdict, whole] of [
      [true, { 'Fn::If': ['C', structuredClone(BRANCH), { Ref: 'AWS::NoValue' }] }],
      [false, { 'Fn::If': ['C', { L: 'other' }, structuredClone(BRANCH)] }],
      [true, { 'Fn::If': ['C', { 'Fn::If': ['D', { L: 'x' }, structuredClone(BRANCH)] }, { L: 'y' }] }],
    ] as const) {
      const got = await tables(whole, { C: verdict, D: false });
      expect(got.refused).toBe(plain.refused);
      expect(got.expressions).toContain('{{resolve:ssm-secure:/app/b}}');
      for (const key of ['expressions', 'spellings'] as const) {
        const recorded: unknown[] = got[key] === 'none' ? [] : JSON.parse(got[key]);
        const allowed: unknown[] = plain[key] === 'none' ? [] : JSON.parse(plain[key]);
        for (const entry of recorded) expect(allowed).toContainEqual(entry);
      }
    }
  });

  it('marks every name masked when one bag saw the block take both branches', async () => {
    const bag: RecordedSecretValues = new Map();
    const source = {
      TemplateURL: 'https://s3.amazonaws.com/bucket/child.json',
      Parameters: { 'Fn::If': ['C', structuredClone(BRANCH), { L: 'other' }] },
    };
    const contextFor = (verdict: boolean) => ({
      template: { Parameters: { Sep: { Type: 'String' } }, Resources: {} } as CloudFormationTemplate,
      resources: {},
      parameters: { Sep: 'sep-9474' },
      conditions: { C: verdict },
      recordedSecretValues: bag,
    });
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await resolver.resolve(source, contextFor(false) as never);
    const resolved = await resolver.resolve(source, contextFor(true) as never);
    recordNestedStackParameterExpressions(bag, 'AWS::CloudFormation::Stack', resolved, source);
    const marks = attributionRefusedParameters.get(bag);
    for (const name of Object.keys(BRANCH)) expect(marks?.get(name), name).toBe('masked');
  });
});
