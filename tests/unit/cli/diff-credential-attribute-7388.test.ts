/**
 * go-to-k/cdkd#7388: `cdkd diff` printed a credential attribute (an IAM access
 * key's `SecretAccessKey`, a custom resource's `ClientSecret`) in clear text
 * when a property reads it through `Fn::GetAtt`: the old side from the
 * consumer's recorded properties, the new side by resolving against the
 * producer's recorded attributes. Both sides print masked, the change is still
 * reported, and the nested walk inherits the needle.
 */

import { describe, expect, it, vi } from 'vite-plus/test';

const debugLines = vi.hoisted(() => [] as string[]);
// Each line through the sink masker `ConsoleLogger` applies, as printed.
vi.mock('../../../src/utils/logger.js', async () => {
  const { currentLogLineMasker: sink } = await import('../../../src/utils/log-line-masker.js');
  const fns = {
    setLevel: vi.fn(),
    debug: (...args: unknown[]) => {
      const line = args.map(String).join(' ');
      debugLines.push(sink()?.(line) ?? line);
    },
    info: vi.fn(),
    warn: vi.fn(),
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
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { printingCorpusOf } from '../../../src/deployment/secret-redaction.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const KEY_SECRET = 'test-only-secret-access-key-value-000001';
const CLIENT_SECRET = 'q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6j7k8l9z0x1c2v3b4n5m6';

function stateWith(resources: StackState['resources']): StackState {
  return { stackName: 'S', region: 'us-east-1', resources, outputs: {}, version: 16, lastModified: 0 };
}

const accessKeyState = (secretString: string): StackState =>
  stateWith({
    U: {
      physicalId: 'demo-u',
      resourceType: 'AWS::IAM::User',
      properties: { UserName: 'demo-u' },
      attributes: { Arn: 'arn:aws:iam::123456789012:user/demo-u' },
      dependencies: [],
    },
    K: {
      physicalId: 'key-id-example-0001',
      resourceType: 'AWS::IAM::AccessKey',
      properties: { UserName: 'demo-u', Serial: 1 },
      attributes: { Id: 'key-id-example-0001', SecretAccessKey: KEY_SECRET },
      dependencies: ['U'],
    },
    S: {
      physicalId: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:s-AbCdEf',
      resourceType: 'AWS::SecretsManager::Secret',
      properties: { SecretString: secretString },
      attributes: {},
      dependencies: ['K'],
    },
  });

const accessKeyTemplate = (serial: number, secretString: unknown): CloudFormationTemplate =>
  ({
    Resources: {
      U: { Type: 'AWS::IAM::User', Properties: { UserName: 'demo-u' } },
      K: {
        Type: 'AWS::IAM::AccessKey',
        Properties: { UserName: { Ref: 'U' }, Serial: serial },
      },
      S: { Type: 'AWS::SecretsManager::Secret', Properties: { SecretString: secretString } },
    },
  }) as unknown as CloudFormationTemplate;

const backend = { getState: async () => null } as unknown as S3StateBackend;
const GETATT_KEY = { 'Fn::GetAtt': ['K', 'SecretAccessKey'] };

// What the text rows and `--json` print: the property changes (currentProperties never prints).
const shownRows = (result: { changes: Map<string, { propertyChanges?: unknown }> }): string =>
  JSON.stringify([...result.changes.values()].map((c) => c.propertyChanges ?? []));

async function diff(state: StackState, template: CloudFormationTemplate) {
  return computeStackDiff(state, template, 'us-east-1', 'S', backend, new DiffCalculator());
}

describe('cdkd diff masks a credential attribute read through Fn::GetAtt (go-to-k/cdkd#7388)', () => {
  it('masks the old side when the access key is rotated (replacement)', async () => {
    const result = await diff(accessKeyState(KEY_SECRET), accessKeyTemplate(2, GETATT_KEY));
    const secret = result.changes.get('S');
    expect(secret?.changeType).toBe('UPDATE');
    const row = secret?.propertyChanges?.find((pc) => pc.path === 'SecretString');
    expect(row?.oldValue).toBe('***');
    expect(shownRows(result)).not.toContain(KEY_SECRET);
  });

  it('masks both sides when the consumer changes and the key does not (new side resolved)', async () => {
    const result = await diff(
      accessKeyState(KEY_SECRET),
      accessKeyTemplate(1, { 'Fn::Join': ['', [GETATT_KEY, '-x']] })
    );
    const row = result.changes.get('S')?.propertyChanges?.find((pc) => pc.path === 'SecretString');
    expect(row).toBeDefined();
    expect(row?.oldValue).toBe('***');
    expect(row?.newValue).toBe('***-x');
    expect(shownRows(result)).not.toContain(KEY_SECRET);
  });

  it('hands the needle to a nested child through derivedNames', async () => {
    const result = await diff(accessKeyState(KEY_SECRET), accessKeyTemplate(2, GETATT_KEY));
    expect(printingCorpusOf(result.derivedNames).has(KEY_SECRET)).toBe(true);
  });

  it('masks a custom resource Data attribute named like a credential', async () => {
    const state = stateWith({
      D: {
        physicalId: 'describe-client',
        resourceType: 'Custom::DescribeCognitoUserPoolClient',
        properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:p' },
        attributes: { 'UserPoolClient.ClientSecret': CLIENT_SECRET, 'UserPoolClient.ClientId': 'cid' },
        dependencies: [],
      },
      S: {
        physicalId: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:c-AbCdEf',
        resourceType: 'AWS::SecretsManager::Secret',
        properties: { SecretString: CLIENT_SECRET },
        attributes: {},
        dependencies: ['D'],
      },
    });
    const template = {
      Resources: {
        D: {
          Type: 'Custom::DescribeCognitoUserPoolClient',
          Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:p' },
        },
        S: {
          Type: 'AWS::SecretsManager::Secret',
          Properties: {
            SecretString: {
              'Fn::Join': ['', [{ 'Fn::GetAtt': ['D', 'UserPoolClient.ClientSecret'] }, '-x']],
            },
          },
        },
      },
    } as unknown as CloudFormationTemplate;
    const result = await diff(state, template);
    const row = result.changes.get('S')?.propertyChanges?.find((pc) => pc.path === 'SecretString');
    expect(row?.oldValue).toBe('***');
    expect(row?.newValue).toBe('***-x');
    expect(shownRows(result)).not.toContain(CLIENT_SECRET);
  });

  it("masks the credential in a live nested child's rows, passed down as a parameter", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-7388-'));
    try {
      const childPath = join(dir, 'child.json');
      writeFileSync(
        childPath,
        JSON.stringify({
          Parameters: { Key: { Type: 'String' } },
          Resources: {
            S: {
              Type: 'AWS::SecretsManager::Secret',
              Properties: { SecretString: { 'Fn::Join': ['', [{ Ref: 'Key' }, '-x']] } },
            },
          },
        })
      );
      const parent = accessKeyState(KEY_SECRET);
      parent.resources['Child'] = {
        physicalId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/S-Child/1',
        resourceType: 'AWS::CloudFormation::Stack',
        properties: { Parameters: { Key: KEY_SECRET } },
        attributes: {},
        dependencies: ['K'],
      };
      const tpl = accessKeyTemplate(1, GETATT_KEY) as unknown as {
        Resources: Record<string, unknown>;
      };
      tpl.Resources['Child'] = {
        Type: 'AWS::CloudFormation::Stack',
        Metadata: { 'aws:asset:path': 'child.json' },
        Properties: { Parameters: { Key: GETATT_KEY } },
      };
      const child: StackState = stateWith({
        S: {
          physicalId: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:child-AbC',
          resourceType: 'AWS::SecretsManager::Secret',
          properties: { SecretString: KEY_SECRET },
          attributes: {},
          dependencies: [],
        },
      });
      const states: Record<string, StackState> = { S: parent, 'S~Child': child };
      const tree = await buildDiffTree({
        stackName: 'S',
        displayName: 'S',
        region: 'us-east-1',
        template: tpl as unknown as CloudFormationTemplate,
        nestedTemplates: { Child: childPath },
        recursive: true,
        stateBackend: {
          getState: async (name: string) => (states[name] ? { state: states[name], etag: 'e' } : null),
        } as unknown as S3StateBackend,
        diffCalculator: new DiffCalculator(),
        isNestedChild: false,
      });
      const childNode = tree.children.find((c) => c.stackName === 'S~Child');
      const row = childNode?.changes.get('S')?.propertyChanges?.find((pc) => pc.path === 'SecretString');
      // Premise: the child's row is rendered.
      expect(row).toBeDefined();
      expect(row?.oldValue).toBe('***');
      expect(row?.newValue).toBe('***-x');
      expect(shownRows(childNode!)).not.toContain(KEY_SECRET);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('masks the --verbose resolver lines and an Fn::Base64 encoding of the credential', async () => {
    const encoded = Buffer.from(KEY_SECRET).toString('base64');
    debugLines.length = 0;
    const result = await diff(
      accessKeyState(encoded),
      accessKeyTemplate(1, {
        'Fn::Base64': { 'Fn::Join': ['', ['aws_secret_access_key=', GETATT_KEY]] },
      })
    );
    const row = result.changes.get('S')?.propertyChanges?.find((pc) => pc.path === 'SecretString');
    // Premise: the row is rendered (the recorded encoding differs from the new one).
    expect(row).toBeDefined();
    expect(shownRows(result)).not.toContain(KEY_SECRET);
    expect(shownRows(result)).not.toContain(
      Buffer.from(`aws_secret_access_key=${KEY_SECRET}`).toString('base64')
    );
    const joinLines = debugLines.filter((l) => l.includes('Fn::Join'));
    // Premise: the resolver logged the join over the credential.
    expect(joinLines.length).toBeGreaterThan(0);
    expect(debugLines.join('\n')).not.toContain(KEY_SECRET);
  });

  it('leaves a non-credential attribute value visible', async () => {
    const state = accessKeyState('plain-value-not-a-secret');
    const result = await diff(state, accessKeyTemplate(1, 'plain-value-changed'));
    const row = result.changes.get('S')?.propertyChanges?.find((pc) => pc.path === 'SecretString');
    expect(row?.oldValue).toBe('plain-value-not-a-secret');
    expect(row?.newValue).toBe('plain-value-changed');
  });
});
