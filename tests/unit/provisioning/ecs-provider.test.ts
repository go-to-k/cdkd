import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// These cases pin the wire shape, not the steady-state wait the default runs
// (go-to-k/cdkd#5571; ecs-service-full-wait.test.ts owns the wait): --no-wait
// keeps the waiter and the pre-create name probe out of them.
beforeEach(() => {
  process.env['CDKD_NO_WAIT'] = 'true';
});
afterEach(() => {
  delete process.env['CDKD_NO_WAIT'];
});

// Mock AWS clients before importing the provider
const mockSend = vi.fn();

vi.mock('@aws-sdk/client-ecs', async () => {
  const actual = await vi.importActual('@aws-sdk/client-ecs');
  return {
    ...actual,
    ECSClient: vi.fn(() => ({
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

import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import { serviceInactiveWait } from '../../../src/provisioning/providers/ecs/shared.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { createSecretMasker, SECRET_MASK } from '../../../src/deployment/secret-redaction.js';

describe('ECSProvider', () => {
  let provider: ECSProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new ECSProvider();
  });

  // ─── AWS::ECS::Cluster ──────────────────────────────────────────

  describe('AWS::ECS::Cluster', () => {
    describe('create', () => {
      it('should create cluster and return ARN', async () => {
        mockSend.mockResolvedValueOnce({
          cluster: {
            clusterArn: 'arn:aws:ecs:us-east-1:123456789012:cluster/my-cluster',
            clusterName: 'my-cluster',
          },
        });

        const result = await provider.create('MyCluster', 'AWS::ECS::Cluster', {
          ClusterName: 'my-cluster',
        });

        expect(result.physicalId).toBe('my-cluster');
        expect(result.attributes).toEqual({
          Arn: 'arn:aws:ecs:us-east-1:123456789012:cluster/my-cluster',
        });
        expect(mockSend).toHaveBeenCalledTimes(1);

        const createCall = mockSend.mock.calls[0][0];
        expect(createCall.constructor.name).toBe('CreateClusterCommand');
        expect(createCall.input.clusterName).toBe('my-cluster');
      });

      it('records the cluster name AWS answers with, not the requested spelling', async () => {
        // Illustrative: ECS cluster names are not known to fold case. The case
        // pins "record what AWS answers", whatever spelling it answers with.
        mockSend.mockResolvedValueOnce({
          cluster: {
            clusterArn: 'arn:aws:ecs:us-east-1:123456789012:cluster/my-cluster',
            clusterName: 'my-cluster',
          },
        });

        const result = await provider.create('MyCluster', 'AWS::ECS::Cluster', {
          ClusterName: 'My-Cluster',
        });

        expect(result.physicalId).toBe('my-cluster');
      });

      it('falls back to the requested name when the response names no cluster', async () => {
        mockSend.mockResolvedValueOnce({
          cluster: { clusterArn: 'arn:aws:ecs:us-east-1:123456789012:cluster/my-cluster' },
        });

        const result = await provider.create('MyCluster', 'AWS::ECS::Cluster', {
          ClusterName: 'my-cluster',
        });

        expect(result.physicalId).toBe('my-cluster');
      });

      it('should use logicalId as cluster name when ClusterName is not provided', async () => {
        mockSend.mockResolvedValueOnce({
          cluster: {
            clusterArn: 'arn:aws:ecs:us-east-1:123456789012:cluster/MyCluster',
            clusterName: 'MyCluster',
          },
        });

        const result = await provider.create('MyCluster', 'AWS::ECS::Cluster', {});

        expect(result.physicalId).toBe('MyCluster');

        const createCall = mockSend.mock.calls[0][0];
        expect(createCall.input.clusterName).toBe('MyCluster');
      });

      it('should throw ProvisioningError on failure', async () => {
        mockSend.mockRejectedValueOnce(new Error('Access Denied'));

        await expect(
          provider.create('MyCluster', 'AWS::ECS::Cluster', {
            ClusterName: 'my-cluster',
          })
        ).rejects.toThrow('Failed to create ECS cluster MyCluster');
      });

      it('forwards ServiceConnectDefaults to CreateCluster when present', async () => {
        mockSend.mockResolvedValueOnce({
          cluster: {
            clusterArn: 'arn:aws:ecs:us-east-1:123456789012:cluster/my-cluster',
            clusterName: 'my-cluster',
          },
        });

        await provider.create('MyCluster', 'AWS::ECS::Cluster', {
          ClusterName: 'my-cluster',
          ServiceConnectDefaults: { Namespace: 'arn:aws:servicediscovery:us-east-1:0:namespace/ns-foo' },
        });

        const createCall = mockSend.mock.calls[0][0];
        expect(createCall.constructor.name).toBe('CreateClusterCommand');
        expect(createCall.input.serviceConnectDefaults).toEqual({
          namespace: 'arn:aws:servicediscovery:us-east-1:0:namespace/ns-foo',
        });
      });

      it('omits ServiceConnectDefaults from CreateCluster when absent', async () => {
        mockSend.mockResolvedValueOnce({
          cluster: {
            clusterArn: 'arn:aws:ecs:us-east-1:123456789012:cluster/my-cluster',
            clusterName: 'my-cluster',
          },
        });

        await provider.create('MyCluster', 'AWS::ECS::Cluster', {
          ClusterName: 'my-cluster',
        });

        const createCall = mockSend.mock.calls[0][0];
        expect(createCall.input.serviceConnectDefaults).toBeUndefined();
      });

      it('should convert Configuration PascalCase -> camelCase on CreateCluster (issue #1165)', async () => {
        mockSend.mockResolvedValueOnce({
          cluster: {
            clusterArn: 'arn:aws:ecs:us-east-1:123456789012:cluster/my-cluster',
            clusterName: 'my-cluster',
          },
        });

        await provider.create('MyCluster', 'AWS::ECS::Cluster', {
          ClusterName: 'my-cluster',
          Configuration: {
            ExecuteCommandConfiguration: {
              Logging: 'OVERRIDE',
              KmsKeyId: 'arn:aws:kms:us-east-1:123456789012:key/abc',
              LogConfiguration: {
                CloudWatchLogGroupName: '/ecs/exec',
                CloudWatchEncryptionEnabled: true,
                S3BucketName: 'my-exec-bucket',
              },
            },
          },
        });

        const createCall = mockSend.mock.calls[0][0];
        expect(createCall.input.configuration).toEqual({
          executeCommandConfiguration: {
            logging: 'OVERRIDE',
            kmsKeyId: 'arn:aws:kms:us-east-1:123456789012:key/abc',
            logConfiguration: {
              cloudWatchLogGroupName: '/ecs/exec',
              cloudWatchEncryptionEnabled: true,
              s3BucketName: 'my-exec-bucket',
            },
          },
        });
      });

      it('should convert DefaultCapacityProviderStrategy PascalCase -> camelCase on CreateCluster (issue #1165)', async () => {
        mockSend.mockResolvedValueOnce({
          cluster: {
            clusterArn: 'arn:aws:ecs:us-east-1:123456789012:cluster/my-cluster',
            clusterName: 'my-cluster',
          },
        });

        await provider.create('MyCluster', 'AWS::ECS::Cluster', {
          ClusterName: 'my-cluster',
          DefaultCapacityProviderStrategy: [
            { CapacityProvider: 'FARGATE', Weight: 1, Base: 2 },
            { CapacityProvider: 'FARGATE_SPOT', Weight: 4 },
          ],
        });

        const createCall = mockSend.mock.calls[0][0];
        expect(createCall.input.defaultCapacityProviderStrategy).toEqual([
          { capacityProvider: 'FARGATE', weight: 1, base: 2 },
          { capacityProvider: 'FARGATE_SPOT', weight: 4 },
        ]);
      });
    });

    describe('update', () => {
      it('should convert DefaultCapacityProviderStrategy PascalCase -> camelCase on PutClusterCapacityProviders (issue #1165)', async () => {
        // PutClusterCapacityProviders, the attachments wait after it (#6562),
        // then DescribeClusters for the ARN.
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ clusters: [{ attachmentsStatus: 'UPDATE_COMPLETE' }] });
        mockSend.mockResolvedValueOnce({
          clusters: [{ clusterArn: 'arn:aws:ecs:us-east-1:123456789012:cluster/my-cluster' }],
        });

        await provider.update(
          'MyCluster',
          'my-cluster',
          'AWS::ECS::Cluster',
          {
            ClusterName: 'my-cluster',
            DefaultCapacityProviderStrategy: [{ CapacityProvider: 'FARGATE', Weight: 1, Base: 3 }],
          },
          { ClusterName: 'my-cluster' }
        );

        const putCall = mockSend.mock.calls[0][0];
        expect(putCall.constructor.name).toBe('PutClusterCapacityProvidersCommand');
        expect(putCall.input.defaultCapacityProviderStrategy).toEqual([
          { capacityProvider: 'FARGATE', weight: 1, base: 3 },
        ]);
      });

      it('should convert Configuration PascalCase -> camelCase on UpdateCluster (issue #1165)', async () => {
        // UpdateCluster (config changed), then DescribeClusters for the ARN.
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({
          clusters: [{ clusterArn: 'arn:aws:ecs:us-east-1:123456789012:cluster/my-cluster' }],
        });

        await provider.update(
          'MyCluster',
          'my-cluster',
          'AWS::ECS::Cluster',
          {
            ClusterName: 'my-cluster',
            Configuration: {
              ExecuteCommandConfiguration: { Logging: 'OVERRIDE', KmsKeyId: 'key-abc' },
            },
          },
          { ClusterName: 'my-cluster' }
        );

        const updateCall = mockSend.mock.calls[0][0];
        expect(updateCall.constructor.name).toBe('UpdateClusterCommand');
        expect(updateCall.input.configuration).toEqual({
          executeCommandConfiguration: { logging: 'OVERRIDE', kmsKeyId: 'key-abc' },
        });
      });
    });

    describe('delete', () => {
      it('should delete cluster', async () => {
        mockSend.mockResolvedValueOnce({});

        await provider.delete(
          'MyCluster',
          'my-cluster',
          'AWS::ECS::Cluster'
        );

        expect(mockSend).toHaveBeenCalledTimes(1);

        const deleteCall = mockSend.mock.calls[0][0];
        expect(deleteCall.constructor.name).toBe('DeleteClusterCommand');
        expect(deleteCall.input.cluster).toBe('my-cluster');
      });

      it('should handle ClusterNotFoundException', async () => {
        const error = new Error('Cluster not found');
        error.name = 'ClusterNotFoundException';
        mockSend.mockRejectedValueOnce(error);

        await provider.delete(
          'MyCluster',
          'my-cluster',
          'AWS::ECS::Cluster'
        );

        expect(mockSend).toHaveBeenCalledTimes(1);
      });

      describe('a cluster that still has tasks', () => {
        const named = (name: string): Error => Object.assign(new Error(name), { name });
        const holdsTasks = named('ClusterContainsTasksException');
        /** Answers each DeleteCluster and ListTasks in turn; the last answer repeats. */
        const answer = (
          deletes: unknown[],
          lists: unknown[],
          groups: string[] = ['family:own'],
          services: unknown = []
        ): string[] => {
          const sent: string[] = [];
          mockSend.mockImplementation(async (command: { constructor: { name: string } }) => {
            const name = command.constructor.name;
            sent.push(name);
            if (name === 'DescribeTasksCommand') return { tasks: groups.map((group) => ({ group })) };
            if (name === 'DescribeServicesCommand') return { services };
            const queue = name === 'DeleteClusterCommand' ? deletes : lists;
            const next = queue.length > 1 ? queue.shift() : queue[0];
            if (next instanceof Error) throw next;
            return next;
          });
          return sent;
        };
        const remove = () => provider.delete('MyCluster', 'my-cluster', 'AWS::ECS::Cluster');
        let now = 0;
        beforeEach(() => {
          now = 0;
          vi.spyOn(serviceInactiveWait, 'now').mockImplementation(() => now);
          vi.spyOn(serviceInactiveWait, 'sleep').mockImplementation(async (ms) => {
            now += ms;
          });
        });
        afterEach(() => {
          vi.restoreAllMocks();
          mockSend.mockReset();
        });

        it('waits while they are stopping, then deletes it', async () => {
          const sent = answer([holdsTasks, holdsTasks, {}], [{ taskArns: [] }]);
          await remove();
          expect(sent.filter((name) => name === 'DeleteClusterCommand')).toHaveLength(3);
          const list = mockSend.mock.calls.find(([c]) => c.constructor.name === 'ListTasksCommand')![0];
          expect(list.input).toMatchObject({ cluster: 'my-cluster', desiredStatus: 'RUNNING' });
        });

        it.each([
          ['the tasks cannot be listed', [named('AccessDeniedException')]],
          ['the answer lists nothing', [{}]],
        ])('reports the refusal at once when %s', async (_label, lists) => {
          const sent = answer([holdsTasks], lists);
          await expect(remove()).rejects.toThrow('ClusterContainsTasksException');
          expect(sent).toEqual(['DeleteClusterCommand', 'ListTasksCommand']);
        });

        it('waits for the tasks of a deleted service that ECS still means to run', async () => {
          const sent = answer(
            [holdsTasks, holdsTasks, {}],
            [{ taskArns: ['arn:task'] }],
            ['service:web', 'service:gone'],
            [{ serviceName: 'web', status: 'DRAINING' }]
          );
          await remove();
          expect(sent.filter((name) => name === 'DeleteClusterCommand')).toHaveLength(3);
          const described = mockSend.mock.calls.find(
            ([c]) => c.constructor.name === 'DescribeServicesCommand'
          )![0];
          expect(described.input).toMatchObject({ cluster: 'my-cluster', services: ['web', 'gone'] });
        });

        it.each([
          ['a task of no service', ['service:web', 'family:job'], []],
          ['a task of a service that stays', ['service:web'], [{ status: 'ACTIVE' }]],
          ['an answer without services', ['service:web'], null],
        ])('reports the refusal at once over %s', async (_label, groups, services) => {
          const sent = answer([holdsTasks], [{ taskArns: ['arn:task'] }], groups, services);
          await expect(remove()).rejects.toThrow('ClusterContainsTasksException');
          expect(sent.filter((name) => name === 'DeleteClusterCommand')).toHaveLength(1);
        });

        it('waits when AWS no longer describes the service at all', async () => {
          const sent = answer([holdsTasks, {}], [{ taskArns: ['arn:task'] }], ['service:web'], []);
          await remove();
          expect(sent.filter((name) => name === 'DeleteClusterCommand')).toHaveLength(2);
        });

        it('reads every page of tasks before it waits', async () => {
          const sent = answer([holdsTasks], [{ taskArns: ['arn:a'], nextToken: 'more' }, { taskArns: ['arn:b'] }]);
          const first = mockSend.getMockImplementation()!;
          let page = 0;
          mockSend.mockImplementation(async (command: { constructor: { name: string } }) =>
            command.constructor.name === 'DescribeTasksCommand'
              ? { tasks: [{ group: page++ === 0 ? 'service:gone' : 'family:job' }] }
              : first(command)
          );
          await expect(remove()).rejects.toThrow('ClusterContainsTasksException');
          expect(page).toBe(2);
          expect(sent.filter((name) => name === 'DeleteClusterCommand')).toHaveLength(1);
        });

        it('does not send the delete again when the last sleep ends past the limit', async () => {
          vi.spyOn(serviceInactiveWait, 'sleep').mockImplementation(async (ms) => {
            now += now >= 590_000 ? ms + 60_000 : ms;
          });
          const sent = answer([holdsTasks], [{ taskArns: [] }]);
          await expect(remove()).rejects.toThrow('ClusterContainsTasksException');
          expect(sent.filter((name) => name === 'DeleteClusterCommand')).toHaveLength(119);
        });

        it('stops waiting when a task starts meanwhile, and after ten minutes', async () => {
          answer([holdsTasks], [{ taskArns: [] }, { taskArns: ['arn:task'] }]);
          await expect(remove()).rejects.toThrow('ClusterContainsTasksException');
          expect(now).toBe(5_000);
          now = 0;
          answer([holdsTasks], [{ taskArns: [] }]);
          await expect(remove()).rejects.toThrow('ClusterContainsTasksException');
          expect(now).toBe(600_000);
        });

        it('any other refusal is not waited for', async () => {
          const sent = answer([named('ClusterContainsServicesException')], []);
          await expect(remove()).rejects.toThrow('ClusterContainsServicesException');
          expect(sent).toEqual(['DeleteClusterCommand']);
        });
      });
    });
  });

  // ─── AWS::ECS::TaskDefinition ───────────────────────────────────

  describe('AWS::ECS::TaskDefinition', () => {
    describe('create', () => {
      it('should register task definition and return ARN', async () => {
        mockSend.mockResolvedValueOnce({
          taskDefinition: {
            taskDefinitionArn:
              'arn:aws:ecs:us-east-1:123456789012:task-definition/my-task:1',
          },
        });

        const result = await provider.create('MyTask', 'AWS::ECS::TaskDefinition', {
          Family: 'my-task',
          ContainerDefinitions: [
            {
              Name: 'web',
              Image: 'nginx:latest',
              Essential: true,
              PortMappings: [{ ContainerPort: 80, Protocol: 'tcp' }],
            },
          ],
          Cpu: '256',
          Memory: '512',
          NetworkMode: 'awsvpc',
          RequiresCompatibilities: ['FARGATE'],
        });

        expect(result.physicalId).toBe(
          'arn:aws:ecs:us-east-1:123456789012:task-definition/my-task:1'
        );
        expect(result.attributes).toEqual({
          TaskDefinitionArn:
            'arn:aws:ecs:us-east-1:123456789012:task-definition/my-task:1',
        });
        expect(mockSend).toHaveBeenCalledTimes(1);

        const registerCall = mockSend.mock.calls[0][0];
        expect(registerCall.constructor.name).toBe('RegisterTaskDefinitionCommand');
        expect(registerCall.input.family).toBe('my-task');
        expect(registerCall.input.cpu).toBe('256');
        expect(registerCall.input.memory).toBe('512');
        expect(registerCall.input.networkMode).toBe('awsvpc');
        expect(registerCall.input.requiresCompatibilities).toEqual(['FARGATE']);
      });

      it('should throw ProvisioningError on failure', async () => {
        mockSend.mockRejectedValueOnce(new Error('Access Denied'));

        await expect(
          provider.create('MyTask', 'AWS::ECS::TaskDefinition', {
            Family: 'my-task',
            ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
          })
        ).rejects.toThrow('Failed to create ECS task definition MyTask');
      });

      it('forwards PortMappings[].ContainerPortRange onto RegisterTaskDefinition (issue #1472)', async () => {
        mockSend.mockResolvedValueOnce({
          taskDefinition: {
            taskDefinitionArn: 'arn:aws:ecs:us-east-1:123456789012:task-definition/my-task:1',
          },
        });

        await provider.create('MyTask', 'AWS::ECS::TaskDefinition', {
          Family: 'my-task',
          NetworkMode: 'bridge',
          ContainerDefinitions: [
            {
              Name: 'web',
              Image: 'nginx:latest',
              PortMappings: [{ ContainerPortRange: '8080-8090', Protocol: 'tcp', Name: 'range' }],
            },
          ],
        });

        const registerCall = mockSend.mock.calls[0][0];
        expect(registerCall.constructor.name).toBe('RegisterTaskDefinitionCommand');
        expect(registerCall.input.containerDefinitions[0].portMappings).toEqual([
          {
            containerPort: undefined,
            containerPortRange: '8080-8090',
            hostPort: undefined,
            protocol: 'tcp',
            appProtocol: undefined,
            name: 'range',
          },
        ]);
      });

      it('should convert RuntimePlatform / EphemeralStorage / ProxyConfiguration PascalCase -> camelCase (issue #1165)', async () => {
        mockSend.mockResolvedValueOnce({
          taskDefinition: {
            taskDefinitionArn: 'arn:aws:ecs:us-east-1:123456789012:task-definition/my-task:1',
          },
        });

        await provider.create('MyTask', 'AWS::ECS::TaskDefinition', {
          Family: 'my-task',
          ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
          RequiresCompatibilities: ['FARGATE'],
          // Graviton — before the fix this was passed raw and silently dropped,
          // so the task definition registered as the default X86_64.
          RuntimePlatform: { CpuArchitecture: 'ARM64', OperatingSystemFamily: 'LINUX' },
          EphemeralStorage: { SizeInGiB: 30 },
          PlacementConstraints: [{ Type: 'memberOf', Expression: 'attribute:ecs.os-type == linux' }],
          ProxyConfiguration: {
            Type: 'APPMESH',
            ContainerName: 'envoy',
            ProxyConfigurationProperties: [
              { Name: 'AppPorts', Value: '80' },
              { Name: 'IgnoredUID', Value: '1337' },
            ],
          },
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.runtimePlatform).toEqual({
          cpuArchitecture: 'ARM64',
          operatingSystemFamily: 'LINUX',
        });
        expect(input.ephemeralStorage).toEqual({ sizeInGiB: 30 });
        expect(input.placementConstraints).toEqual([
          { type: 'memberOf', expression: 'attribute:ecs.os-type == linux' },
        ]);
        expect(input.proxyConfiguration).toEqual({
          type: 'APPMESH',
          containerName: 'envoy',
          properties: [
            { name: 'AppPorts', value: '80' },
            { name: 'IgnoredUID', value: '1337' },
          ],
        });
      });

      it('should convert ContainerDefinition LinuxParameters + LogConfiguration.SecretOptions PascalCase -> camelCase (issue #1165)', async () => {
        mockSend.mockResolvedValueOnce({
          taskDefinition: {
            taskDefinitionArn: 'arn:aws:ecs:us-east-1:123456789012:task-definition/my-task:1',
          },
        });

        await provider.create('MyTask', 'AWS::ECS::TaskDefinition', {
          Family: 'my-task',
          ContainerDefinitions: [
            {
              Name: 'web',
              Image: 'nginx:latest',
              LinuxParameters: {
                InitProcessEnabled: true,
                SharedMemorySize: 64,
                Capabilities: { Add: ['NET_ADMIN'], Drop: ['ALL'] },
                Devices: [{ HostPath: '/dev/null', ContainerPath: '/dev/null', Permissions: ['read'] }],
                Tmpfs: [{ ContainerPath: '/run', Size: 100, MountOptions: ['noexec'] }],
              },
              LogConfiguration: {
                LogDriver: 'awslogs',
                Options: { 'awslogs-group': '/ecs/web' },
                SecretOptions: [
                  { Name: 'token', ValueFrom: 'arn:aws:secretsmanager:us-east-1:0:secret:tok' },
                ],
              },
            },
          ],
        });

        const container = mockSend.mock.calls[0][0].input.containerDefinitions[0];
        expect(container.linuxParameters).toEqual({
          initProcessEnabled: true,
          sharedMemorySize: 64,
          capabilities: { add: ['NET_ADMIN'], drop: ['ALL'] },
          devices: [{ hostPath: '/dev/null', containerPath: '/dev/null', permissions: ['read'] }],
          tmpfs: [{ containerPath: '/run', size: 100, mountOptions: ['noexec'] }],
        });
        expect(container.logConfiguration.secretOptions).toEqual([
          { name: 'token', valueFrom: 'arn:aws:secretsmanager:us-east-1:0:secret:tok' },
        ]);
      });

      it('converts ContainerDefinition PascalCase array fields to ECS SDK camelCase', async () => {
        // Regression guard for the deploy-time AWS rejection caught by
        // the local-run-task-from-state integ on 2026-05-12: the pre-fix
        // `secrets: def['Secrets'] as Secret[]` cast left the wire shape
        // in PascalCase and AWS rejected RegisterTaskDefinition with
        // "secret.name should not be null or empty". This test asserts
        // every nested-object array field is rebuilt in camelCase.
        mockSend.mockResolvedValueOnce({
          taskDefinition: {
            taskDefinitionArn:
              'arn:aws:ecs:us-east-1:123456789012:task-definition/my-task:1',
          },
        });

        await provider.create('MyTask', 'AWS::ECS::TaskDefinition', {
          Family: 'my-task',
          ContainerDefinitions: [
            {
              Name: 'web',
              Image: 'nginx:latest',
              Environment: [{ Name: 'FOO', Value: 'bar' }],
              EnvironmentFiles: [{ Type: 's3', Value: 'arn:aws:s3:::my-bucket/env' }],
              Secrets: [{ Name: 'DB_PASSWORD', ValueFrom: 'arn:aws:secretsmanager:us-east-1:123:secret:s' }],
              MountPoints: [{ SourceVolume: 'data', ContainerPath: '/data', ReadOnly: true }],
              VolumesFrom: [{ SourceContainer: 'sidecar', ReadOnly: false }],
              DependsOn: [{ ContainerName: 'sidecar', Condition: 'START' }],
              Ulimits: [{ Name: 'nofile', SoftLimit: 1024, HardLimit: 2048 }],
            },
          ],
          Cpu: '256',
          Memory: '512',
        });

        const input = mockSend.mock.calls[0][0].input;
        const c = input.containerDefinitions[0];
        expect(c.environment).toEqual([{ name: 'FOO', value: 'bar' }]);
        expect(c.environmentFiles).toEqual([
          { type: 's3', value: 'arn:aws:s3:::my-bucket/env' },
        ]);
        expect(c.secrets).toEqual([
          { name: 'DB_PASSWORD', valueFrom: 'arn:aws:secretsmanager:us-east-1:123:secret:s' },
        ]);
        expect(c.mountPoints).toEqual([
          { sourceVolume: 'data', containerPath: '/data', readOnly: true },
        ]);
        expect(c.volumesFrom).toEqual([{ sourceContainer: 'sidecar', readOnly: false }]);
        expect(c.dependsOn).toEqual([{ containerName: 'sidecar', condition: 'START' }]);
        expect(c.ulimits).toEqual([{ name: 'nofile', softLimit: 1024, hardLimit: 2048 }]);
      });

      it('maps the previously-dropped ContainerDefinition sub-fields to SDK camelCase (issue #1173)', async () => {
        mockSend.mockResolvedValueOnce({
          taskDefinition: {
            taskDefinitionArn: 'arn:aws:ecs:us-east-1:123456789012:task-definition/subfields:1',
          },
        });

        await provider.create('SubfieldsTask', 'AWS::ECS::TaskDefinition', {
          Family: 'subfields',
          ContainerDefinitions: [
            {
              Name: 'web',
              Image: 'nginx:latest',
              RepositoryCredentials: {
                CredentialsParameter: 'arn:aws:secretsmanager:us-east-1:123:secret:reg',
              },
              FirelensConfiguration: {
                Type: 'fluentbit',
                // free-form keys must survive verbatim:
                Options: { 'enable-ecs-log-metadata': 'true', 'config-file-value': '/extra.conf' },
              },
              ResourceRequirements: [{ Type: 'GPU', Value: '1' }],
              SystemControls: [{ Namespace: 'net.core.somaxconn', Value: '1024' }],
              ExtraHosts: [{ Hostname: 'db.local', IpAddress: '10.0.0.5' }],
              RestartPolicy: { Enabled: true, IgnoredExitCodes: [1], RestartAttemptPeriod: 60 },
              DnsServers: ['10.0.0.2'],
              DnsSearchDomains: ['example.internal'],
              DockerSecurityOptions: ['label:user:me'],
              CredentialSpecs: ['credentialspecdomainless:arn:aws:...'],
              Hostname: 'web-host',
              VersionConsistency: 'disabled',
            },
          ],
        });

        const c = mockSend.mock.calls[0][0].input.containerDefinitions[0];
        expect(c.repositoryCredentials).toEqual({
          credentialsParameter: 'arn:aws:secretsmanager:us-east-1:123:secret:reg',
        });
        expect(c.firelensConfiguration).toEqual({
          type: 'fluentbit',
          options: { 'enable-ecs-log-metadata': 'true', 'config-file-value': '/extra.conf' },
        });
        expect(c.resourceRequirements).toEqual([{ type: 'GPU', value: '1' }]);
        expect(c.systemControls).toEqual([{ namespace: 'net.core.somaxconn', value: '1024' }]);
        expect(c.extraHosts).toEqual([{ hostname: 'db.local', ipAddress: '10.0.0.5' }]);
        expect(c.restartPolicy).toEqual({
          enabled: true,
          ignoredExitCodes: [1],
          restartAttemptPeriod: 60,
        });
        expect(c.dnsServers).toEqual(['10.0.0.2']);
        expect(c.dnsSearchDomains).toEqual(['example.internal']);
        expect(c.dockerSecurityOptions).toEqual(['label:user:me']);
        expect(c.credentialSpecs).toEqual(['credentialspecdomainless:arn:aws:...']);
        expect(c.hostname).toBe('web-host');
        expect(c.versionConsistency).toBe('disabled');
      });

      it('passes through undefined ContainerDefinition array fields without crashing', async () => {
        // Defensive — most container definitions don't set most of these
        // optional fields; the converter must not blow up on undefined.
        mockSend.mockResolvedValueOnce({
          taskDefinition: {
            taskDefinitionArn:
              'arn:aws:ecs:us-east-1:123456789012:task-definition/minimal:1',
          },
        });

        await provider.create('MinimalTask', 'AWS::ECS::TaskDefinition', {
          Family: 'minimal',
          ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
        });

        const c = mockSend.mock.calls[0][0].input.containerDefinitions[0];
        expect(c.environment).toBeUndefined();
        expect(c.environmentFiles).toBeUndefined();
        expect(c.secrets).toBeUndefined();
        expect(c.mountPoints).toBeUndefined();
        expect(c.volumesFrom).toBeUndefined();
        expect(c.dependsOn).toBeUndefined();
        expect(c.ulimits).toBeUndefined();
        // issue #1173 sub-fields also stay undefined when the template omits them:
        expect(c.repositoryCredentials).toBeUndefined();
        expect(c.firelensConfiguration).toBeUndefined();
        expect(c.resourceRequirements).toBeUndefined();
        expect(c.systemControls).toBeUndefined();
        expect(c.extraHosts).toBeUndefined();
        expect(c.restartPolicy).toBeUndefined();
        expect(c.dnsServers).toBeUndefined();
        expect(c.dnsSearchDomains).toBeUndefined();
        expect(c.dockerSecurityOptions).toBeUndefined();
        expect(c.credentialSpecs).toBeUndefined();
        expect(c.hostname).toBeUndefined();
        expect(c.versionConsistency).toBeUndefined();
      });

      it('forwards EnableFaultInjection=true onto RegisterTaskDefinition (#609 backfill)', async () => {
        // #609 backfill: EnableFaultInjection rides directly on
        // RegisterTaskDefinition (no separate API). The SDK key is
        // camelCase `enableFaultInjection`.
        mockSend.mockResolvedValueOnce({
          taskDefinition: {
            taskDefinitionArn:
              'arn:aws:ecs:us-east-1:123456789012:task-definition/fi-task:1',
          },
        });

        await provider.create('FiTask', 'AWS::ECS::TaskDefinition', {
          Family: 'fi-task',
          ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
          EnableFaultInjection: true,
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.enableFaultInjection).toBe(true);
      });

      it('omits enableFaultInjection when EnableFaultInjection is absent (omit-when-absent)', async () => {
        mockSend.mockResolvedValueOnce({
          taskDefinition: {
            taskDefinitionArn:
              'arn:aws:ecs:us-east-1:123456789012:task-definition/fi-task:1',
          },
        });

        await provider.create('FiTask', 'AWS::ECS::TaskDefinition', {
          Family: 'fi-task',
          ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.enableFaultInjection).toBeUndefined();
      });

      it('preserves explicit EnableFaultInjection=false (distinct from omit)', async () => {
        // Locks in `!== undefined` semantics: a future "skip-when-falsy"
        // refactor would silently drop explicit `false` without this test.
        mockSend.mockResolvedValueOnce({
          taskDefinition: {
            taskDefinitionArn:
              'arn:aws:ecs:us-east-1:123456789012:task-definition/fi-task:1',
          },
        });

        await provider.create('FiTask', 'AWS::ECS::TaskDefinition', {
          Family: 'fi-task',
          ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
          EnableFaultInjection: false,
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.enableFaultInjection).toBe(false);
      });

      it('forwards Volumes[].ConfiguredAtLaunch onto RegisterTaskDefinition (issue #806)', async () => {
        // Regression guard for issue #806: ConfiguredAtLaunch was silently
        // dropped by convertVolumes, so a same-stack ECS Service with
        // VolumeConfigurations (managed EBS volume) failed to create with
        // "Volume configuration provided but no matching configuredAtLaunch
        // volume found in task definition".
        mockSend.mockResolvedValueOnce({
          taskDefinition: {
            taskDefinitionArn:
              'arn:aws:ecs:us-east-1:123456789012:task-definition/ebs-task:1',
          },
        });

        await provider.create('EbsTask', 'AWS::ECS::TaskDefinition', {
          Family: 'ebs-task',
          ContainerDefinitions: [
            {
              Name: 'web',
              Image: 'nginx:latest',
              MountPoints: [{ SourceVolume: 'docker-data', ContainerPath: '/data' }],
            },
          ],
          Volumes: [{ Name: 'docker-data', ConfiguredAtLaunch: true }],
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.volumes).toEqual([
          {
            name: 'docker-data',
            host: undefined,
            dockerVolumeConfiguration: undefined,
            efsVolumeConfiguration: undefined,
            fsxWindowsFileServerVolumeConfiguration: undefined,
            configuredAtLaunch: true,
          },
        ]);
      });

      it('coerces stringly-typed ConfiguredAtLaunch ("true"/"false") to real booleans', async () => {
        // CFn booleans can arrive as the strings "true" / "false" (e.g. via
        // Fn::Sub / parameter plumbing); the wire boundary must normalize.
        mockSend.mockResolvedValueOnce({
          taskDefinition: {
            taskDefinitionArn:
              'arn:aws:ecs:us-east-1:123456789012:task-definition/ebs-task:1',
          },
        });

        await provider.create('EbsTask', 'AWS::ECS::TaskDefinition', {
          Family: 'ebs-task',
          ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
          Volumes: [
            { Name: 'vol-a', ConfiguredAtLaunch: 'true' },
            { Name: 'vol-b', ConfiguredAtLaunch: 'false' },
          ],
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.volumes[0].configuredAtLaunch).toBe(true);
        expect(input.volumes[1].configuredAtLaunch).toBe(false);
      });

      it('omits configuredAtLaunch when ConfiguredAtLaunch is absent (omit-when-absent)', async () => {
        mockSend.mockResolvedValueOnce({
          taskDefinition: {
            taskDefinitionArn:
              'arn:aws:ecs:us-east-1:123456789012:task-definition/efs-task:1',
          },
        });

        await provider.create('EfsTask', 'AWS::ECS::TaskDefinition', {
          Family: 'efs-task',
          ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
          // CFn uses PascalCase `SourcePath` under `Host` (issue #815).
          Volumes: [{ Name: 'plain-vol', Host: { SourcePath: '/var/data' } }],
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.volumes[0].configuredAtLaunch).toBeUndefined();
        expect(input.volumes[0].host).toEqual({ sourcePath: '/var/data' });
      });

      it('preserves explicit ConfiguredAtLaunch=false (distinct from omit)', async () => {
        mockSend.mockResolvedValueOnce({
          taskDefinition: {
            taskDefinitionArn:
              'arn:aws:ecs:us-east-1:123456789012:task-definition/ebs-task:1',
          },
        });

        await provider.create('EbsTask', 'AWS::ECS::TaskDefinition', {
          Family: 'ebs-task',
          ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
          Volumes: [{ Name: 'vol-a', ConfiguredAtLaunch: false }],
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.volumes[0].configuredAtLaunch).toBe(false);
      });
    });

    describe('volume sub-configurations (issue #815)', () => {
      // Regression guard for issue #815: convertVolumes did not map
      // DockerVolumeConfiguration / FSxWindowsFileServerVolumeConfiguration
      // at all (silently dropped) and cast Host / EFSVolumeConfiguration
      // through raw (nested keys reached the SDK still PascalCase). Each
      // volume sub-block must run through the PascalCase->camelCase
      // conversion so the registered task definition is correct on AWS.
      const arnResp = {
        taskDefinition: {
          taskDefinitionArn:
            'arn:aws:ecs:us-east-1:123456789012:task-definition/vol-task:1',
        },
      };

      it('converts EFSVolumeConfiguration PascalCase keys to SDK camelCase', async () => {
        mockSend.mockResolvedValueOnce(arnResp);

        await provider.create('EfsTask', 'AWS::ECS::TaskDefinition', {
          Family: 'efs-task',
          ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
          Volumes: [
            {
              Name: 'efs-data',
              // CFn uses `FilesystemId` (lowercase s) and `IAM` (all caps)
              // under AuthorizationConfig — not a simple first-letter flip.
              EFSVolumeConfiguration: {
                FilesystemId: 'fs-01234567',
                RootDirectory: '/data',
                TransitEncryption: 'ENABLED',
                TransitEncryptionPort: 2049,
                AuthorizationConfig: {
                  AccessPointId: 'fsap-0123456789abcdef0',
                  IAM: 'ENABLED',
                },
              },
            },
          ],
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.volumes[0].efsVolumeConfiguration).toEqual({
          fileSystemId: 'fs-01234567',
          rootDirectory: '/data',
          transitEncryption: 'ENABLED',
          transitEncryptionPort: 2049,
          authorizationConfig: {
            accessPointId: 'fsap-0123456789abcdef0',
            iam: 'ENABLED',
          },
        });
        // The Docker/FSx/S3Files siblings are absent -> omitted.
        expect(input.volumes[0].dockerVolumeConfiguration).toBeUndefined();
        expect(input.volumes[0].fsxWindowsFileServerVolumeConfiguration).toBeUndefined();
        expect(input.volumes[0].s3filesVolumeConfiguration).toBeUndefined();
      });

      it('maps S3FilesVolumeConfiguration to the irregular SDK member s3filesVolumeConfiguration (issue #1373)', async () => {
        mockSend.mockResolvedValueOnce(arnResp);

        await provider.create('S3FilesTask', 'AWS::ECS::TaskDefinition', {
          Family: 's3files-task',
          ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
          Volumes: [
            {
              Name: 's3-data',
              // The SDK member is `s3filesVolumeConfiguration` (all-lowercase
              // `s3files` prefix) — NOT the mechanical first-letter flip
              // `s3FilesVolumeConfiguration`, which the SDK serializer would
              // silently drop (the nested-key critic catch).
              S3FilesVolumeConfiguration: {
                FileSystemArn: 'arn:aws:s3:us-east-1:123456789012:files/my-fs',
                AccessPointArn: 'arn:aws:s3:us-east-1:123456789012:files-access-point/my-ap',
                RootDirectory: '/',
                TransitEncryptionPort: 443,
              },
            },
          ],
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.volumes[0].s3filesVolumeConfiguration).toEqual({
          fileSystemArn: 'arn:aws:s3:us-east-1:123456789012:files/my-fs',
          accessPointArn: 'arn:aws:s3:us-east-1:123456789012:files-access-point/my-ap',
          rootDirectory: '/',
          transitEncryptionPort: 443,
        });
        expect(input.volumes[0].s3FilesVolumeConfiguration).toBeUndefined();
      });

      it('coerces a stringly-typed S3Files TransitEncryptionPort to a number', async () => {
        mockSend.mockResolvedValueOnce(arnResp);

        await provider.create('S3FilesTask', 'AWS::ECS::TaskDefinition', {
          Family: 's3files-task',
          ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
          Volumes: [
            {
              Name: 's3-data',
              S3FilesVolumeConfiguration: {
                FileSystemArn: 'arn:aws:s3:us-east-1:123456789012:files/my-fs',
                TransitEncryptionPort: '443',
              },
            },
          ],
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.volumes[0].s3filesVolumeConfiguration.transitEncryptionPort).toBe(443);
      });

      it('coerces a stringly-typed EFS TransitEncryptionPort to a number', async () => {
        mockSend.mockResolvedValueOnce(arnResp);

        await provider.create('EfsTask', 'AWS::ECS::TaskDefinition', {
          Family: 'efs-task',
          ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
          Volumes: [
            {
              Name: 'efs-data',
              EFSVolumeConfiguration: { FilesystemId: 'fs-01234567', TransitEncryptionPort: '2049' },
            },
          ],
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.volumes[0].efsVolumeConfiguration.transitEncryptionPort).toBe(2049);
      });

      it('converts DockerVolumeConfiguration PascalCase keys to SDK camelCase', async () => {
        mockSend.mockResolvedValueOnce(arnResp);

        await provider.create('DockerTask', 'AWS::ECS::TaskDefinition', {
          Family: 'docker-task',
          ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
          Volumes: [
            {
              Name: 'docker-vol',
              DockerVolumeConfiguration: {
                Scope: 'shared',
                Autoprovision: true,
                Driver: 'local',
                DriverOpts: { type: 'nfs' },
                Labels: { team: 'platform' },
              },
            },
          ],
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.volumes[0].dockerVolumeConfiguration).toEqual({
          scope: 'shared',
          autoprovision: true,
          driver: 'local',
          driverOpts: { type: 'nfs' },
          labels: { team: 'platform' },
        });
      });

      it('coerces a stringly-typed DockerVolumeConfiguration Autoprovision boolean', async () => {
        mockSend.mockResolvedValueOnce(arnResp);

        await provider.create('DockerTask', 'AWS::ECS::TaskDefinition', {
          Family: 'docker-task',
          ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
          Volumes: [
            { Name: 'docker-vol', DockerVolumeConfiguration: { Scope: 'shared', Autoprovision: 'true' } },
          ],
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.volumes[0].dockerVolumeConfiguration.autoprovision).toBe(true);
      });

      it('converts FSxWindowsFileServerVolumeConfiguration PascalCase keys to SDK camelCase', async () => {
        mockSend.mockResolvedValueOnce(arnResp);

        await provider.create('FsxTask', 'AWS::ECS::TaskDefinition', {
          Family: 'fsx-task',
          ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
          Volumes: [
            {
              Name: 'fsx-data',
              // CFn uses `FileSystemId` (capital S) here, unlike EFS's
              // `FilesystemId` (lowercase s).
              FSxWindowsFileServerVolumeConfiguration: {
                FileSystemId: 'fs-0abcdef0123456789',
                RootDirectory: '\\data',
                AuthorizationConfig: {
                  CredentialsParameter:
                    'arn:aws:secretsmanager:us-east-1:123456789012:secret:fsx-creds',
                  Domain: 'corp.example.com',
                },
              },
            },
          ],
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.volumes[0].fsxWindowsFileServerVolumeConfiguration).toEqual({
          fileSystemId: 'fs-0abcdef0123456789',
          rootDirectory: '\\data',
          authorizationConfig: {
            credentialsParameter:
              'arn:aws:secretsmanager:us-east-1:123456789012:secret:fsx-creds',
            domain: 'corp.example.com',
          },
        });
      });

      it('converts Host.SourcePath PascalCase key to SDK camelCase', async () => {
        mockSend.mockResolvedValueOnce(arnResp);

        await provider.create('HostTask', 'AWS::ECS::TaskDefinition', {
          Family: 'host-task',
          ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
          Volumes: [{ Name: 'host-vol', Host: { SourcePath: '/ecs/data' } }],
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.volumes[0].host).toEqual({ sourcePath: '/ecs/data' });
      });

      it('omits every volume sub-configuration when absent (omit-when-absent)', async () => {
        mockSend.mockResolvedValueOnce(arnResp);

        await provider.create('BareTask', 'AWS::ECS::TaskDefinition', {
          Family: 'bare-task',
          ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
          Volumes: [{ Name: 'bare-vol' }],
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.volumes[0].host).toBeUndefined();
        expect(input.volumes[0].dockerVolumeConfiguration).toBeUndefined();
        expect(input.volumes[0].efsVolumeConfiguration).toBeUndefined();
        expect(input.volumes[0].fsxWindowsFileServerVolumeConfiguration).toBeUndefined();
      });
    });

    describe('update', () => {
      it('rejects with ResourceUpdateNotSupportedError; revisions are immutable', async () => {
        // TaskDefinition revisions are immutable: every property change
        // creates a new revision via RegisterTaskDefinition, and the new
        // ARN diverges from cdkd state's physicalId. Routing through
        // `cdkd drift --revert` would silently swap state's physicalId
        // for a freshly-registered revision and deregister the previous
        // one. The deploy code path uses Replace (CREATE→DELETE) for
        // property changes; `update()` itself must reject loudly.
        await expect(
          provider.update(
            'MyTask',
            'arn:aws:ecs:us-east-1:123456789012:task-definition/my-task:1',
            'AWS::ECS::TaskDefinition',
            {
              Family: 'my-task',
              ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
              Cpu: '512',
              Memory: '1024',
            },
            {
              Family: 'my-task',
              ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
              Cpu: '256',
              Memory: '512',
            }
          )
        ).rejects.toMatchObject({ name: 'ResourceUpdateNotSupportedError' });

        // No spurious AWS calls — error fires before any send().
        expect(mockSend).not.toHaveBeenCalled();
      });

      // Issue #5392: Tags is the one updatable property (schema
      // `tagUpdatable`); CloudFormation tags the same revision in place.
      const TD_ARN = 'arn:aws:ecs:us-east-1:123456789012:task-definition/my-task:3';
      const BASE = {
        Family: 'my-task',
        ContainerDefinitions: [{ Name: 'web', Image: 'nginx:latest' }],
      };

      it('tags the same revision in place when only Tags changed (#5392)', async () => {
        mockSend.mockResolvedValueOnce({}).mockResolvedValueOnce({});

        const result = await provider.update(
          'MyTask',
          TD_ARN,
          'AWS::ECS::TaskDefinition',
          {
            ...BASE,
            Tags: [
              { Key: 'keep', Value: 'v2' },
              { Key: 'added', Value: 'a' },
            ],
          },
          {
            ...BASE,
            Tags: [
              { Key: 'keep', Value: 'v1' },
              { Key: 'gone', Value: 'g' },
            ],
          }
        );

        expect(result).toEqual({
          physicalId: TD_ARN,
          wasReplaced: false,
          attributes: { TaskDefinitionArn: TD_ARN },
        });
        const sent = mockSend.mock.calls.map((c) => [c[0].constructor.name, c[0].input]);
        expect(sent).toEqual([
          ['UntagResourceCommand', { resourceArn: TD_ARN, tagKeys: ['gone'] }],
          [
            'TagResourceCommand',
            {
              resourceArn: TD_ARN,
              tags: [
                { key: 'keep', value: 'v2' },
                { key: 'added', value: 'a' },
              ],
            },
          ],
        ]);
      });

      it('untags every key when Tags is removed (#5392)', async () => {
        mockSend.mockResolvedValueOnce({});

        await provider.update('MyTask', TD_ARN, 'AWS::ECS::TaskDefinition', BASE, {
          ...BASE,
          Tags: [{ Key: 'gone', Value: 'g' }],
        });

        const sent = mockSend.mock.calls.map((c) => [c[0].constructor.name, c[0].input]);
        expect(sent).toEqual([
          ['UntagResourceCommand', { resourceArn: TD_ARN, tagKeys: ['gone'] }],
        ]);
      });

      it('still refuses a Tags change made beside another property (#5392)', async () => {
        await expect(
          provider.update(
            'MyTask',
            TD_ARN,
            'AWS::ECS::TaskDefinition',
            { ...BASE, Cpu: '512', Tags: [{ Key: 'k', Value: 'v2' }] },
            { ...BASE, Tags: [{ Key: 'k', Value: 'v1' }] }
          )
        ).rejects.toMatchObject({ name: 'ResourceUpdateNotSupportedError' });
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('refuses the removal of a non-Tags key beside a Tags change (#5392)', async () => {
        await expect(
          provider.update(
            'MyTask',
            TD_ARN,
            'AWS::ECS::TaskDefinition',
            { ...BASE, Tags: [{ Key: 'k', Value: 'v2' }] },
            { ...BASE, Cpu: '256', Tags: [{ Key: 'k', Value: 'v1' }] }
          )
        ).rejects.toMatchObject({ name: 'ResourceUpdateNotSupportedError' });
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('wraps a TagResource failure as a ProvisioningError, masking a secret-derived family (#5392)', async () => {
        // Below the masker's substring floor: only the family needle the provider
        // derives from the secret-derived Family masks it in the ARN echo.
        const family = 'qx';
        const arn = `arn:aws:ecs:us-east-1:123456789012:task-definition/${family}:3`;
        mockSend.mockRejectedValueOnce(
          Object.assign(new Error(`User is not authorized to perform ecs:TagResource on ${arn}`), {
            name: 'AccessDeniedException',
          })
        );
        const maskSecrets = createSecretMasker(
          new Map([[family, '{{resolve:secretsmanager:family}}']])
        );

        const err = await provider
          .update(
            'MyTask',
            arn,
            'AWS::ECS::TaskDefinition',
            { ...BASE, Family: family, Tags: [{ Key: 'k', Value: 'v' }] },
            { ...BASE, Family: family },
            { maskSecrets }
          )
          .then(
            () => undefined,
            (e: unknown) => e
          );

        expect(err).toBeInstanceOf(ProvisioningError);
        const message = (err as Error).message;
        expect(message).toMatch(/^Failed to update ECS task definition MyTask: /);
        expect(message).toContain('ecs:TagResource');
        expect(message).toContain(SECRET_MASK);
        expect(message).not.toContain(`task-definition/${family}:`);
      });
    });

    describe('delete', () => {
      it('should deregister task definition', async () => {
        mockSend.mockResolvedValueOnce({});

        await provider.delete(
          'MyTask',
          'arn:aws:ecs:us-east-1:123456789012:task-definition/my-task:1',
          'AWS::ECS::TaskDefinition'
        );

        expect(mockSend).toHaveBeenCalledTimes(1);

        const deregisterCall = mockSend.mock.calls[0][0];
        expect(deregisterCall.constructor.name).toBe('DeregisterTaskDefinitionCommand');
        expect(deregisterCall.input.taskDefinition).toBe(
          'arn:aws:ecs:us-east-1:123456789012:task-definition/my-task:1'
        );
      });

      it('should handle not-found error for idempotent delete', async () => {
        const error = new Error('Task definition not found');
        error.name = 'ClientException';
        mockSend.mockRejectedValueOnce(error);

        await provider.delete(
          'MyTask',
          'arn:aws:ecs:us-east-1:123456789012:task-definition/my-task:1',
          'AWS::ECS::TaskDefinition'
        );

        expect(mockSend).toHaveBeenCalledTimes(1);
      });
    });
  });

  // ─── AWS::ECS::Service ──────────────────────────────────────────

  describe('AWS::ECS::Service', () => {
    describe('create', () => {
      it('should create service and return ARN', async () => {
        mockSend.mockResolvedValueOnce({
          service: {
            serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            serviceName: 'my-service',
          },
        });

        const result = await provider.create('MyService', 'AWS::ECS::Service', {
          Cluster: 'my-cluster',
          ServiceName: 'my-service',
          TaskDefinition: 'arn:aws:ecs:us-east-1:123456789012:task-definition/my-task:1',
          DesiredCount: 2,
          LaunchType: 'FARGATE',
          NetworkConfiguration: {
            AwsvpcConfiguration: {
              Subnets: ['subnet-123', 'subnet-456'],
              SecurityGroups: ['sg-789'],
              AssignPublicIp: 'ENABLED',
            },
          },
        });

        expect(result.physicalId).toBe(
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service'
        );
        expect(result.attributes).toEqual({
          ServiceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          Name: 'my-service',
        });
        expect(mockSend).toHaveBeenCalledTimes(1);

        const createCall = mockSend.mock.calls[0][0];
        expect(createCall.constructor.name).toBe('CreateServiceCommand');
        expect(createCall.input.cluster).toBe('my-cluster');
        expect(createCall.input.serviceName).toBe('my-service');
        expect(createCall.input.desiredCount).toBe(2);
        expect(createCall.input.launchType).toBe('FARGATE');
      });

      it('should throw ProvisioningError on failure', async () => {
        mockSend.mockRejectedValueOnce(new Error('Access Denied'));

        await expect(
          provider.create('MyService', 'AWS::ECS::Service', {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            TaskDefinition: 'arn:aws:ecs:us-east-1:123456789012:task-definition/my-task:1',
          })
        ).rejects.toThrow('Failed to create ECS service MyService');
      });

      // --- issue #1165: CFn PascalCase nested-object -> SDK camelCase ---------
      // These five fields were previously passed RAW (PascalCase) into the SDK's
      // camelCase input slots, so the SDK read absent keys and silently dropped
      // the whole value on create. Every test feeds the CFn PascalCase shape and
      // asserts the SDK command receives camelCase.
      it('should convert DeploymentConfiguration PascalCase -> camelCase on create (issue #1165)', async () => {
        mockSend.mockResolvedValueOnce({
          service: {
            serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            serviceName: 'my-service',
          },
        });

        await provider.create('MyService', 'AWS::ECS::Service', {
          Cluster: 'my-cluster',
          ServiceName: 'my-service',
          DeploymentConfiguration: {
            MaximumPercent: 250,
            MinimumHealthyPercent: 50,
            DeploymentCircuitBreaker: { Enable: true, Rollback: true },
            Alarms: { AlarmNames: ['alarm-a', 'alarm-b'], Enable: true, Rollback: false },
          },
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.deploymentConfiguration).toEqual({
          maximumPercent: 250,
          minimumHealthyPercent: 50,
          deploymentCircuitBreaker: { enable: true, rollback: true },
          alarms: { alarmNames: ['alarm-a', 'alarm-b'], enable: true, rollback: false },
        });
      });

      it('should preserve DeploymentConfiguration LifecycleHooks HookDetails verbatim (issue #1165)', async () => {
        mockSend.mockResolvedValueOnce({
          service: {
            serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            serviceName: 'my-service',
          },
        });

        await provider.create('MyService', 'AWS::ECS::Service', {
          Cluster: 'my-cluster',
          ServiceName: 'my-service',
          DeploymentConfiguration: {
            Strategy: 'BLUE_GREEN',
            BakeTimeInMinutes: 5,
            LifecycleHooks: [
              {
                HookTargetArn: 'arn:aws:lambda:us-east-1:123456789012:function:hook',
                RoleArn: 'arn:aws:iam::123456789012:role/hook-role',
                LifecycleStages: ['POST_TEST_TRAFFIC_SHIFT'],
                // Free-form document: inner keys are user data, not CFn props,
                // so they must reach the SDK byte-identical (NOT case-flipped).
                HookDetails: { CustomKey: 'CustomValue', Nested: { KeepMe: 1 } },
              },
            ],
          },
        });

        const dc = mockSend.mock.calls[0][0].input.deploymentConfiguration;
        expect(dc.strategy).toBe('BLUE_GREEN');
        expect(dc.bakeTimeInMinutes).toBe(5);
        expect(dc.lifecycleHooks).toEqual([
          {
            hookTargetArn: 'arn:aws:lambda:us-east-1:123456789012:function:hook',
            roleArn: 'arn:aws:iam::123456789012:role/hook-role',
            lifecycleStages: ['POST_TEST_TRAFFIC_SHIFT'],
            hookDetails: { CustomKey: 'CustomValue', Nested: { KeepMe: 1 } },
          },
        ]);
      });

      it('should convert CapacityProviderStrategy / PlacementConstraints / PlacementStrategies / ServiceRegistries PascalCase -> camelCase on create (issue #1165)', async () => {
        mockSend.mockResolvedValueOnce({
          service: {
            serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            serviceName: 'my-service',
          },
        });

        await provider.create('MyService', 'AWS::ECS::Service', {
          Cluster: 'my-cluster',
          ServiceName: 'my-service',
          CapacityProviderStrategy: [{ CapacityProvider: 'FARGATE_SPOT', Weight: 2, Base: 1 }],
          PlacementConstraints: [{ Type: 'memberOf', Expression: 'attribute:ecs.instance-type =~ t2.*' }],
          PlacementStrategies: [{ Type: 'spread', Field: 'attribute:ecs.availability-zone' }],
          ServiceRegistries: [
            {
              RegistryArn: 'arn:aws:servicediscovery:us-east-1:123456789012:service/srv-abc',
              Port: 8080,
              ContainerName: 'web',
              ContainerPort: 8080,
            },
          ],
        });

        const input = mockSend.mock.calls[0][0].input;
        expect(input.capacityProviderStrategy).toEqual([
          { capacityProvider: 'FARGATE_SPOT', weight: 2, base: 1 },
        ]);
        expect(input.placementConstraints).toEqual([
          { type: 'memberOf', expression: 'attribute:ecs.instance-type =~ t2.*' },
        ]);
        expect(input.placementStrategy).toEqual([
          { type: 'spread', field: 'attribute:ecs.availability-zone' },
        ]);
        expect(input.serviceRegistries).toEqual([
          {
            registryArn: 'arn:aws:servicediscovery:us-east-1:123456789012:service/srv-abc',
            port: 8080,
            containerName: 'web',
            containerPort: 8080,
          },
        ]);
      });
    });

    describe('update', () => {
      it('should update service with task definition and desired count', async () => {
        mockSend.mockResolvedValueOnce({
          service: {
            serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            serviceName: 'my-service',
          },
        });

        const result = await provider.update(
          'MyService',
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          'AWS::ECS::Service',
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            TaskDefinition: 'arn:aws:ecs:us-east-1:123456789012:task-definition/my-task:2',
            DesiredCount: 4,
          },
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            TaskDefinition: 'arn:aws:ecs:us-east-1:123456789012:task-definition/my-task:1',
            DesiredCount: 2,
          }
        );

        expect(result.physicalId).toBe(
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service'
        );
        expect(result.wasReplaced).toBe(false);
        expect(mockSend).toHaveBeenCalledTimes(1);

        const updateCall = mockSend.mock.calls[0][0];
        expect(updateCall.constructor.name).toBe('UpdateServiceCommand');
        expect(updateCall.input.taskDefinition).toBe(
          'arn:aws:ecs:us-east-1:123456789012:task-definition/my-task:2'
        );
        expect(updateCall.input.desiredCount).toBe(4);
      });

      it('should map EnableECSManagedTags and PropagateTags into UpdateService (issue #975)', async () => {
        mockSend.mockResolvedValueOnce({
          service: {
            serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            serviceName: 'my-service',
          },
        });

        await provider.update(
          'MyService',
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          'AWS::ECS::Service',
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            EnableECSManagedTags: true,
            PropagateTags: 'TASK_DEFINITION',
          },
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            EnableECSManagedTags: false,
          }
        );

        const updateCall = mockSend.mock.calls[0][0];
        expect(updateCall.constructor.name).toBe('UpdateServiceCommand');
        expect(updateCall.input.enableECSManagedTags).toBe(true);
        expect(updateCall.input.propagateTags).toBe('TASK_DEFINITION');
      });

      it('should map changed LoadBalancers into UpdateService for the ECS controller (issue #975)', async () => {
        mockSend.mockResolvedValueOnce({
          service: {
            serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            serviceName: 'my-service',
          },
        });

        await provider.update(
          'MyService',
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          'AWS::ECS::Service',
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            LoadBalancers: [
              {
                TargetGroupArn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/tg/abc',
                ContainerName: 'web',
                ContainerPort: 8080,
              },
            ],
          },
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
          }
        );

        const updateCall = mockSend.mock.calls[0][0];
        expect(updateCall.constructor.name).toBe('UpdateServiceCommand');
        expect(updateCall.input.loadBalancers).toEqual([
          {
            targetGroupArn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/tg/abc',
            containerName: 'web',
            containerPort: 8080,
            loadBalancerName: undefined,
          },
        ]);
      });

      it('forwards LoadBalancers[].AdvancedConfiguration (blue/green) onto CreateService (issue #1473)', async () => {
        mockSend.mockResolvedValueOnce({
          service: {
            serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            serviceName: 'my-service',
          },
        });

        await provider.create('MyService', 'AWS::ECS::Service', {
          Cluster: 'my-cluster',
          ServiceName: 'my-service',
          TaskDefinition: 'arn:aws:ecs:us-east-1:123456789012:task-definition/my-task:1',
          LoadBalancers: [
            {
              TargetGroupArn:
                'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/blue/abc',
              ContainerName: 'web',
              ContainerPort: 8080,
              AdvancedConfiguration: {
                AlternateTargetGroupArn:
                  'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/green/def',
                ProductionListenerRule:
                  'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener-rule/app/lb/1/2/3',
                TestListenerRule:
                  'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener-rule/app/lb/1/2/4',
                RoleArn: 'arn:aws:iam::123456789012:role/ecs-bluegreen',
              },
            },
          ],
        });

        const createCall = mockSend.mock.calls[0][0];
        expect(createCall.constructor.name).toBe('CreateServiceCommand');
        expect(createCall.input.loadBalancers[0].advancedConfiguration).toEqual({
          alternateTargetGroupArn:
            'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/green/def',
          productionListenerRule:
            'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener-rule/app/lb/1/2/3',
          testListenerRule:
            'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener-rule/app/lb/1/2/4',
          roleArn: 'arn:aws:iam::123456789012:role/ecs-bluegreen',
        });
      });

      it('forwards LoadBalancers[].AdvancedConfiguration onto UpdateService when LoadBalancers changed (issue #1473)', async () => {
        mockSend.mockResolvedValueOnce({
          service: {
            serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            serviceName: 'my-service',
          },
        });

        await provider.update(
          'MyService',
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          'AWS::ECS::Service',
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            LoadBalancers: [
              {
                TargetGroupArn:
                  'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/blue/abc',
                ContainerName: 'web',
                ContainerPort: 8080,
                AdvancedConfiguration: {
                  AlternateTargetGroupArn:
                    'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/green/def',
                },
              },
            ],
          },
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
          }
        );

        const updateCall = mockSend.mock.calls[0][0];
        expect(updateCall.constructor.name).toBe('UpdateServiceCommand');
        expect(updateCall.input.loadBalancers[0].advancedConfiguration).toEqual({
          alternateTargetGroupArn:
            'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/green/def',
        });
      });

      it('keeps LoadBalancers attached on a template removal, as CloudFormation does (go-to-k/cdkd#7538)', async () => {
        mockSend.mockResolvedValueOnce({
          service: {
            serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            serviceName: 'my-service',
          },
        });

        await provider.update(
          'MyService',
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          'AWS::ECS::Service',
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
          },
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            LoadBalancers: [
              {
                TargetGroupArn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/tg/abc',
                ContainerName: 'web',
                ContainerPort: 8080,
              },
            ],
          }
        );

        const updateCall = mockSend.mock.calls[0][0];
        expect(updateCall.input.loadBalancers).toBeUndefined();
      });

      it('maps changed ServiceRegistries and keeps removed ones for the ECS controller (issues #975, go-to-k/cdkd#7538)', async () => {
        // Changed: pass through
        mockSend.mockResolvedValueOnce({
          service: {
            serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            serviceName: 'my-service',
          },
        });

        await provider.update(
          'MyService',
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          'AWS::ECS::Service',
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            // CFn PascalCase input — must reach the SDK as camelCase (issue #1165).
            ServiceRegistries: [
              {
                RegistryArn: 'arn:aws:servicediscovery:us-east-1:123456789012:service/srv-abc',
                ContainerName: 'web',
                ContainerPort: 8080,
              },
            ],
          },
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
          }
        );

        expect(mockSend.mock.calls[0][0].input.serviceRegistries).toEqual([
          {
            registryArn: 'arn:aws:servicediscovery:us-east-1:123456789012:service/srv-abc',
            containerName: 'web',
            containerPort: 8080,
          },
        ]);

        // Removed: kept attached, nothing sent (go-to-k/cdkd#7538)
        mockSend.mockResolvedValueOnce({
          service: {
            serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            serviceName: 'my-service',
          },
        });

        await provider.update(
          'MyService',
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          'AWS::ECS::Service',
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
          },
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            ServiceRegistries: [
              { RegistryArn: 'arn:aws:servicediscovery:us-east-1:123456789012:service/srv-abc' },
            ],
          }
        );

        expect(mockSend.mock.calls[1][0].input.serviceRegistries).toBeUndefined();
      });

      it('should THROW on a LoadBalancers / ServiceRegistries change under a non-ECS controller instead of silently dropping (issue #975)', async () => {
        // AWS applies LB/SR changes under CODE_DEPLOY via a new CodeDeploy
        // deployment, NOT UpdateService — cdkd cannot honor them, so it must
        // fail loudly rather than report success + poison state (the silent-
        // drop class this PR fixes).
        await expect(
          provider.update(
            'MyService',
            'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            'AWS::ECS::Service',
            {
              Cluster: 'my-cluster',
              ServiceName: 'my-service',
              DeploymentController: { Type: 'CODE_DEPLOY' },
              PropagateTags: 'SERVICE',
              LoadBalancers: [
                {
                  TargetGroupArn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/tg/new',
                  ContainerName: 'web',
                  ContainerPort: 8080,
                },
              ],
              ServiceRegistries: [
                { RegistryArn: 'arn:aws:servicediscovery:us-east-1:123456789012:service/srv-new' },
              ],
            },
            {
              Cluster: 'my-cluster',
              ServiceName: 'my-service',
              DeploymentController: { Type: 'CODE_DEPLOY' },
            }
          )
        ).rejects.toThrow(/non-ECS controller|CODE_DEPLOY/);
        // The UpdateService call must never have been issued.
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('should still update propagateTags under a non-ECS controller when LB/SR are unchanged (issue #975)', async () => {
        mockSend.mockResolvedValueOnce({
          service: {
            serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            serviceName: 'my-service',
          },
        });

        const lb = [
          {
            TargetGroupArn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/tg/same',
            ContainerName: 'web',
            ContainerPort: 8080,
          },
        ];
        await provider.update(
          'MyService',
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          'AWS::ECS::Service',
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            DeploymentController: { Type: 'CODE_DEPLOY' },
            PropagateTags: 'SERVICE',
            LoadBalancers: lb,
          },
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            DeploymentController: { Type: 'CODE_DEPLOY' },
            PropagateTags: 'NONE',
            LoadBalancers: lb,
          }
        );

        const updateCall = mockSend.mock.calls[0][0];
        // enableECSManagedTags / propagateTags are accepted under all controllers;
        // unchanged LB/SR are omitted (no CodeDeploy-only path triggered).
        expect(updateCall.input.propagateTags).toBe('SERVICE');
        expect(updateCall.input.loadBalancers).toBeUndefined();
        expect(updateCall.input.serviceRegistries).toBeUndefined();
      });

      it('should not send unchanged LoadBalancers / ServiceRegistries (no-drift stays mutation-free)', async () => {
        mockSend.mockResolvedValueOnce({
          service: {
            serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            serviceName: 'my-service',
          },
        });

        const lbs = [
          {
            TargetGroupArn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/tg/abc',
            ContainerName: 'web',
            ContainerPort: 8080,
          },
        ];

        await provider.update(
          'MyService',
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          'AWS::ECS::Service',
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            DesiredCount: 4,
            LoadBalancers: lbs,
          },
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            DesiredCount: 2,
            LoadBalancers: lbs,
          }
        );

        const updateCall = mockSend.mock.calls[0][0];
        expect(updateCall.input.desiredCount).toBe(4);
        expect(updateCall.input.loadBalancers).toBeUndefined();
        expect(updateCall.input.serviceRegistries).toBeUndefined();
      });

      // --- issue #5004: CloudFormation KEEPS these on removal ----------------
      // A real CloudFormation A/B showed a removed CapacityProviderStrategy /
      // PlacementConstraints / PlacementStrategies / PlatformVersion /
      // HealthCheckGracePeriodSeconds / EnableECSManagedTags / PropagateTags /
      // EnableExecuteCommand keeps its live value, so cdkd sends NOTHING for
      // them (UpdateService treats an absent member as unchanged).
      describe('removal keeps the live value (issue #5004)', () => {
        const arn = 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service';
        const okResponse = { service: { serviceArn: arn, serviceName: 'my-service' } };

        it('sends no reset for removed fields CloudFormation keeps', async () => {
          mockSend.mockResolvedValueOnce(okResponse);

          await provider.update('MyService', arn, 'AWS::ECS::Service', {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
          }, {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            PlatformVersion: '1.4.0',
            HealthCheckGracePeriodSeconds: 30,
            PropagateTags: 'TASK_DEFINITION',
            EnableECSManagedTags: true,
            EnableExecuteCommand: true,
            CapacityProviderStrategy: [{ CapacityProvider: 'FARGATE', Weight: 1 }],
            PlacementConstraints: [{ Type: 'distinctInstance' }],
            PlacementStrategies: [{ Type: 'spread', Field: 'attribute:ecs.availability-zone' }],
          });

          const input = mockSend.mock.calls[0][0].input;
          expect(input.platformVersion).toBeUndefined();
          expect(input.healthCheckGracePeriodSeconds).toBeUndefined();
          expect(input.propagateTags).toBeUndefined();
          expect(input.enableECSManagedTags).toBeUndefined();
          expect(input.enableExecuteCommand).toBeUndefined();
          expect(input.capacityProviderStrategy).toBeUndefined();
          expect(input.placementConstraints).toBeUndefined();
          expect(input.placementStrategy).toBeUndefined();
        });

        it('leaves a never-present field absent (no spurious reset value)', async () => {
          mockSend.mockResolvedValueOnce(okResponse);

          await provider.update('MyService', arn, 'AWS::ECS::Service', {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            DesiredCount: 3,
          }, {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            DesiredCount: 1,
          });

          const input = mockSend.mock.calls[0][0].input;
          expect(input.platformVersion).toBeUndefined();
          expect(input.healthCheckGracePeriodSeconds).toBeUndefined();
          expect(input.propagateTags).toBeUndefined();
          expect(input.enableECSManagedTags).toBeUndefined();
          expect(input.enableExecuteCommand).toBeUndefined();
          expect(input.capacityProviderStrategy).toBeUndefined();
          expect(input.placementConstraints).toBeUndefined();
          expect(input.placementStrategy).toBeUndefined();
          expect(input.deploymentConfiguration).toBeUndefined();
        });

        it('passes kept/changed fields through unchanged (no reset when present)', async () => {
          mockSend.mockResolvedValueOnce(okResponse);

          await provider.update('MyService', arn, 'AWS::ECS::Service', {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            PlatformVersion: '1.4.0',
            HealthCheckGracePeriodSeconds: 45,
            PropagateTags: 'SERVICE',
            EnableECSManagedTags: true,
            PlacementConstraints: [{ Type: 'distinctInstance' }],
          }, {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            PlatformVersion: '1.3.0',
            HealthCheckGracePeriodSeconds: 30,
            PropagateTags: 'TASK_DEFINITION',
            EnableECSManagedTags: false,
          });

          const input = mockSend.mock.calls[0][0].input;
          expect(input.platformVersion).toBe('1.4.0');
          expect(input.healthCheckGracePeriodSeconds).toBe(45);
          expect(input.propagateTags).toBe('SERVICE');
          expect(input.enableECSManagedTags).toBe(true);
          expect(input.placementConstraints).toEqual([{ type: 'distinctInstance' }]);
        });
      });

      // --- issue #1165: nested-object casing on the update SET path ----------
      it('should convert DeploymentConfiguration + CapacityProviderStrategy PascalCase -> camelCase on update (issue #1165)', async () => {
        const arn = 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service';
        mockSend.mockResolvedValueOnce({ service: { serviceArn: arn, serviceName: 'my-service' } });

        await provider.update(
          'MyService',
          arn,
          'AWS::ECS::Service',
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            DeploymentConfiguration: {
              MaximumPercent: 150,
              MinimumHealthyPercent: 75,
              DeploymentCircuitBreaker: { Enable: true, Rollback: false },
            },
            CapacityProviderStrategy: [{ CapacityProvider: 'FARGATE', Weight: 1, Base: 2 }],
            PlacementConstraints: [{ Type: 'memberOf', Expression: 'attribute:ecs.os-type == linux' }],
            PlacementStrategies: [{ Type: 'binpack', Field: 'memory' }],
          },
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            DeploymentConfiguration: { MaximumPercent: 200 },
          }
        );

        const input = mockSend.mock.calls[0][0].input;
        expect(input.deploymentConfiguration).toEqual({
          maximumPercent: 150,
          minimumHealthyPercent: 75,
          deploymentCircuitBreaker: { enable: true, rollback: false },
        });
        expect(input.capacityProviderStrategy).toEqual([
          { capacityProvider: 'FARGATE', weight: 1, base: 2 },
        ]);
        expect(input.placementConstraints).toEqual([
          { type: 'memberOf', expression: 'attribute:ecs.os-type == linux' },
        ]);
        expect(input.placementStrategy).toEqual([{ type: 'binpack', field: 'memory' }]);
      });

      it('should throw on immutable ServiceName change', async () => {
        await expect(
          provider.update(
            'MyService',
            'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            'AWS::ECS::Service',
            {
              Cluster: 'my-cluster',
              ServiceName: 'new-service-name',
            },
            {
              Cluster: 'my-cluster',
              ServiceName: 'my-service',
            }
          )
        ).rejects.toThrow('Cannot update ServiceName');
      });

      // Issue #5392: UpdateService has no launchType member. CloudFormation
      // replaces on a changed LaunchType, so update() refuses one before any
      // call. An ADD is replaced by the deploy diff before update(); one that
      // reaches here is a rollback restoring the value a removal left live.
      it('refuses an added LaunchType under cdkd drift --revert (an AWS readback without one, #5392)', async () => {
        // A service moved to a capacity provider strategy out of band reads
        // back with no LaunchType; restoring it needs a replacement.
        await expect(
          provider.update(
            'MyService',
            'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            'AWS::ECS::Service',
            { Cluster: 'my-cluster', ServiceName: 'my-service', LaunchType: 'FARGATE' },
            { Cluster: 'my-cluster', ServiceName: 'my-service' },
            { desiredFromAwsReadback: true }
          )
        ).rejects.toMatchObject({
          name: 'ResourceUpdateNotSupportedError',
          message: expect.stringContaining(
            'drift --revert cannot restore it. Destroy + redeploy the stack to restore it, or run cdkd drift --accept to keep the live value'
          ),
        });
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('refuses a changed LaunchType before any AWS call (#5392)', async () => {
        await expect(
          provider.update(
            'MyService',
            'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            'AWS::ECS::Service',
            { Cluster: 'my-cluster', ServiceName: 'my-service', LaunchType: 'EXTERNAL' },
            { Cluster: 'my-cluster', ServiceName: 'my-service', LaunchType: 'EC2' }
          )
        ).rejects.toMatchObject({
          name: 'ResourceUpdateNotSupportedError',
          message: expect.stringContaining('Re-deploy with cdkd deploy --replace'),
        });
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('lets an added LaunchType through without sending launchType when not a drift revert (#5392)', async () => {
        mockSend.mockResolvedValueOnce({
          service: {
            serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            serviceName: 'my-service',
          },
        });

        await provider.update(
          'MyService',
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          'AWS::ECS::Service',
          { Cluster: 'my-cluster', ServiceName: 'my-service', LaunchType: 'EC2', DesiredCount: 1 },
          { Cluster: 'my-cluster', ServiceName: 'my-service', DesiredCount: 2 }
        );

        const updates = mockSend.mock.calls.filter(
          (c) => c[0].constructor.name === 'UpdateServiceCommand'
        );
        expect(updates).toHaveLength(1);
        expect(updates[0]![0].input).not.toHaveProperty('launchType');
        expect(updates[0]![0].input.desiredCount).toBe(1);
      });

      it('keeps the live LaunchType on a removal, sending no launchType (#5392)', async () => {
        mockSend.mockResolvedValueOnce({
          service: {
            serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
            serviceName: 'my-service',
          },
        });

        await provider.update(
          'MyService',
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          'AWS::ECS::Service',
          { Cluster: 'my-cluster', ServiceName: 'my-service' },
          { Cluster: 'my-cluster', ServiceName: 'my-service', LaunchType: 'EXTERNAL' }
        );

        const updates = mockSend.mock.calls.filter(
          (c) => c[0].constructor.name === 'UpdateServiceCommand'
        );
        expect(updates).toHaveLength(1);
        expect(updates[0]![0].input).not.toHaveProperty('launchType');
      });
    });

    describe('delete', () => {
      it('should scale down to 0 then delete with force', async () => {
        // UpdateService (scale down to 0)
        mockSend.mockResolvedValueOnce({});
        // DeleteService (force)
        mockSend.mockResolvedValueOnce({});
        // DescribeServices: already INACTIVE (go-to-k/cdkd#5664 wait)
        mockSend.mockResolvedValueOnce({ services: [{ status: 'INACTIVE' }] });

        await provider.delete(
          'MyService',
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          'AWS::ECS::Service',
          { Cluster: 'my-cluster' }
        );

        expect(mockSend).toHaveBeenCalledTimes(3);

        const updateCall = mockSend.mock.calls[0][0];
        expect(updateCall.constructor.name).toBe('UpdateServiceCommand');
        expect(updateCall.input.desiredCount).toBe(0);
        expect(updateCall.input.cluster).toBe('my-cluster');

        const deleteCall = mockSend.mock.calls[1][0];
        expect(deleteCall.constructor.name).toBe('DeleteServiceCommand');
        expect(deleteCall.input.force).toBe(true);
        expect(deleteCall.input.cluster).toBe('my-cluster');
      });

      it('should handle ServiceNotFoundException during scale down', async () => {
        const error = new Error('Service not found');
        error.name = 'ServiceNotFoundException';
        mockSend.mockRejectedValueOnce(error);

        await provider.delete(
          'MyService',
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          'AWS::ECS::Service',
          { Cluster: 'my-cluster' }
        );

        // Only scale down attempted, no delete call
        expect(mockSend).toHaveBeenCalledTimes(1);
      });
    });

    describe('getAttribute', () => {
      it('scopes DescribeServices to the cluster derived from the service ARN (issue #1170)', async () => {
        // Without the cluster, DescribeServices defaults to the `default`
        // cluster and a Service in a named cluster comes back MISSING. The
        // cluster is derived from the long-format service ARN.
        mockSend.mockResolvedValueOnce({
          services: [
            {
              serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
              serviceName: 'my-service',
            },
          ],
        });

        const arn = await provider.getAttribute(
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          'AWS::ECS::Service',
          'ServiceArn'
        );

        const call = mockSend.mock.calls[0][0];
        expect(call.constructor.name).toBe('DescribeServicesCommand');
        expect(call.input.cluster).toBe('my-cluster');
        expect(call.input.services).toEqual([
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
        ]);
        expect(arn).toBe('arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service');
      });
    });
  });

  // ─── Unsupported resource type ──────────────────────────────────

  describe('unsupported resource type', () => {
    it('should throw on create with unsupported resource type', async () => {
      await expect(
        provider.create('MyResource', 'AWS::ECS::Unknown', {})
      ).rejects.toThrow('Unsupported resource type: AWS::ECS::Unknown');
    });

    it('should throw on update with unsupported resource type', async () => {
      await expect(
        provider.update('MyResource', 'phys-id', 'AWS::ECS::Unknown', {}, {})
      ).rejects.toThrow('Unsupported resource type: AWS::ECS::Unknown');
    });
  });
  // The `??`-shaped sibling of the #1471 / #1490 `||` defaulting class
  // (issue #1493). `DeploymentController` is INDEXED, so a string container
  // yielded `undefined` and the fallback claimed the ECS rolling-update
  // controller — under which cdkd then sends deployment parameters AWS
  // rejects for a CODE_DEPLOY / EXTERNAL service.
  describe('malformed DeploymentController (issue #1493)', () => {
    it('refuses an UNRESOLVED INTRINSIC container instead of assuming the ECS controller', async () => {
      // Issue #3032. A string fails the SHAPE test; an intrinsic PASSES it, so
      // the case below cannot reach this arm. The refusal is the same
      // deliberate decision (#1493) -- the `'ECS'` fallback silently picks a
      // controller -- and a review round proposed downgrading it to a warning.
      await expect(
        provider.update(
          'MyService',
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          'AWS::ECS::Service',
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            DesiredCount: 2,
            DeploymentController: { Ref: 'ControllerParam' },
          },
          { Cluster: 'my-cluster', ServiceName: 'my-service', DesiredCount: 1 }
        )
      ).rejects.toThrow(
        /AWS::ECS::Service DeploymentController must be an object \(got an unresolved Ref intrinsic/
      );
    });

    it('refuses a string container instead of assuming the ECS controller', async () => {
      await expect(
        provider.update(
          'MyService',
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          'AWS::ECS::Service',
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            DesiredCount: 2,
            DeploymentController: 'CODE_DEPLOY',
          },
          { Cluster: 'my-cluster', ServiceName: 'my-service', DesiredCount: 1 }
        )
      ).rejects.toThrow(
        /AWS::ECS::Service DeploymentController must be an object \(got a string\)/
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('still defaults to ECS when the container is ABSENT', async () => {
      mockSend.mockResolvedValueOnce({
        service: {
          serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          serviceName: 'my-service',
        },
      });

      // Asserted on `loadBalancers`, NOT `desiredCount`: only loadBalancers /
      // serviceRegistries are gated on `isEcsController`, so desiredCount would
      // be sent even if the default resolved to something else — an assertion
      // that cannot tell the two apart.
      await provider.update(
        'MyService',
        'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
        'AWS::ECS::Service',
        {
          Cluster: 'my-cluster',
          ServiceName: 'my-service',
          LoadBalancers: [{ ContainerName: 'web', ContainerPort: 80 }],
        },
        { Cluster: 'my-cluster', ServiceName: 'my-service', LoadBalancers: [] }
      );

      const updateCall = mockSend.mock.calls[0][0];
      expect(updateCall.constructor.name).toBe('UpdateServiceCommand');
      expect(updateCall.input.loadBalancers).toEqual([
        { containerName: 'web', containerPort: 80 },
      ]);
    });

    it('surfaces the refusal as a ProvisioningError, not a bare Error', async () => {
      // This point in `updateService` has no enclosing catch, so an unwrapped
      // throw would escape untyped into the deploy engine's retry loop.
      const err = await provider
        .update(
          'MyService',
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          'AWS::ECS::Service',
          { Cluster: 'my-cluster', ServiceName: 'my-service', DeploymentController: 'CODE_DEPLOY' },
          { Cluster: 'my-cluster', ServiceName: 'my-service' }
        )
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ProvisioningError);
      expect(err).toMatchObject({ resourceType: 'AWS::ECS::Service', logicalId: 'MyService' });
    });

    it('reads a well-formed CODE_DEPLOY controller as non-ECS', async () => {
      // The consequence the wrong default carries: under CODE_DEPLOY a
      // LoadBalancers change must be refused (CodeDeploy applies it via a new
      // deployment), while the ECS default would have silently sent it.
      await expect(
        provider.update(
          'MyService',
          'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
          'AWS::ECS::Service',
          {
            Cluster: 'my-cluster',
            ServiceName: 'my-service',
            DeploymentController: { Type: 'CODE_DEPLOY' },
            LoadBalancers: [{ ContainerName: 'web', ContainerPort: 80 }],
          },
          { Cluster: 'my-cluster', ServiceName: 'my-service', LoadBalancers: [] }
        )
      ).rejects.toThrow(/'CODE_DEPLOY' deployment controller/);
      expect(mockSend).not.toHaveBeenCalled();
    });
  });
});
