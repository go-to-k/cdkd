/**
 * go-to-k/cdkd#9438: `cdkd diff --recursive` takes a reference the parent hands a nested stack for
 * a value the parent's deploy resolves only when it is a secret's. Other reference text, such as a
 * custom resource's answer holding a public one, the deploy leaves as it is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
const lookups = vi.hoisted(() => ({ count: 0 }));
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FakeSecretsManagerClient {
    readonly config = { region: () => Promise.resolve('us-east-1') };
    constructor(_config?: unknown) {}
    send(): Promise<unknown> {
      lookups.count++;
      return Promise.reject(new Error('no secret is resolved by cdkd diff'));
    }
    destroy(): void {}
  }
  return { ...actual, SecretsManagerClient: FakeSecretsManagerClient };
});

import { buildDiffTree, type DiffTreeNode } from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const PUBLIC = '{{resolve:ssm:/x:1}}';
const OUT = `${PUBLIC}:tail`;

function st(resources: Record<string, ResourceState>, stackName: string): StackState {
  return { stackName, region: 'us-east-1', resources, outputs: {}, version: 19, lastModified: 0 } as StackState;
}

describe('cdkd diff --recursive: only a secret the parent hands down is taken as resolved (#9438)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cdkd-diff-9438-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('a public reference a custom resource answers stays text the child splits, as the deploy splits it', async () => {
    const childPath = join(dir, 'child.json');
    const value = { 'Fn::Select': [1, { 'Fn::Split': [':', { Ref: 'P' }] }] };
    writeFileSync(
      childPath,
      JSON.stringify({
        Parameters: { P: { Type: 'String' } },
        Resources: {
          Reader: { Type: 'AWS::SSM::Parameter', Properties: { Name: '/n', Type: 'String', Value: value } },
        },
      })
    );
    const states: Record<string, StackState> = {
      Root: st(
        {
          Src: {
            physicalId: 'src-1',
            resourceType: 'Custom::Echo',
            properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f' },
            attributes: { Out: OUT },
            dependencies: [],
          },
          Child: {
            physicalId: 'arn:cdkd-local:us-east-1:stack/Root~Child',
            resourceType: 'AWS::CloudFormation::Stack',
            properties: { Parameters: { P: OUT } },
            attributes: {},
            dependencies: ['Src'],
          },
        },
        'Root'
      ),
      'Root~Child': st(
        {
          Reader: {
            physicalId: '/n',
            resourceType: 'AWS::SSM::Parameter',
            properties: { Name: '/n', Type: 'String', Value: 'ssm' },
            attributes: {},
            dependencies: [],
          },
        },
        'Root~Child'
      ),
    };
    const backend = {
      getState: async (stackName: string) => {
        const state = states[stackName];
        return state ? { state, etag: 'e' } : null;
      },
      saveState: vi.fn(),
      putState: vi.fn(),
      deleteState: vi.fn(),
    } as unknown as S3StateBackend;
    const root: DiffTreeNode = await buildDiffTree({
      stackName: 'Root',
      displayName: 'Root',
      region: 'us-east-1',
      template: {
        Resources: {
          Src: {
            Type: 'Custom::Echo',
            Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f' },
          },
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Metadata: { 'aws:asset:path': 'child.json' },
            Properties: { Parameters: { P: { 'Fn::GetAtt': ['Src', 'Out'] } } },
          },
        },
      } as CloudFormationTemplate,
      nestedTemplates: { Child: childPath },
      recursive: true,
      stateBackend: backend,
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
    });
    expect(root.changes.get('Child')?.changeType).toBe('NO_CHANGE');
    expect(root.children[0]!.changes.get('Reader')?.changeType).toBe('NO_CHANGE');
  });
});
