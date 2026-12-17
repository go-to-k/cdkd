import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  BatchGetProjectsCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-codebuild';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-codebuild', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-codebuild')>(
    '@aws-sdk/client-codebuild'
  );
  return {
    ...actual,
    CodeBuildClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { CodeBuildProvider } from '../../../src/provisioning/providers/codebuild-provider.js';
import { RESOURCE_NOT_FOUND, type ResourceNotFound } from '../../../src/types/resource.js';

/** Narrow a `readCurrentState` result to its property bag; fails on `RESOURCE_NOT_FOUND`. */
function bagOf(
  r: Record<string, unknown> | ResourceNotFound | undefined
): Record<string, unknown> | undefined {
  expect(r).not.toBe(RESOURCE_NOT_FOUND);
  return r as Record<string, unknown> | undefined;
}

describe('CodeBuildProvider.readCurrentState', () => {
  let provider: CodeBuildProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new CodeBuildProvider();
  });

  it('returns CFn-shaped properties from BatchGetProjects (happy path)', async () => {
    mockSend.mockResolvedValueOnce({
      projects: [
        {
          name: 'myproj',
          description: 'mine',
          serviceRole: 'arn:aws:iam::1:role/r',
          timeoutInMinutes: 60,
          source: { type: 'GITHUB', location: 'https://x', buildspec: 'buildspec.yml' },
          artifacts: { type: 'S3', location: 'mybucket', name: 'art' },
          environment: {
            type: 'LINUX_CONTAINER',
            image: 'aws/codebuild/standard:7.0',
            computeType: 'BUILD_GENERAL1_SMALL',
            privilegedMode: false,
            environmentVariables: [{ name: 'FOO', value: 'BAR', type: 'PLAINTEXT' }],
          },
        },
      ],
    });

    const result = await provider.readCurrentState('myproj', 'L', 'AWS::CodeBuild::Project');

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(BatchGetProjectsCommand);
    expect(result).toEqual({
      Name: 'myproj',
      Description: 'mine',
      ServiceRole: 'arn:aws:iam::1:role/r',
      TimeoutInMinutes: 60,
      EncryptionKey: '',
      BadgeEnabled: false,
      SourceVersion: '',
      Source: { Type: 'GITHUB', Location: 'https://x', BuildSpec: 'buildspec.yml' },
      Artifacts: { Type: 'S3', Location: 'mybucket', Name: 'art' },
      Environment: {
        Type: 'LINUX_CONTAINER',
        Image: 'aws/codebuild/standard:7.0',
        ComputeType: 'BUILD_GENERAL1_SMALL',
        PrivilegedMode: false,
        EnvironmentVariables: [{ Name: 'FOO', Value: 'BAR', Type: 'PLAINTEXT' }],
      },
      // Always-emit placeholders for LogsConfig / VpcConfig / Cache so
      // a console-side enable on a previously-default project surfaces
      // as drift on the v3 observedProperties baseline.
      LogsConfig: {
        CloudWatchLogs: { Status: 'ENABLED' },
        S3Logs: { Status: 'DISABLED' },
      },
      VpcConfig: {},
      Cache: { Type: 'NO_CACHE' },
      // Always-emit placeholders for the rarely-set surfaces too.
      SecondarySources: [],
      SecondaryArtifacts: [],
      SecondarySourceVersions: [],
      FileSystemLocations: [],
      BuildBatchConfig: {},
      ResourceAccessRole: '',
      // go-to-k/cdkd#8510: no webhook.
      Triggers: { Webhook: false },
      Tags: [],
    });
  });

  it('surfaces SecondarySources / SecondaryArtifacts / FileSystemLocations / BuildBatchConfig / ResourceAccessRole when configured', async () => {
    mockSend.mockResolvedValueOnce({
      projects: [
        {
          name: 'myproj',
          secondarySources: [
            {
              type: 'GITHUB',
              location: 'https://example/repo2',
              sourceIdentifier: 'sec1',
            },
          ],
          secondaryArtifacts: [
            {
              type: 'S3',
              location: 'sec-bucket',
              artifactIdentifier: 'sec-art',
            },
          ],
          secondarySourceVersions: [
            { sourceIdentifier: 'sec1', sourceVersion: 'main' },
          ],
          fileSystemLocations: [
            {
              type: 'EFS',
              location: 'fs-1.efs.us-east-1.amazonaws.com:/',
              mountPoint: '/mnt/data',
              identifier: 'data',
              mountOptions: 'nfsvers=4.1',
            },
          ],
          buildBatchConfig: {
            serviceRole: 'arn:aws:iam::1:role/batch',
            timeoutInMins: 60,
            batchReportMode: 'REPORT_INDIVIDUAL_BUILDS',
            combineArtifacts: false,
            restrictions: { maximumBuildsAllowed: 5, fleetsAllowed: ['arn:aws:codebuild:us-east-1:1:fleet/f1'] },
          },
          resourceAccessRole: 'arn:aws:iam::1:role/access',
        },
      ],
    });

    const result = bagOf(await provider.readCurrentState('myproj', 'L', 'AWS::CodeBuild::Project'));

    expect(result?.SecondarySources).toEqual([
      { Type: 'GITHUB', Location: 'https://example/repo2', SourceIdentifier: 'sec1' },
    ]);
    expect(result?.SecondaryArtifacts).toEqual([
      { Type: 'S3', Location: 'sec-bucket', ArtifactIdentifier: 'sec-art' },
    ]);
    expect(result?.SecondarySourceVersions).toEqual([
      { SourceIdentifier: 'sec1', SourceVersion: 'main' },
    ]);
    expect(result?.FileSystemLocations).toEqual([
      {
        Type: 'EFS',
        Location: 'fs-1.efs.us-east-1.amazonaws.com:/',
        MountPoint: '/mnt/data',
        Identifier: 'data',
        MountOptions: 'nfsvers=4.1',
      },
    ]);
    expect(result?.BuildBatchConfig).toEqual({
      ServiceRole: 'arn:aws:iam::1:role/batch',
      TimeoutInMins: 60,
      BatchReportMode: 'REPORT_INDIVIDUAL_BUILDS',
      CombineArtifacts: false,
      Restrictions: { MaximumBuildsAllowed: 5, FleetsAllowed: ['arn:aws:codebuild:us-east-1:1:fleet/f1'] },
    });
    expect(result?.ResourceAccessRole).toBe('arn:aws:iam::1:role/access');
  });

  it('emits VpcConfig with VpcId/Subnets/SecurityGroupIds when AWS reports a VPC config', async () => {
    mockSend.mockResolvedValueOnce({
      projects: [
        {
          name: 'myproj',
          vpcConfig: {
            vpcId: 'vpc-abc',
            subnets: ['subnet-1', 'subnet-2'],
            securityGroupIds: ['sg-1'],
          },
        },
      ],
    });

    const result = bagOf(await provider.readCurrentState('myproj', 'L', 'AWS::CodeBuild::Project'));
    expect(result?.VpcConfig).toEqual({
      VpcId: 'vpc-abc',
      Subnets: ['subnet-1', 'subnet-2'],
      SecurityGroupIds: ['sg-1'],
    });
  });

  it('emits AutoRetryLimit when BatchGetProjects returns it (#609 backfill)', async () => {
    mockSend.mockResolvedValueOnce({
      projects: [{ name: 'myproj', autoRetryLimit: 2 }],
    });

    const result = bagOf(await provider.readCurrentState('myproj', 'L', 'AWS::CodeBuild::Project'));
    expect(result?.AutoRetryLimit).toBe(2);
  });

  it('omits AutoRetryLimit when BatchGetProjects does not return it', async () => {
    mockSend.mockResolvedValueOnce({
      projects: [{ name: 'myproj' }],
    });

    const result = bagOf(await provider.readCurrentState('myproj', 'L', 'AWS::CodeBuild::Project'));
    expect(result).toBeDefined();
    expect('AutoRetryLimit' in result!).toBe(false);
  });

  it('emits Environment.HostKernel when AWS reports it', async () => {
    // The read-back half of the key that left `NESTED_KEY_ALLOW_LIST` when the
    // SDK grew `ProjectEnvironment.hostKernel`. Without it a drift comparison
    // sees a value the template set and the observed state does not carry, and
    // reports a permanent difference on a project that is in fact correct.
    mockSend.mockResolvedValueOnce({
      projects: [
        {
          name: 'myproj',
          environment: {
            type: 'LINUX_CONTAINER',
            image: 'aws/codebuild/standard:7.0',
            computeType: 'BUILD_GENERAL1_SMALL',
            hostKernel: 'LINUX_KERNEL_6',
          },
        },
      ],
    });

    const result = bagOf(await provider.readCurrentState('myproj', 'L', 'AWS::CodeBuild::Project'));
    const env = result?.['Environment'] as Record<string, unknown> | undefined;
    expect(env?.['HostKernel']).toBe('LINUX_KERNEL_6');
  });

  it('omits Environment.HostKernel when AWS does not report it', async () => {
    mockSend.mockResolvedValueOnce({
      projects: [
        {
          name: 'myproj',
          environment: {
            type: 'LINUX_CONTAINER',
            image: 'aws/codebuild/standard:7.0',
            computeType: 'BUILD_GENERAL1_SMALL',
          },
        },
      ],
    });

    const result = bagOf(await provider.readCurrentState('myproj', 'L', 'AWS::CodeBuild::Project'));
    const env = result?.['Environment'] as Record<string, unknown> | undefined;
    expect(env).toBeDefined();
    expect('HostKernel' in env!).toBe(false);
  });

  it('returns RESOURCE_NOT_FOUND when project is gone (empty projects array)', async () => {
    mockSend.mockResolvedValueOnce({ projects: [] });
    const result = await provider.readCurrentState('myproj', 'L', 'AWS::CodeBuild::Project');
    expect(result).toBe(RESOURCE_NOT_FOUND);
  });

  it('returns RESOURCE_NOT_FOUND when BatchGetProjects raises ResourceNotFoundException', async () => {
    mockSend.mockRejectedValueOnce(
      new ResourceNotFoundException({ message: 'gone', $metadata: {} })
    );
    const result = await provider.readCurrentState('myproj', 'L', 'AWS::CodeBuild::Project');
    expect(result).toBe(RESOURCE_NOT_FOUND);
  });

  it('surfaces Tags from BatchGetProjects with aws:* filtered out (CodeBuild lower-case shape)', async () => {
    mockSend.mockResolvedValueOnce({
      projects: [
        {
          name: 'myproj',
          tags: [
            { key: 'Foo', value: 'Bar' },
            { key: 'aws:cdk:path', value: 'MyStack/MyProj/Resource' },
          ],
        },
      ],
    });

    const result = bagOf(await provider.readCurrentState('myproj', 'L', 'AWS::CodeBuild::Project'));
    expect(result?.Tags).toEqual([{ Key: 'Foo', Value: 'Bar' }]);
  });

  it('omits Tags when BatchGetProjects returns no user tags', async () => {
    mockSend.mockResolvedValueOnce({
      projects: [
        {
          name: 'myproj',
          tags: [{ key: 'aws:cdk:path', value: 'MyStack/MyProj/Resource' }],
        },
      ],
    });

    const result = bagOf(await provider.readCurrentState('myproj', 'L', 'AWS::CodeBuild::Project'));
    expect(result?.Tags).toEqual([]);
  });

  it('maps the webhook to Triggers from CloudFormation members only, never its secret (go-to-k/cdkd#8510)', async () => {
    // Shape as BatchGetProjects returned it (us-east-1, 2026-12-17), plus a
    // secret and URLs it must not carry into the bag.
    mockSend.mockResolvedValueOnce({
      projects: [
        {
          name: 'myproj',
          source: { type: 'GITHUB', location: 'CODEBUILD_DEFAULT_WEBHOOK_SOURCE_LOCATION' },
          environment: {
            type: 'LINUX_CONTAINER',
            image: 'i',
            computeType: 'BUILD_GENERAL1_SMALL',
            registryCredential: { credential: 'reg-secret-name', credentialProvider: 'SECRETS_MANAGER' },
          },
          webhook: {
            filterGroups: [[{ type: 'EVENT', pattern: 'WORKFLOW_JOB_QUEUED', excludeMatchedPattern: false }]],
            buildType: 'BUILD_BATCH',
            scopeConfiguration: { name: 'org', scope: 'GITHUB_ORGANIZATION' },
            pullRequestBuildPolicy: { requiresCommentApproval: 'FORK_PULL_REQUESTS', approverRoles: ['GITHUB_ADMIN'] },
            manualCreation: true,
            status: 'ACTIVE',
            secret: 'whsec-8510',
            payloadUrl: 'https://codebuild.example/webhooks?t=1',
            url: 'https://api.github.com/hooks/1',
          },
        },
      ],
    });
    const result = bagOf(await provider.readCurrentState('myproj', 'L', 'AWS::CodeBuild::Project'));
    expect(result?.['Triggers']).toEqual({
      Webhook: true,
      FilterGroups: [[{ Type: 'EVENT', Pattern: 'WORKFLOW_JOB_QUEUED', ExcludeMatchedPattern: false }]],
      BuildType: 'BUILD_BATCH',
      ScopeConfiguration: { Name: 'org', Scope: 'GITHUB_ORGANIZATION' },
      PullRequestBuildPolicy: { RequiresCommentApproval: 'FORK_PULL_REQUESTS', ApproverRoles: ['GITHUB_ADMIN'] },
    });
    expect((result?.['Environment'] as Record<string, unknown>)['RegistryCredential']).toEqual({
      Credential: 'reg-secret-name',
      CredentialProvider: 'SECRETS_MANAGER',
    });
    expect(JSON.stringify(result)).not.toMatch(/whsec-8510|codebuild\.example|api\.github/);
  });
});
