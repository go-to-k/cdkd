/**
 * A `--from-cfn-stack` state record carries no attributes (cdk-local's CFn
 * provider writes `attributes: {}`), so a same-stack repository's
 * `Fn::GetAtt RepositoryUri` / `${Repo.RepositoryUri}` image is built from the
 * record's physical id plus the account and region. Driven through the real
 * context builder, so a context that never asked for the pseudo parameters
 * fails here rather than only in a hand-built resolver call.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('cdk-local/internal', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  takeAwsEmulatorStateSourceHint: () => undefined,
}));
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    send: async () => ({ Account: '111111111111' }),
    destroy: () => undefined,
  })),
  GetCallerIdentityCommand: vi.fn((input: unknown) => ({ input })),
}));

import { buildEcsImageResolutionContext } from '../../../src/cli/commands/local-run-task/image-context.js';
import { resolveEcsTaskTarget } from '../../../src/local/ecs-task-resolver.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';

function taskStack(image: unknown): StackInfo {
  return {
    stackName: 'S',
    displayName: 'S',
    artifactId: 'S',
    region: 'us-east-1',
    dependencyNames: [],
    template: {
      Resources: {
        Repo: { Type: 'AWS::ECR::Repository', Properties: {} },
        Task: {
          Type: 'AWS::ECS::TaskDefinition',
          Properties: { ContainerDefinitions: [{ Name: 'app', Image: image }] },
        },
      },
    },
  } as unknown as StackInfo;
}

const cfnProvider = () => ({
  label: '--from-cfn-stack',
  load: vi.fn(async () => ({
    region: 'us-east-1',
    outputs: {},
    resources: {
      Repo: {
        physicalId: 'deployed-repo',
        resourceType: 'AWS::ECR::Repository',
        properties: {},
        attributes: {},
        dependencies: [],
      },
    },
  })),
  buildCrossStackResolver: vi.fn(async () => undefined),
  dispose: vi.fn(),
});

describe('an attribute-less repository record (--from-cfn-stack)', () => {
  it.each([
    ['Fn::GetAtt', { 'Fn::GetAtt': ['Repo', 'RepositoryUri'] }, ''],
    ['Fn::Sub', { 'Fn::Sub': '${Repo.RepositoryUri}:v1' }, ':v1'],
  ])('builds the %s image URI from the repository name, account and region', async (_, image, tag) => {
    const stack = taskStack(image);
    const { context } = await buildEcsImageResolutionContext(stack, cfnProvider() as never, {
      fromCfnStack: true,
    } as never);
    const task = resolveEcsTaskTarget('Task', [stack], context);
    const img = task.containers[0]!.image;
    expect(img).toMatchObject({
      kind: 'ecr',
      uri: `111111111111.dkr.ecr.us-east-1.amazonaws.com/deployed-repo${tag}`,
    });
  });
});
