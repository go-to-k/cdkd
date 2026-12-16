import { describe, expect, it, vi } from 'vite-plus/test';
import {
  assertEcsTaskImagesResolvable,
  derivePartitionAndUrlSuffix,
  detectEcsImageResolutionNeeds,
  EcsTaskResolutionError,
  parseEcsTarget,
  resolveEcsTaskTarget,
  TASK_ROLE_ACCOUNT_PLACEHOLDER,
  TASK_ROLE_PARTITION_PLACEHOLDER,
} from '../../../src/local/ecs-task-resolver.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import type { CloudFormationTemplate, TemplateResource } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { getLogger } from '../../../src/utils/logger.js';

function buildStack(name: string, resources: Record<string, TemplateResource>): StackInfo {
  const template: CloudFormationTemplate = { Resources: resources };
  return {
    stackName: name,
    displayName: name,
    artifactId: name,
    template,
    dependencyNames: [],
  };
}

function makeTaskDef(opts: {
  containerName?: string;
  image?: unknown;
  family?: string;
  networkMode?: string;
  containers?: unknown[];
  volumes?: unknown[];
  cdkPath?: string;
  runtimePlatform?: unknown;
  taskRoleArn?: unknown;
  executionRoleArn?: unknown;
  proxyConfiguration?: unknown;
}): TemplateResource {
  const containers = opts.containers ?? [
    {
      Name: opts.containerName ?? 'app',
      Image: opts.image ?? 'public.ecr.aws/nginx/nginx:alpine',
      PortMappings: [{ ContainerPort: 80, Protocol: 'tcp' }],
    },
  ];
  const props: Record<string, unknown> = {
    Family: opts.family ?? 'fam',
    NetworkMode: opts.networkMode ?? 'bridge',
    ContainerDefinitions: containers,
  };
  if (opts.volumes !== undefined) props['Volumes'] = opts.volumes;
  if (opts.runtimePlatform !== undefined) props['RuntimePlatform'] = opts.runtimePlatform;
  if (opts.taskRoleArn !== undefined) props['TaskRoleArn'] = opts.taskRoleArn;
  if (opts.executionRoleArn !== undefined) props['ExecutionRoleArn'] = opts.executionRoleArn;
  if (opts.proxyConfiguration !== undefined) props['ProxyConfiguration'] = opts.proxyConfiguration;
  const r: TemplateResource = {
    Type: 'AWS::ECS::TaskDefinition',
    Properties: props,
  };
  if (opts.cdkPath) r.Metadata = { 'aws:cdk:path': opts.cdkPath };
  return r;
}

describe('parseEcsTarget', () => {
  it('parses Stack:LogicalId form', () => {
    expect(parseEcsTarget('MyStack:TaskDef')).toEqual({
      stackPattern: 'MyStack',
      pathOrId: 'TaskDef',
      isPath: false,
    });
  });
  it('parses Stack/Path display form', () => {
    expect(parseEcsTarget('MyStack/MyService/TaskDef')).toEqual({
      stackPattern: 'MyStack',
      pathOrId: 'MyStack/MyService/TaskDef',
      isPath: true,
    });
  });
  it('treats bare logical id as auto-detect', () => {
    expect(parseEcsTarget('TaskDef')).toEqual({
      stackPattern: null,
      pathOrId: 'TaskDef',
      isPath: false,
    });
  });
  it('rejects empty', () => {
    expect(() => parseEcsTarget('')).toThrow(EcsTaskResolutionError);
  });
});

describe('resolveEcsTaskTarget', () => {
  it('single-stack auto-detect resolves a bare logical id', () => {
    const stack = buildStack('S1', { TD: makeTaskDef({}) });
    const r = resolveEcsTaskTarget('TD', [stack]);
    expect(r.taskDefinitionLogicalId).toBe('TD');
    expect(r.family).toBe('fam');
    expect(r.networkMode).toBe('bridge');
    expect(r.containers.length).toBe(1);
  });

  it('rejects a target that points to a Lambda', () => {
    const stack = buildStack('S1', {
      L: { Type: 'AWS::Lambda::Function', Properties: { Runtime: 'nodejs20.x' } },
    });
    expect(() => resolveEcsTaskTarget('L', [stack])).toThrow(/Lambda function/);
  });

  it('falls back to logical id when no family', () => {
    const stack = buildStack('S1', {
      TD: {
        Type: 'AWS::ECS::TaskDefinition',
        Properties: { ContainerDefinitions: [{ Name: 'a', Image: 'nginx' }] },
      },
    });
    const r = resolveEcsTaskTarget('TD', [stack]);
    expect(r.family).toBe('TD');
  });

  it('warns and degrades awsvpc to bridge', () => {
    const stack = buildStack('S1', { TD: makeTaskDef({ networkMode: 'awsvpc' }) });
    const r = resolveEcsTaskTarget('TD', [stack]);
    expect(r.networkMode).toBe('awsvpc');
    expect(r.warnings.some((w) => /awsvpc/i.test(w))).toBe(true);
    // The warning is printed under --aws-emulator and with forwarded
    // AWS_ENDPOINT_URL* too, where SDK calls do NOT reach public endpoints.
    expect(r.warnings.some((w) => /public endpoint/i.test(w))).toBe(false);
  });

  it('Issue #544 — warns when ProxyConfiguration (App Mesh / Envoy) is declared', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        proxyConfiguration: {
          Type: 'APPMESH',
          ContainerName: 'envoy',
          ProxyConfigurationProperties: [
            { Name: 'AppPorts', Value: '8080' },
            { Name: 'ProxyEgressPort', Value: '15001' },
          ],
        },
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack]);
    expect(
      r.warnings.some(
        (w) =>
          /ProxyConfiguration/.test(w) &&
          /NOT honored/.test(w) &&
          /without the configured proxy/.test(w)
      )
    ).toBe(true);
  });

  it('Issue #544 — does NOT warn about ProxyConfiguration when absent', () => {
    const stack = buildStack('S1', { TD: makeTaskDef({}) });
    const r = resolveEcsTaskTarget('TD', [stack]);
    expect(r.warnings.some((w) => /ProxyConfiguration/.test(w))).toBe(false);
  });

  it('rejects EFSVolumeConfiguration with a routing hint', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        volumes: [{ Name: 'efs', EFSVolumeConfiguration: { FilesystemId: 'fs-xx' } }],
      }),
    });
    expect(() => resolveEcsTaskTarget('TD', [stack])).toThrow(/EFSVolumeConfiguration/);
  });

  it('parses port mappings, env, secrets, mountpoints, dependsOn, healthCheck', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        containers: [
          {
            Name: 'app',
            Image: 'nginx:alpine',
            PortMappings: [{ ContainerPort: 8080, HostPort: 9090, Protocol: 'tcp' }],
            Environment: [
              { Name: 'LOG_LEVEL', Value: 'debug' },
              { Name: 'WITH_INTRINSIC', Value: { Ref: 'X' } },
            ],
            Secrets: [
              {
                Name: 'API_KEY',
                ValueFrom: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:k',
              },
            ],
            MountPoints: [{ SourceVolume: 'shared', ContainerPath: '/data', ReadOnly: true }],
            DependsOn: [{ ContainerName: 'sidecar', Condition: 'START' }],
            HealthCheck: { Command: ['CMD', 'true'], Interval: 5, Timeout: 2, Retries: 3 },
            Essential: false,
          },
          { Name: 'sidecar', Image: 'nginx:alpine' },
        ],
        volumes: [{ Name: 'shared', Host: {} }],
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack]);
    const app = r.containers.find((c) => c.name === 'app')!;
    expect(app.portMappings).toEqual([{ containerPort: 8080, hostPort: 9090, protocol: 'tcp' }]);
    // Intrinsic-valued env vars are dropped without --from-state; the literal stays.
    expect(app.environment).toEqual({ LOG_LEVEL: 'debug' });
    expect(app.warnings.some((w) => /WITH_INTRINSIC.*dropped/.test(w))).toBe(true);
    expect(app.secrets).toEqual([
      { name: 'API_KEY', valueFrom: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:k' },
    ]);
    expect(app.mountPoints).toEqual([
      { sourceVolume: 'shared', containerPath: '/data', readOnly: true },
    ]);
    expect(app.dependsOn).toEqual([{ containerName: 'sidecar', condition: 'START' }]);
    expect(app.healthCheck?.command).toEqual(['CMD', 'true']);
    expect(app.essential).toBe(false);
    expect(r.volumes[0]?.kind).toBe('host');
  });

  it('extracts RuntimePlatform when X86_64/LINUX', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        runtimePlatform: { CpuArchitecture: 'ARM64', OperatingSystemFamily: 'LINUX' },
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack]);
    expect(r.runtimePlatform).toEqual({ cpuArchitecture: 'ARM64', operatingSystemFamily: 'LINUX' });
  });

  it('rejects cyclic dependsOn through dag construction is deferred to runner; resolver only checks names', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        containers: [
          {
            Name: 'a',
            Image: 'nginx',
            DependsOn: [{ ContainerName: 'b', Condition: 'START' }],
          },
          // Note: 'b' missing from container list — resolver catches the dangling reference.
        ],
      }),
    });
    expect(() => resolveEcsTaskTarget('TD', [stack])).toThrow(/'b'/);
  });

  it('classifies Image: ECR shape', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image: '123456789012.dkr.ecr.us-east-1.amazonaws.com/myrepo:latest',
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack]);
    const img = r.containers[0]!.image;
    expect(img.kind).toBe('ecr');
    if (img.kind === 'ecr') {
      expect(img.account).toBe('123456789012');
      expect(img.region).toBe('us-east-1');
    }
  });

  it('classifies Image: CDK asset Fn::Sub', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image: {
          'Fn::Sub':
            '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/cdk-hnb659fds-container-assets-${AWS::AccountId}-${AWS::Region}:deadbeefcafef00d',
        },
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack]);
    const img = r.containers[0]!.image;
    expect(img.kind).toBe('cdk-asset');
    if (img.kind === 'cdk-asset') {
      expect(img.assetHash).toBe('deadbeefcafef00d');
    }
  });

  it('classifies Image: cdkd-owned container-assets Fn::Sub (issue #1002)', () => {
    // Once a bootstrap marker exists, `cdkd deploy` publishes container assets
    // into `cdkd-container-assets-<acct>-<region>` and rewrites templates to
    // point there. The local run-task resolver must treat that repo shape the
    // same as the CDK-bootstrap one — resolve it back to the cdk.out build.
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image: {
          'Fn::Sub':
            '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/cdkd-container-assets-${AWS::AccountId}-${AWS::Region}:deadbeefcafef00d',
        },
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack]);
    const img = r.containers[0]!.image;
    expect(img.kind).toBe('cdk-asset');
    if (img.kind === 'cdk-asset') {
      expect(img.assetHash).toBe('deadbeefcafef00d');
    }
  });

  it('classifies Image: custom-qualifier bootstrap container-assets Fn::Sub', () => {
    // A `cdk bootstrap --qualifier myqual123` account uses
    // `cdk-myqual123-container-assets-...`; the pre-#1002 hardcoded
    // `hnb659fds` match missed it. The generalized `cdk-[a-z0-9]+-` pattern
    // now classifies any qualifier as a CDK asset image.
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image: {
          'Fn::Sub':
            '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/cdk-myqual123-container-assets-${AWS::AccountId}-${AWS::Region}:deadbeefcafef00d',
        },
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack]);
    const img = r.containers[0]!.image;
    expect(img.kind).toBe('cdk-asset');
    if (img.kind === 'cdk-asset') {
      expect(img.assetHash).toBe('deadbeefcafef00d');
    }
  });

  it('classifies Image: public uri', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({ image: 'public.ecr.aws/nginx/nginx:alpine' }),
    });
    const r = resolveEcsTaskTarget('TD', [stack]);
    expect(r.containers[0]!.image.kind).toBe('public');
  });

  it('does NOT treat a `container-assets` repo without the cdk-/cdkd- prefix as a CDK asset', () => {
    // The classification regex requires a `cdk-<qualifier>-` or `cdkd-` prefix
    // in front of `container-assets-`; a user ECR repo that merely embeds the
    // words `container-assets` must stay a plain ECR pull, not a cdk.out build.
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image: '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-container-assets-repo:latest',
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack]);
    const img = r.containers[0]!.image;
    expect(img.kind).toBe('ecr');
    if (img.kind === 'ecr') {
      expect(img.account).toBe('123456789012');
    }
  });

  it('rejects an unresolved AccountId pseudo-parameter image', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image: {
          'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.amazonaws.com/myrepo:latest',
        },
      }),
    });
    // Deferred, not thrown, so `--image-override` can replace it (go-to-k/cdkd#8418).
    const task = resolveEcsTaskTarget('TD', [stack]);
    expect(task.containers[0]!.image.kind).toBe('unresolved');
    expect(() => assertEcsTaskImagesResolvable(task)).toThrow(/pseudo parameters/);
  });

  it('prefix-based path matching resolves L2 → L1 child', () => {
    // L2 wrapper path "S1/MyService/TaskDef" — the synthesized L1 child is at "S1/MyService/TaskDef/Resource".
    const stack = buildStack('S1', {
      TD: makeTaskDef({ cdkPath: 'S1/MyService/TaskDef/Resource' }),
    });
    const r = resolveEcsTaskTarget('S1/MyService/TaskDef', [stack]);
    expect(r.taskDefinitionLogicalId).toBe('TD');
  });

  it('errors with available list when target misses', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({ cdkPath: 'S1/Foo/TaskDef' }),
    });
    expect(() => resolveEcsTaskTarget('S1:NotThere', [stack])).toThrow(/did not match/);
  });

  describe('TaskRoleArn resolution', () => {
    function makeRole(): TemplateResource {
      return {
        Type: 'AWS::IAM::Role',
        Properties: { AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } },
      };
    }

    it('passes through a flat string ARN unchanged', () => {
      const stack = buildStack('S1', {
        TD: makeTaskDef({ taskRoleArn: 'arn:aws:iam::111111111111:role/MyRole' }),
      });
      const r = resolveEcsTaskTarget('TD', [stack]);
      expect(r.taskRoleArn).toBe('arn:aws:iam::111111111111:role/MyRole');
    });

    it('surfaces a placeholder ARN when TaskRoleArn is {Ref: <IAM::Role>}', () => {
      const stack = buildStack('S1', {
        MyRole: makeRole(),
        TD: makeTaskDef({ taskRoleArn: { Ref: 'MyRole' } }),
      });
      const r = resolveEcsTaskTarget('TD', [stack]);
      expect(r.taskRoleArn).toBe(`arn:${TASK_ROLE_PARTITION_PLACEHOLDER}:iam::${TASK_ROLE_ACCOUNT_PLACEHOLDER}:role/MyRole`);
    });

    it('surfaces a placeholder ARN when TaskRoleArn is {Fn::GetAtt: [<IAM::Role>, "Arn"]}', () => {
      const stack = buildStack('S1', {
        MyRole: makeRole(),
        TD: makeTaskDef({ taskRoleArn: { 'Fn::GetAtt': ['MyRole', 'Arn'] } }),
      });
      const r = resolveEcsTaskTarget('TD', [stack]);
      expect(r.taskRoleArn).toBe(`arn:${TASK_ROLE_PARTITION_PLACEHOLDER}:iam::${TASK_ROLE_ACCOUNT_PLACEHOLDER}:role/MyRole`);
    });

    it('returns undefined when TaskRoleArn references a non-IAM-Role resource type', () => {
      const stack = buildStack('S1', {
        Bucket: { Type: 'AWS::S3::Bucket', Properties: {} },
        TD: makeTaskDef({ taskRoleArn: { Ref: 'Bucket' } }),
      });
      const r = resolveEcsTaskTarget('TD', [stack]);
      expect(r.taskRoleArn).toBeUndefined();
    });

    it('returns undefined when TaskRoleArn references a missing logical id', () => {
      const stack = buildStack('S1', {
        TD: makeTaskDef({ taskRoleArn: { Ref: 'DoesNotExist' } }),
      });
      const r = resolveEcsTaskTarget('TD', [stack]);
      expect(r.taskRoleArn).toBeUndefined();
    });

    it('returns undefined when TaskRoleArn is an unsupported intrinsic shape', () => {
      const stack = buildStack('S1', {
        TD: makeTaskDef({ taskRoleArn: { 'Fn::Sub': '${SomeParam}' } }),
      });
      const r = resolveEcsTaskTarget('TD', [stack]);
      expect(r.taskRoleArn).toBeUndefined();
    });

    it('returns undefined when TaskRoleArn is absent', () => {
      const stack = buildStack('S1', { TD: makeTaskDef({}) });
      const r = resolveEcsTaskTarget('TD', [stack]);
      expect(r.taskRoleArn).toBeUndefined();
    });
  });

  it('resolves Fn::Sub pseudo-parameter ECR image via Tier 1 context', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image: {
          'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.amazonaws.com/myrepo:latest',
        },
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      pseudoParameters: {
        accountId: '123456789012',
        region: 'us-east-1',
        partition: 'aws',
        urlSuffix: 'amazonaws.com',
      },
    });
    const img = r.containers[0]!.image;
    expect(img.kind).toBe('ecr');
    if (img.kind === 'ecr') {
      expect(img.uri).toBe('123456789012.dkr.ecr.us-east-1.amazonaws.com/myrepo:latest');
      expect(img.account).toBe('123456789012');
      expect(img.region).toBe('us-east-1');
    }
  });

  it('resolves Fn::Sub with cn-north-1 partition into amazonaws.com.cn URI', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image: {
          'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/myrepo:latest',
        },
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      pseudoParameters: {
        accountId: '210987654321',
        region: 'cn-north-1',
        partition: 'aws-cn',
        urlSuffix: 'amazonaws.com.cn',
      },
    });
    const img = r.containers[0]!.image;
    expect(img.kind).toBe('ecr');
    if (img.kind === 'ecr') {
      expect(img.uri).toBe('210987654321.dkr.ecr.cn-north-1.amazonaws.com.cn/myrepo:latest');
    }
  });

  it('classifies a us-iso registry as ECR, so run-task still runs docker login (issue #1758)', () => {
    // The run-task twin of the pull-path fix. This site used to carry its own
    // hardcoded `amazonaws.com(?:\.cn)?` pattern, so a us-iso URI classified as
    // `public` and `ecs-task-runner`'s `case 'ecr'` never ran — an anonymous
    // `docker pull` against a registry that requires auth. Both sites share one
    // helper now, so they cannot drift apart again.
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image: {
          'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/myrepo:latest',
        },
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      pseudoParameters: {
        accountId: '210987654321',
        region: 'us-iso-east-1',
        partition: 'aws-iso',
        urlSuffix: 'c2s.ic.gov',
      },
    });
    const img = r.containers[0]!.image;
    expect(img.kind).toBe('ecr');
    if (img.kind === 'ecr') {
      expect(img.uri).toBe('210987654321.dkr.ecr.us-iso-east-1.c2s.ic.gov/myrepo:latest');
      expect(img.region).toBe('us-iso-east-1');
    }
  });

  it('does NOT classify a look-alike host whose suffix is wrong for its region', () => {
    // The counter-case that keeps the widening from becoming "accept any host".
    // Without it, a pattern loosened to `[^/]+` would send a `docker login` to a
    // registry cdkd does not own.
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image: { 'Fn::Sub': '123456789012.dkr.ecr.us-east-1.example.com/myrepo:latest' },
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      pseudoParameters: {
        accountId: '123456789012',
        region: 'us-east-1',
        partition: 'aws',
        urlSuffix: 'amazonaws.com',
      },
    });
    expect(r.containers[0]!.image.kind).toBe('public');
  });

  // The CONSUMER-level effect of issues #1792 / #1793. `resolveEcsTaskTarget`
  // calls `parseEcrRegistryHost` on the substituted URI directly, so widening
  // that matcher is what flips these hosts from `kind: 'public'` (anonymous
  // `docker pull`, no `docker login`) to `kind: 'ecr'` (STS check + ECR auth).
  // Every host below is a literal, because cdkd's own `${AWS::URLSuffix}`
  // substitution can only ever produce the plain lower-case form — which is
  // exactly why this class had no coverage.
  describe('widened ECR host forms classify as ECR here too (issues #1792 / #1793)', () => {
    const resolveImage = (image: string) => {
      const stack = buildStack('S1', { TD: makeTaskDef({ image: { 'Fn::Sub': image } }) });
      return resolveEcsTaskTarget('TD', [stack], {
        pseudoParameters: {
          accountId: '123456789012',
          region: 'us-east-1',
          partition: 'aws',
          urlSuffix: 'amazonaws.com',
        },
      }).containers[0]!.image;
    };

    it.each([
      ['FIPS IPv4', '123456789012.dkr.ecr-fips.us-east-1.amazonaws.com/myrepo:latest'],
      ['dual-stack', '123456789012.dkr-ecr.us-east-1.on.aws/myrepo:latest'],
      ['dual-stack FIPS', '123456789012.dkr-ecr-fips.us-east-1.on.aws/myrepo:latest'],
    ])('classifies a %s registry as ECR, not public', (_label, image) => {
      const img = resolveImage(image);
      expect(img.kind).toBe('ecr');
      if (img.kind === 'ecr') {
        // The URI is passed through VERBATIM — the resolver does not rewrite the
        // host — so `ecs-task-runner` pulls from the spelling the template names.
        expect(img.uri).toBe(image);
        expect(img.account).toBe('123456789012');
        expect(img.region).toBe('us-east-1');
      }
    });

    it('classifies an UPPER-cased host as ECR and reports the region lower-cased', () => {
      const img = resolveImage('123456789012.DKR.ECR.US-EAST-1.AMAZONAWS.COM/myrepo:latest');
      expect(img.kind).toBe('ecr');
      if (img.kind === 'ecr') {
        // The two halves are deliberately asymmetric and both matter: `region`
        // seeds an `ECRClient` and the `docker login` endpoint, so it is the
        // canonical lower case, while `uri` keeps the template's spelling.
        expect(img.region).toBe('us-east-1');
        expect(img.uri).toBe('123456789012.DKR.ECR.US-EAST-1.AMAZONAWS.COM/myrepo:latest');
      }
    });

    it('a form/suffix MISPAIRING stays public AND now reaches the #1764 diagnostic', () => {
      // `dkr-ecr` labels with a partition suffix is a host AWS does not serve.
      // Before issue #1793 it matched no shape at all, so it fell through to
      // `public` with cdkd SILENT; it still falls through — the parse verdict is
      // unchanged — but the diagnostic now fires, which is the DIAGNOSTIC-ONLY
      // half of the classification table in `src/utils/ecr-uri.ts`.
      const debug = vi.fn();
      const childSpy = vi
        .spyOn(getLogger(), 'child')
        .mockReturnValue({ debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never);
      try {
        const img = resolveImage('123456789012.dkr-ecr.us-east-1.amazonaws.com/myrepo:latest');
        expect(img.kind).toBe('public');
        expect(debug).toHaveBeenCalledTimes(1);
        // The wording no longer claims a foreign suffix (fixed with issue
        // #3670); `amazonaws.com` IS us-east-1's suffix, so only the pairing is
        // wrong here.
        expect(String(debug.mock.calls[0]![0])).toContain(
          '123456789012.dkr-ecr.us-east-1.amazonaws.com/myrepo:latest'
        );
      } finally {
        childSpy.mockRestore();
      }
    });

    it('a FIPS host outside aws / aws-us-gov stays public and reaches the diagnostic (#3670)', () => {
      // AWS serves `dkr.ecr-fips` only in the aws / aws-us-gov partitions, so
      // the aws-cn spelling is not a registry endpoint even though its suffix
      // IS the region's own. The wording must not claim a foreign suffix.
      const debug = vi.fn();
      const childSpy = vi
        .spyOn(getLogger(), 'child')
        .mockReturnValue({ debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never);
      try {
        const uri = '123456789012.dkr.ecr-fips.cn-north-1.amazonaws.com.cn/myrepo:latest';
        const img = resolveImage(uri);
        expect(img.kind).toBe('public');
        expect(debug).toHaveBeenCalledTimes(1);
        const line = String(debug.mock.calls[0]![0]);
        expect(line).toContain(uri);
        expect(line).toContain('not an ECR registry endpoint for its region');
        expect(line).not.toContain("does not belong to its region's partition");
      } finally {
        childSpy.mockRestore();
      }
    });

    it('a genuinely public image does NOT reach the diagnostic', () => {
      // The counter-case that keeps the arm above from passing on a resolver
      // that logs unconditionally.
      const debug = vi.fn();
      const childSpy = vi
        .spyOn(getLogger(), 'child')
        .mockReturnValue({ debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never);
      try {
        expect(resolveImage('public.ecr.aws/nginx/nginx:alpine').kind).toBe('public');
        expect(debug).not.toHaveBeenCalled();
      } finally {
        childSpy.mockRestore();
      }
    });
  });

  // go-to-k/cdkd#5768: returned as a `same-stack-ecr` pin `--image-override`
  // can cover, refused by `assertEcsTaskImagesResolvable` when nothing does.
  it('resolves a Fn::Sub same-stack ECR Repo with no state to a same-stack-ecr pin the assertion refuses', () => {
    const stack = buildStack('S1', {
      MyRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
      TD: makeTaskDef({
        image: {
          'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.amazonaws.com/${MyRepo}:tag',
        },
      }),
    });
    // Tier 1 only — substitutes pseudo parameters but leaves `${MyRepo}` for state.
    const task = resolveEcsTaskTarget('TD', [stack], {
      pseudoParameters: {
        accountId: '123456789012',
        region: 'us-east-1',
        partition: 'aws',
        urlSuffix: 'amazonaws.com',
      },
    });
    const image = task.containers[0]!.image;
    expect(image).toMatchObject({ kind: 'same-stack-ecr', repoLogicalId: 'MyRepo' });
    expect(() => assertEcsTaskImagesResolvable(task)).toThrow(
      /references same-stack ECR repository 'MyRepo'\. .*--from-state.*or pass --image-override to build it from a local Dockerfile\./
    );
    // Covered by an override: no refusal.
    expect(() =>
      assertEcsTaskImagesResolvable(task, new Map([[task.containers[0]!.name, 'tag']]))
    ).not.toThrow();
  });

  it('resolves Fn::Sub with same-stack ECR Repo Ref via Tier 2 state', () => {
    const stack = buildStack('S1', {
      MyRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
      TD: makeTaskDef({
        image: {
          'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.amazonaws.com/${MyRepo}:tag',
        },
      }),
    });
    const stateResources: Record<string, ResourceState> = {
      MyRepo: {
        physicalId: 'deployed-repo-name',
        resourceType: 'AWS::ECR::Repository',
        properties: {},
        attributes: {
          RepositoryUri: '123456789012.dkr.ecr.us-east-1.amazonaws.com/deployed-repo-name',
        },
        dependencies: [],
      },
    };
    const r = resolveEcsTaskTarget('TD', [stack], {
      pseudoParameters: {
        accountId: '123456789012',
        region: 'us-east-1',
        partition: 'aws',
        urlSuffix: 'amazonaws.com',
      },
      stateResources,
    });
    const img = r.containers[0]!.image;
    expect(img.kind).toBe('ecr');
    if (img.kind === 'ecr') {
      expect(img.uri).toBe('123456789012.dkr.ecr.us-east-1.amazonaws.com/deployed-repo-name:tag');
    }
  });

  it('resolves Fn::GetAtt [Repo, RepositoryUri] via Tier 2 state', () => {
    const stack = buildStack('S1', {
      MyRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
      TD: makeTaskDef({
        image: { 'Fn::GetAtt': ['MyRepo', 'RepositoryUri'] },
      }),
    });
    const stateResources: Record<string, ResourceState> = {
      MyRepo: {
        physicalId: 'deployed-repo-name',
        resourceType: 'AWS::ECR::Repository',
        properties: {},
        attributes: {
          RepositoryUri: '123456789012.dkr.ecr.us-east-1.amazonaws.com/deployed-repo-name',
        },
        dependencies: [],
      },
    };
    const r = resolveEcsTaskTarget('TD', [stack], { stateResources });
    const img = r.containers[0]!.image;
    expect(img.kind).toBe('ecr');
    if (img.kind === 'ecr') {
      expect(img.uri).toBe('123456789012.dkr.ecr.us-east-1.amazonaws.com/deployed-repo-name');
    }
  });

  // A --from-cfn-stack record carries no attributes: the URI is built from the
  // repository name, account and region, on the GetAtt and the Fn::Sub shape alike.
  const attributeLessRecord = (): Record<string, ResourceState> => ({
    MyRepo: {
      physicalId: 'deployed-repo-name',
      resourceType: 'AWS::ECR::Repository',
      properties: {},
      attributes: {},
      dependencies: [],
    },
  });
  const pseudo = { accountId: '123456789012', region: 'us-east-1', partition: 'aws', urlSuffix: 'amazonaws.com' };
  it.each([
    ['Fn::GetAtt', { 'Fn::GetAtt': ['MyRepo', 'RepositoryUri'] }, '123456789012.dkr.ecr.us-east-1.amazonaws.com/deployed-repo-name'],
    ['Fn::Sub', { 'Fn::Sub': '${MyRepo.RepositoryUri}:v1' }, '123456789012.dkr.ecr.us-east-1.amazonaws.com/deployed-repo-name:v1'],
  ])('builds the %s RepositoryUri from an attribute-less record', (_, image, uri) => {
    const stack = buildStack('S1', {
      MyRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
      TD: makeTaskDef({ image }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      stateResources: attributeLessRecord(),
      pseudoParameters: pseudo,
      // The record's own set: only it builds an attribute (go-to-k/cdkd#8440).
      imagePseudoParameters: { MyRepo: pseudo },
    });
    const img = r.containers[0]!.image;
    expect(img.kind).toBe('ecr');
    if (img.kind === 'ecr') expect(img.uri).toBe(uri);
  });

  it('names the unresolved account / region, never a missing state flag, when the URI cannot be built', () => {
    const stack = buildStack('S1', {
      MyRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
      TD: makeTaskDef({ image: { 'Fn::GetAtt': ['MyRepo', 'RepositoryUri'] } }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], { stateResources: attributeLessRecord() });
    const img = r.containers[0]!.image;
    expect(img.kind).toBe('same-stack-ecr');
    const reason = img.kind === 'same-stack-ecr' ? img.unresolvedReason : '';
    expect(reason).toContain('its URI could not be built');
    expect(reason).not.toContain('without state');
  });

  it('classifies a us-iso RepositoryUri from state as ECR (issue #1758, second site)', () => {
    // The SECOND classification site (`classifyResolvedImage`, reached via the
    // Fn::GetAtt / Fn::Join state route) carried its own copy of the hardcoded
    // commercial pattern. Without a non-commercial case here, only the
    // parseContainerImage site is fenced against a partition-specific
    // regression — the existing commercial cases would catch a full mutation of
    // the line but not a re-hardcoded suffix.
    const stack = buildStack('S1', {
      MyRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
      TD: makeTaskDef({ image: { 'Fn::GetAtt': ['MyRepo', 'RepositoryUri'] } }),
    });
    const stateResources: Record<string, ResourceState> = {
      MyRepo: {
        physicalId: 'deployed-repo-name',
        resourceType: 'AWS::ECR::Repository',
        properties: {},
        attributes: {
          RepositoryUri: '210987654321.dkr.ecr.us-iso-east-1.c2s.ic.gov/deployed-repo-name',
        },
        dependencies: [],
      },
    };
    const r = resolveEcsTaskTarget('TD', [stack], { stateResources });
    const img = r.containers[0]!.image;
    expect(img.kind).toBe('ecr');
    if (img.kind === 'ecr') {
      expect(img.region).toBe('us-iso-east-1');
      expect(img.account).toBe('210987654321');
    }
  });

  it('plain string image stays a public pass-through regardless of context', () => {
    const stack = buildStack('S1', { TD: makeTaskDef({ image: 'nginx:alpine' }) });
    const r = resolveEcsTaskTarget('TD', [stack], {
      pseudoParameters: { accountId: '123', region: 'us-east-1' },
    });
    expect(r.containers[0]!.image.kind).toBe('public');
  });

  // Issue #271: CDK 2.x synthesizes ContainerImage.fromEcrRepository(repo, tag)
  // as Fn::Join rather than Fn::Sub. The exact shape (extracted via jq from
  // cdk-sample) reconstructs the ECR URI from nested Fn::Select/Fn::Split
  // over the repo's Arn GetAtt plus a Ref to the same repo and Ref:
  // AWS::URLSuffix.
  describe('Fn::Join ECR image (issue #271, fromEcrRepository)', () => {
    function makeFromEcrRepositoryJoin(repoLogicalId: string, tag = 'latest'): unknown {
      return {
        'Fn::Join': [
          '',
          [
            {
              'Fn::Select': [
                4,
                { 'Fn::Split': [':', { 'Fn::GetAtt': [repoLogicalId, 'Arn'] }] },
              ],
            },
            '.dkr.ecr.',
            {
              'Fn::Select': [
                3,
                { 'Fn::Split': [':', { 'Fn::GetAtt': [repoLogicalId, 'Arn'] }] },
              ],
            },
            '.',
            { Ref: 'AWS::URLSuffix' },
            '/',
            { Ref: repoLogicalId },
            `:${tag}`,
          ],
        ],
      };
    }

    function deployedRepoState(opts: {
      physicalId?: string;
      arn?: string;
    } = {}): Record<string, ResourceState> {
      return {
        MyEcrRepo: {
          physicalId: opts.physicalId ?? 'my-deployed-repo',
          resourceType: 'AWS::ECR::Repository',
          properties: {},
          attributes: {
            Arn:
              opts.arn ?? 'arn:aws:ecr:us-east-1:123456789012:repository/my-deployed-repo',
          },
          dependencies: [],
        },
      };
    }

    it('resolves the canonical CDK 2.x shape with state + pseudo params', () => {
      const stack = buildStack('S1', {
        MyEcrRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
        TD: makeTaskDef({ image: makeFromEcrRepositoryJoin('MyEcrRepo') }),
      });
      const r = resolveEcsTaskTarget('TD', [stack], {
        pseudoParameters: {
          accountId: '123456789012',
          region: 'us-east-1',
          partition: 'aws',
          urlSuffix: 'amazonaws.com',
        },
        stateResources: deployedRepoState(),
      });
      const img = r.containers[0]!.image;
      expect(img.kind).toBe('ecr');
      if (img.kind === 'ecr') {
        expect(img.uri).toBe(
          '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-deployed-repo:latest'
        );
        expect(img.account).toBe('123456789012');
        expect(img.region).toBe('us-east-1');
      }
    });

    it('resolves with state-recorded Arn even when pseudoParameters is absent', () => {
      // The canonical shape derives account-id / region from the Arn split,
      // not from pseudo parameters — the only pseudo parameter it touches is
      // `AWS::URLSuffix`. With state providing the Arn AND state providing
      // the URLSuffix via the partition derivation, this should still
      // resolve. (In practice the CLI always populates pseudoParameters
      // when calling --from-state — but the resolver shouldn't require it
      // when state alone is sufficient.)
      const stack = buildStack('S1', {
        MyEcrRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
        TD: makeTaskDef({ image: makeFromEcrRepositoryJoin('MyEcrRepo') }),
      });
      const r = resolveEcsTaskTarget('TD', [stack], {
        pseudoParameters: { urlSuffix: 'amazonaws.com' },
        stateResources: deployedRepoState(),
      });
      const img = r.containers[0]!.image;
      expect(img.kind).toBe('ecr');
      if (img.kind === 'ecr') {
        expect(img.uri).toBe(
          '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-deployed-repo:latest'
        );
      }
    });

    it('classifies a resolved cdkd-container-assets repo URI as cdk-asset (issue #1002)', () => {
      // When the Fn::Join resolves to a URI whose repo NAME is a cdkd-owned
      // container-assets repo, the resolved-URI classifier (shared with the
      // GetAtt path) must surface `kind: 'cdk-asset'` — NOT a plain ECR pull —
      // so the runner routes it back through the cdk.out build.
      const stack = buildStack('S1', {
        MyEcrRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
        TD: makeTaskDef({ image: makeFromEcrRepositoryJoin('MyEcrRepo') }),
      });
      const r = resolveEcsTaskTarget('TD', [stack], {
        pseudoParameters: {
          accountId: '123456789012',
          region: 'us-east-1',
          partition: 'aws',
          urlSuffix: 'amazonaws.com',
        },
        stateResources: deployedRepoState({
          physicalId: 'cdkd-container-assets-123456789012-us-east-1',
          arn: 'arn:aws:ecr:us-east-1:123456789012:repository/cdkd-container-assets-123456789012-us-east-1',
        }),
      });
      const img = r.containers[0]!.image;
      expect(img.kind).toBe('cdk-asset');
    });

    it('classifies a resolved custom-qualifier container-assets repo URI as cdk-asset (issue #1002)', () => {
      // Symmetry with the flat/Fn::Sub site: the generalized qualifier match
      // must also fire at the resolved-URI (`classifyResolvedImage`) site, so a
      // custom-`cdk bootstrap --qualifier` repo name resolves to a cdk.out
      // build here too — not a plain ECR pull.
      const stack = buildStack('S1', {
        MyEcrRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
        TD: makeTaskDef({ image: makeFromEcrRepositoryJoin('MyEcrRepo') }),
      });
      const r = resolveEcsTaskTarget('TD', [stack], {
        pseudoParameters: {
          accountId: '123456789012',
          region: 'us-east-1',
          partition: 'aws',
          urlSuffix: 'amazonaws.com',
        },
        stateResources: deployedRepoState({
          physicalId: 'cdk-myqual123-container-assets-123456789012-us-east-1',
          arn: 'arn:aws:ecr:us-east-1:123456789012:repository/cdk-myqual123-container-assets-123456789012-us-east-1',
        }),
      });
      const img = r.containers[0]!.image;
      expect(img.kind).toBe('cdk-asset');
    });

    it('resolves with a custom tag', () => {
      const stack = buildStack('S1', {
        MyEcrRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
        TD: makeTaskDef({ image: makeFromEcrRepositoryJoin('MyEcrRepo', 'v1.2.3') }),
      });
      const r = resolveEcsTaskTarget('TD', [stack], {
        pseudoParameters: {
          accountId: '123456789012',
          region: 'us-east-1',
          partition: 'aws',
          urlSuffix: 'amazonaws.com',
        },
        stateResources: deployedRepoState(),
      });
      const img = r.containers[0]!.image;
      expect(img.kind).toBe('ecr');
      if (img.kind === 'ecr') {
        expect(img.uri).toBe(
          '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-deployed-repo:v1.2.3'
        );
      }
    });

    it('resolves to a same-stack-ecr pin (via Fn::Join) the assertion refuses when state is missing', () => {
      const stack = buildStack('S1', {
        MyEcrRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
        TD: makeTaskDef({ image: makeFromEcrRepositoryJoin('MyEcrRepo') }),
      });
      const task = resolveEcsTaskTarget('TD', [stack], {
        pseudoParameters: {
          accountId: '123456789012',
          region: 'us-east-1',
          partition: 'aws',
          urlSuffix: 'amazonaws.com',
        },
      });
      expect(task.containers[0]!.image).toMatchObject({
        kind: 'same-stack-ecr',
        repoLogicalId: 'MyEcrRepo',
      });
      expect(() => assertEcsTaskImagesResolvable(task)).toThrow(
        /references same-stack ECR repository 'MyEcrRepo' via Fn::Join\. .*--from-state/
      );
    });

    it('resolves a RepositoryUri GetAtt with no state to a same-stack-ecr pin', () => {
      const stack = buildStack('S1', {
        MyEcrRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
        TD: makeTaskDef({ image: { 'Fn::GetAtt': ['MyEcrRepo', 'RepositoryUri'] } }),
      });
      const task = resolveEcsTaskTarget('TD', [stack]);
      expect(task.containers[0]!.image).toMatchObject({
        kind: 'same-stack-ecr',
        repoLogicalId: 'MyEcrRepo',
      });
    });

    it('synthesizes the ECR image URI from the physical name + pseudo parameters when state lacks the Repository Arn attribute', () => {
      // The shimmed `intrinsic-image` (cdk-local) synthesizes a same-stack ECR
      // repository's Arn from its recovered physical name + pseudo parameters,
      // so the canonical `Fn::Join` image resolves even when state carries only
      // the physicalId and no Arn attribute. This is the `--from-cfn-stack`
      // case (DescribeStackResources returns physical ids but no per-attribute
      // values); pre-shim it hard-errored with "unsupported Fn::Join Image
      // shape".
      const stack = buildStack('S1', {
        MyEcrRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
        TD: makeTaskDef({ image: makeFromEcrRepositoryJoin('MyEcrRepo') }),
      });
      const stateResources: Record<string, ResourceState> = {
        MyEcrRepo: {
          physicalId: 'my-deployed-repo',
          resourceType: 'AWS::ECR::Repository',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      };
      const r = resolveEcsTaskTarget('TD', [stack], {
        pseudoParameters: {
          accountId: '123456789012',
          region: 'us-east-1',
          partition: 'aws',
          urlSuffix: 'amazonaws.com',
        },
        stateResources,
      });
      const img = r.containers[0]!.image;
      expect(img.kind).toBe('ecr');
      if (img.kind === 'ecr') {
        expect(img.uri).toBe('123456789012.dkr.ecr.us-east-1.amazonaws.com/my-deployed-repo:latest');
      }
    });

    it('rejects a non-canonical Fn::Join with a clear unsupported-shape error', () => {
      const stack = buildStack('S1', {
        MyEcrRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
        TD: makeTaskDef({
          image: {
            'Fn::Join': [
              '-',
              [{ Ref: 'MyEcrRepo' }, 'tail'],
            ],
          },
        }),
      });
      // Non-empty delimiter, no Arn GetAtt — needs-state still triggers
      // because Ref against the ECR Repo is present, but the resulting
      // URI does not match the ECR regex so it would be classified as
      // public if it resolved. With state available it resolves to
      // `my-deployed-repo-tail` (a public image).
      const r = resolveEcsTaskTarget('TD', [stack], {
        stateResources: deployedRepoState(),
      });
      expect(r.containers[0]!.image.kind).toBe('public');
      if (r.containers[0]!.image.kind === 'public') {
        expect(r.containers[0]!.image.uri).toBe('my-deployed-repo-tail');
      }
    });

    it('non-ECR Fn::Join (no Repository refs) falls through to extractImageString public path', () => {
      const stack = buildStack('S1', {
        TD: makeTaskDef({
          image: {
            'Fn::Join': ['', ['public.ecr.aws/', 'nginx/nginx', ':alpine']],
          },
        }),
      });
      const r = resolveEcsTaskTarget('TD', [stack]);
      const img = r.containers[0]!.image;
      expect(img.kind).toBe('public');
      if (img.kind === 'public') {
        expect(img.uri).toBe('public.ecr.aws/nginx/nginx:alpine');
      }
    });

    it('existing Fn::Sub 1-arg path still works (no regression)', () => {
      const stack = buildStack('S1', {
        MyRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
        TD: makeTaskDef({
          image: {
            'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.amazonaws.com/${MyRepo}:tag',
          },
        }),
      });
      const r = resolveEcsTaskTarget('TD', [stack], {
        pseudoParameters: {
          accountId: '123456789012',
          region: 'us-east-1',
          partition: 'aws',
          urlSuffix: 'amazonaws.com',
        },
        stateResources: {
          MyRepo: {
            physicalId: 'my-repo-name',
            resourceType: 'AWS::ECR::Repository',
            properties: {},
            attributes: {},
            dependencies: [],
          },
        },
      });
      const img = r.containers[0]!.image;
      expect(img.kind).toBe('ecr');
      if (img.kind === 'ecr') {
        expect(img.uri).toBe('123456789012.dkr.ecr.us-east-1.amazonaws.com/my-repo-name:tag');
      }
    });

    it('Tier 2 needs are detected for the Fn::Join shape', () => {
      const stack = buildStack('S1', {
        MyEcrRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
        TD: makeTaskDef({ image: makeFromEcrRepositoryJoin('MyEcrRepo') }),
      });
      const needs = detectEcsImageResolutionNeeds(stack);
      // Repository Ref + GetAtt trigger Tier 2. Its URLSuffix is the
      // repository record's own (go-to-k/cdkd#8440), so no run-wide Tier 1.
      expect(needs.needsPseudoParameters).toBe(false);
      expect(needs.needsStateResources).toBe(true);
    });
  });
});

describe('derivePartitionAndUrlSuffix', () => {
  it('returns aws / amazonaws.com for commercial regions', () => {
    expect(derivePartitionAndUrlSuffix('us-east-1')).toEqual({
      partition: 'aws',
      urlSuffix: 'amazonaws.com',
    });
    expect(derivePartitionAndUrlSuffix('eu-west-1')).toEqual({
      partition: 'aws',
      urlSuffix: 'amazonaws.com',
    });
  });
  it('returns aws-cn / amazonaws.com.cn for cn-* regions', () => {
    expect(derivePartitionAndUrlSuffix('cn-north-1')).toEqual({
      partition: 'aws-cn',
      urlSuffix: 'amazonaws.com.cn',
    });
  });
  it('returns aws-us-gov / amazonaws.com for us-gov-* regions', () => {
    expect(derivePartitionAndUrlSuffix('us-gov-west-1')).toEqual({
      partition: 'aws-us-gov',
      urlSuffix: 'amazonaws.com',
    });
  });
});

describe('detectEcsImageResolutionNeeds', () => {
  it('returns false/false for plain string + cdk-asset images', () => {
    const stack = buildStack('S1', {
      A: makeTaskDef({ image: 'nginx:alpine' }),
      B: makeTaskDef({
        image: {
          'Fn::Sub':
            '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/cdk-hnb659fds-container-assets-${AWS::AccountId}-${AWS::Region}:deadbeefcafef00d',
        },
      }),
    });
    // cdk-asset shape DOES include pseudo placeholders — we still report
    // needsPseudoParameters=true so the CLI can supply them; the
    // resolver's cdk-asset branch wins downstream regardless.
    const needs = detectEcsImageResolutionNeeds(stack);
    expect(needs.needsPseudoParameters).toBe(true);
    expect(needs.needsStateResources).toBe(false);
  });
  it('flags pseudo-parameter-only Fn::Sub as Tier 1 only', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image: { 'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.amazonaws.com/r:t' },
      }),
    });
    const needs = detectEcsImageResolutionNeeds(stack);
    expect(needs.needsPseudoParameters).toBe(true);
    expect(needs.needsStateResources).toBe(false);
  });
  // Its pseudo parameters are the repository record's own (go-to-k/cdkd#8440).
  it('flags Fn::Sub with same-stack ECR Repo as Tier 2 only', () => {
    const stack = buildStack('S1', {
      MyRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
      TD: makeTaskDef({
        image: { 'Fn::Sub': '${AWS::AccountId}.dkr.ecr.${AWS::Region}.amazonaws.com/${MyRepo}:t' },
      }),
    });
    const needs = detectEcsImageResolutionNeeds(stack);
    expect(needs.needsPseudoParameters).toBe(false);
    expect(needs.needsStateResources).toBe(true);
  });
  // An attribute-less record builds the URI from the record's own region and
  // side, asked once it loads (go-to-k/cdkd#8440): no run-wide Tier 1.
  it('flags Fn::GetAtt against an ECR Repository as Tier 2 only', () => {
    const stack = buildStack('S1', {
      MyRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
      TD: makeTaskDef({ image: { 'Fn::GetAtt': ['MyRepo', 'RepositoryUri'] } }),
    });
    const needs = detectEcsImageResolutionNeeds(stack);
    expect(needs.needsPseudoParameters).toBe(false);
    expect(needs.needsStateResources).toBe(true);
    expect(needs.needsEnvOrSecretSubstitution).toBe(false);
  });

  // Issue #291: env-var + secret intrinsic detection.
  it('flags needsEnvOrSecretSubstitution when an Environment Value is a Ref intrinsic', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        containers: [
          {
            Name: 'app',
            Image: 'nginx:alpine',
            Environment: [
              { Name: 'LITERAL', Value: 'plain' },
              { Name: 'INT', Value: { Ref: 'X' } },
            ],
          },
        ],
      }),
    });
    const needs = detectEcsImageResolutionNeeds(stack);
    expect(needs.needsEnvOrSecretSubstitution).toBe(true);
    expect(needs.needsStateResources).toBe(false);
  });

  it('flags needsEnvOrSecretSubstitution when a Secret ValueFrom is intrinsic', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        containers: [
          {
            Name: 'app',
            Image: 'nginx:alpine',
            Secrets: [{ Name: 'API_KEY', ValueFrom: { Ref: 'MySecret' } }],
          },
        ],
      }),
    });
    const needs = detectEcsImageResolutionNeeds(stack);
    expect(needs.needsEnvOrSecretSubstitution).toBe(true);
  });

  it('does NOT flag needsEnvOrSecretSubstitution when every env / secret is literal', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        containers: [
          {
            Name: 'app',
            Image: 'nginx:alpine',
            Environment: [{ Name: 'LITERAL', Value: 'plain' }],
            Secrets: [
              { Name: 'API_KEY', ValueFrom: 'arn:aws:secretsmanager:us-east-1:123:secret:k' },
            ],
          },
        ],
      }),
    });
    const needs = detectEcsImageResolutionNeeds(stack);
    expect(needs.needsEnvOrSecretSubstitution).toBe(false);
  });

  // Issue #454: cross-stack `Fn::ImportValue` / `Fn::GetStackOutput`
  // detection on Environment + Secrets gates the resolver construction
  // at the CLI layer so literal + same-stack-intrinsic env maps don't
  // pay the extra S3-client / index-load cost.
  it('flags needsCrossStackResolver when an Environment Value is Fn::ImportValue', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        containers: [
          {
            Name: 'app',
            Image: 'nginx:alpine',
            Environment: [
              { Name: 'BUCKET', Value: { 'Fn::ImportValue': 'OtherStack-Bucket' } },
            ],
          },
        ],
      }),
    });
    const needs = detectEcsImageResolutionNeeds(stack);
    expect(needs.needsCrossStackResolver).toBe(true);
    // Cross-stack also implies needsEnvOrSecretSubstitution (the existing
    // sync-pass `--from-state` flow still has to load state before the
    // cross-stack post-pass can do its work).
    expect(needs.needsEnvOrSecretSubstitution).toBe(true);
  });

  it('flags needsCrossStackResolver when a Secret ValueFrom is Fn::GetStackOutput', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        containers: [
          {
            Name: 'app',
            Image: 'nginx:alpine',
            Secrets: [
              {
                Name: 'SHARED_TOKEN',
                ValueFrom: {
                  'Fn::GetStackOutput': {
                    StackName: 'OtherStack',
                    OutputName: 'TokenArn',
                  },
                },
              },
            ],
          },
        ],
      }),
    });
    const needs = detectEcsImageResolutionNeeds(stack);
    expect(needs.needsCrossStackResolver).toBe(true);
    expect(needs.needsEnvOrSecretSubstitution).toBe(true);
  });

  it('does NOT flag needsCrossStackResolver for non-cross-stack intrinsics (plain Ref / Fn::Sub)', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        containers: [
          {
            Name: 'app',
            Image: 'nginx:alpine',
            Environment: [
              { Name: 'TABLE', Value: { Ref: 'MyTable' } },
              { Name: 'REGION_URL', Value: { 'Fn::Sub': 'https://${AWS::Region}.example.com' } },
            ],
            Secrets: [{ Name: 'API_KEY', ValueFrom: { Ref: 'MySecret' } }],
          },
        ],
      }),
    });
    const needs = detectEcsImageResolutionNeeds(stack);
    expect(needs.needsCrossStackResolver).toBe(false);
    // Same-stack intrinsics still flag the sync-pass substitution flag.
    expect(needs.needsEnvOrSecretSubstitution).toBe(true);
  });

  it('does NOT flag needsCrossStackResolver for cross-stack intrinsics on Volumes[].Host.SourcePath (out of scope)', () => {
    // The cross-stack post-pass walks Environment + Secrets only; a
    // cross-stack intrinsic on a volume SourcePath is NOT something
    // `applyCrossStackResolverToTask` re-resolves. Volume cross-stack
    // support would need additional plumbing — confirm we don't promise
    // it via the detector.
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        volumes: [
          {
            Name: 'shared',
            Host: { SourcePath: { 'Fn::ImportValue': 'OtherStack-SharedPath' } },
          },
        ],
      }),
    });
    const needs = detectEcsImageResolutionNeeds(stack);
    expect(needs.needsCrossStackResolver).toBe(false);
    // The intrinsic-shaped SourcePath still flags needsEnvOrSecretSubstitution
    // so the CLI loads state for the sync-pass volume resolver.
    expect(needs.needsEnvOrSecretSubstitution).toBe(true);
  });

  it('does NOT flag needsCrossStackResolver for cross-stack intrinsic in TaskRoleArn (out of scope)', () => {
    // TaskRoleArn / ExecutionRoleArn cross-stack support is NOT wired
    // through `applyCrossStackResolverToTask` — confirm the detector
    // mirrors that boundary.
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        taskRoleArn: { 'Fn::ImportValue': 'OtherStack-RoleArn' },
      }),
    });
    const needs = detectEcsImageResolutionNeeds(stack);
    expect(needs.needsCrossStackResolver).toBe(false);
  });
});

// Issue #291: env-var + secret intrinsic substitution via state.
describe('resolveEcsTaskTarget --from-state env / secret substitution', () => {
  function buildStateResources(): Record<string, ResourceState> {
    return {
      MyTable: {
        physicalId: 'MyDeployedTable123',
        resourceType: 'AWS::DynamoDB::Table',
        properties: {},
        attributes: { Arn: 'arn:aws:dynamodb:us-east-1:123456789012:table/MyDeployedTable123' },
        dependencies: [],
      },
      MySecret: {
        physicalId: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:cdkd-MySecret-abc',
        resourceType: 'AWS::SecretsManager::Secret',
        properties: {},
        attributes: {},
        dependencies: [],
      },
      MyParam: {
        physicalId: '/cdkd/integ/MyParam',
        resourceType: 'AWS::SSM::Parameter',
        properties: {},
        attributes: {},
        dependencies: [],
      },
    };
  }

  it('substitutes Ref / Fn::GetAtt env vars against state', () => {
    const stack = buildStack('S1', {
      MyTable: { Type: 'AWS::DynamoDB::Table', Properties: {} },
      TD: makeTaskDef({
        containers: [
          {
            Name: 'app',
            Image: 'nginx:alpine',
            Environment: [
              { Name: 'TABLE_NAME', Value: { Ref: 'MyTable' } },
              { Name: 'TABLE_ARN', Value: { 'Fn::GetAtt': ['MyTable', 'Arn'] } },
            ],
          },
        ],
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], { stateResources: buildStateResources() });
    expect(r.containers[0]!.environment).toEqual({
      TABLE_NAME: 'MyDeployedTable123',
      TABLE_ARN: 'arn:aws:dynamodb:us-east-1:123456789012:table/MyDeployedTable123',
    });
    expect(r.containers[0]!.warnings).toEqual([]);
  });

  // #3515: the sync pass's two env writes were plain assignments, so an env
  // var named `__proto__` ran Object.prototype's setter and vanished, with no
  // warning. Both are own-key defines now: the literal arm and the
  // state-substituted arm.
  it('keeps env vars named __proto__ on both the literal and the substituted arm (#3515)', () => {
    const literal = buildStack('S1', {
      TD: makeTaskDef({
        containers: JSON.parse(
          '[{"Name":"app","Image":"nginx:alpine","Environment":[{"Name":"__proto__","Value":"lit"}]}]'
        ) as unknown[],
      }),
    });
    const lit = resolveEcsTaskTarget('TD', [literal]).containers[0]!.environment;
    expect(Object.hasOwn(lit, '__proto__')).toBe(true);
    expect(lit['__proto__']).toBe('lit');

    const substituted = buildStack('S1', {
      MyTable: { Type: 'AWS::DynamoDB::Table', Properties: {} },
      TD: makeTaskDef({
        containers: JSON.parse(
          '[{"Name":"app","Image":"nginx:alpine","Environment":[{"Name":"__proto__","Value":{"Ref":"MyTable"}}]}]'
        ) as unknown[],
      }),
    });
    const sub = resolveEcsTaskTarget('TD', [substituted], {
      stateResources: buildStateResources(),
    }).containers[0]!.environment;
    expect(Object.hasOwn(sub, '__proto__')).toBe(true);
    expect(sub['__proto__']).toBe('MyDeployedTable123');
  });

  it('substitutes Fn::Sub env var against state + pseudo parameters', () => {
    const stack = buildStack('S1', {
      MyTable: { Type: 'AWS::DynamoDB::Table', Properties: {} },
      TD: makeTaskDef({
        containers: [
          {
            Name: 'app',
            Image: 'nginx:alpine',
            Environment: [
              { Name: 'ENDPOINT', Value: { 'Fn::Sub': 'https://${MyTable}.${AWS::Region}' } },
            ],
          },
        ],
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      stateResources: buildStateResources(),
      pseudoParameters: { region: 'us-east-1' },
    });
    expect(r.containers[0]!.environment).toEqual({
      ENDPOINT: 'https://MyDeployedTable123.us-east-1',
    });
  });

  it('substitutes Fn::Join env var against state', () => {
    const stack = buildStack('S1', {
      MyTable: { Type: 'AWS::DynamoDB::Table', Properties: {} },
      TD: makeTaskDef({
        containers: [
          {
            Name: 'app',
            Image: 'nginx:alpine',
            Environment: [
              {
                Name: 'JOINED',
                Value: { 'Fn::Join': ['|', [{ Ref: 'MyTable' }, 'literal']] },
              },
            ],
          },
        ],
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], { stateResources: buildStateResources() });
    expect(r.containers[0]!.environment).toEqual({ JOINED: 'MyDeployedTable123|literal' });
  });

  it('resolves Secrets[].ValueFrom Ref to a SecretsManager ARN via state', () => {
    const stack = buildStack('S1', {
      MySecret: { Type: 'AWS::SecretsManager::Secret', Properties: {} },
      TD: makeTaskDef({
        containers: [
          {
            Name: 'app',
            Image: 'nginx:alpine',
            Secrets: [{ Name: 'DB_PASSWORD', ValueFrom: { Ref: 'MySecret' } }],
          },
        ],
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], { stateResources: buildStateResources() });
    expect(r.containers[0]!.secrets).toEqual([
      {
        name: 'DB_PASSWORD',
        valueFrom: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:cdkd-MySecret-abc',
      },
    ]);
  });

  it('resolves Secrets[].ValueFrom Fn::Join (SSM parameter shape) via state + pseudo params', () => {
    // The shape CDK 2.x synthesizes for ecs.Secret.fromSsmParameter(param).
    const stack = buildStack('S1', {
      MyParam: { Type: 'AWS::SSM::Parameter', Properties: {} },
      TD: makeTaskDef({
        containers: [
          {
            Name: 'app',
            Image: 'nginx:alpine',
            Secrets: [
              {
                Name: 'PARAM_VAL',
                ValueFrom: {
                  'Fn::Join': [
                    '',
                    [
                      'arn:',
                      { Ref: 'AWS::Partition' },
                      ':ssm:',
                      { Ref: 'AWS::Region' },
                      ':',
                      { Ref: 'AWS::AccountId' },
                      ':parameter/',
                      { Ref: 'MyParam' },
                    ],
                  ],
                },
              },
            ],
          },
        ],
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      stateResources: buildStateResources(),
      pseudoParameters: {
        accountId: '123456789012',
        region: 'us-east-1',
        partition: 'aws',
        urlSuffix: 'amazonaws.com',
      },
    });
    expect(r.containers[0]!.secrets).toEqual([
      {
        name: 'PARAM_VAL',
        valueFrom: 'arn:aws:ssm:us-east-1:123456789012:parameter//cdkd/integ/MyParam',
      },
    ]);
  });

  it('drops env / secret intrinsics with per-key warnings when state is missing', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        containers: [
          {
            Name: 'app',
            Image: 'nginx:alpine',
            Environment: [{ Name: 'TABLE_NAME', Value: { Ref: 'MyTable' } }],
            Secrets: [{ Name: 'DB_PASSWORD', ValueFrom: { Ref: 'MySecret' } }],
          },
        ],
      }),
    });
    // No context — pre-PR behavior preserved (drop + warn).
    const r = resolveEcsTaskTarget('TD', [stack]);
    expect(r.containers[0]!.environment).toEqual({});
    expect(r.containers[0]!.secrets).toEqual([]);
    expect(r.containers[0]!.warnings).toContain(
      "Environment 'TABLE_NAME' dropped: intrinsic-valued and no deployed state was loaded: deploy the stack and pass --from-state (cdkd-deployed) or --from-cfn-stack (cdk-deployed) to substitute it against that state"
    );
    expect(r.containers[0]!.warnings).toContain(
      "Secret 'DB_PASSWORD' dropped: intrinsic-valued ValueFrom and no deployed state was loaded: deploy the stack and pass --from-state (cdkd-deployed) or --from-cfn-stack (cdk-deployed) to resolve the deployed ARN"
    );
    // go-to-k/cdkd#5756: the runner keeps an --env-vars value for it off argv.
    expect(r.containers[0]!.droppedSecretNames).toEqual(['DB_PASSWORD']);
  });

  it('drops env intrinsic with a per-key reason when state lacks the referenced logical ID', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        containers: [
          {
            Name: 'app',
            Image: 'nginx:alpine',
            Environment: [{ Name: 'TABLE_NAME', Value: { Ref: 'MyMissingTable' } }],
          },
        ],
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], { stateResources: buildStateResources() });
    expect(r.containers[0]!.environment).toEqual({});
    expect(
      r.containers[0]!.warnings.some((w) =>
        /TABLE_NAME.*MyMissingTable.*no record in the state source/.test(w)
      )
    ).toBe(true);
  });
});

// Gap 5 of #286: TaskRoleArn / ExecutionRoleArn as Fn::Join / Fn::Sub
// intrinsics. Verified via real `cdk synth` on 2026-05-12: the typical
// `iam.Role` usage emits `Fn::GetAtt: [..., 'Arn']` (already supported),
// but `iam.Role.fromRoleArn(stack, id, cdk.Fn.join(...))` synthesizes the
// `Fn::Join` shape this PR adds support for.
describe('resolveRoleArn Fn::Join / Fn::Sub intrinsics (Gap 5 of #286)', () => {
  it('resolves Fn::Join TaskRoleArn against state + pseudo parameters', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        taskRoleArn: {
          'Fn::Join': [
            ':',
            [
              'arn:aws:iam:',
              { Ref: 'AWS::AccountId' },
              'role/SomeImportedRoleName',
            ],
          ],
        },
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      stateResources: {},
      pseudoParameters: { accountId: '123456789012' },
    });
    expect(r.taskRoleArn).toBe('arn:aws:iam::123456789012:role/SomeImportedRoleName');
  });

  it('resolves Fn::Sub ExecutionRoleArn against pseudo parameters', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        executionRoleArn: {
          'Fn::Sub': 'arn:aws:iam::${AWS::AccountId}:role/ExecRoleByName',
        },
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      stateResources: {},
      pseudoParameters: { accountId: '123456789012' },
    });
    expect(r.executionRoleArn).toBe('arn:aws:iam::123456789012:role/ExecRoleByName');
  });

  it('returns undefined for Fn::Join TaskRoleArn when no --from-state context is supplied (preserves pre-PR silent-drop)', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        taskRoleArn: {
          'Fn::Join': [
            ':',
            ['arn:aws:iam:', { Ref: 'AWS::AccountId' }, 'role/SomeImportedRoleName'],
          ],
        },
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack]);
    expect(r.taskRoleArn).toBeUndefined();
  });

  it('returns undefined for Fn::Join TaskRoleArn when context cannot resolve every nested ref', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        taskRoleArn: {
          'Fn::Join': [
            ':',
            ['arn:aws:iam:', { Ref: 'AWS::AccountId' }, 'role/Name'],
          ],
        },
      }),
    });
    // pseudoParameters bag is empty — AccountId cannot resolve.
    const r = resolveEcsTaskTarget('TD', [stack], {
      stateResources: {},
      pseudoParameters: {},
    });
    expect(r.taskRoleArn).toBeUndefined();
  });

  it('flags TaskRoleArn Fn::Join in detectEcsImageResolutionNeeds.needsEnvOrSecretSubstitution', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        taskRoleArn: {
          'Fn::Join': [':', ['arn:aws:iam:', { Ref: 'AWS::AccountId' }, 'role/Name']],
        },
      }),
    });
    const needs = detectEcsImageResolutionNeeds(stack);
    expect(needs.needsEnvOrSecretSubstitution).toBe(true);
  });

  it('does NOT flag a Ref/Fn::GetAtt TaskRoleArn as env substitution (needsTaskRoleState carries it)', () => {
    const stack = buildStack('S1', {
      MyRole: {
        Type: 'AWS::IAM::Role',
        Properties: { AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } },
      },
      TD: makeTaskDef({
        taskRoleArn: { 'Fn::GetAtt': ['MyRole', 'Arn'] },
      }),
    });
    const needs = detectEcsImageResolutionNeeds(stack);
    expect(needs.needsEnvOrSecretSubstitution).toBe(false);
    expect(needs.needsTaskRoleState).toBe(true);
  });
});

// go-to-k/cdkd#6189: a same-stack TaskRoleArn reads the deployed role from the
// state record; the logical-id placeholder is only the no-record fallback.
describe('same-stack TaskRoleArn against a state record (go-to-k/cdkd#6189)', () => {
  const role = (props: Record<string, unknown> = {}): TemplateResource => ({
    Type: 'AWS::IAM::Role',
    Properties: { AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] }, ...props },
  });
  const record = (physicalId: string, attributes: Record<string, unknown>): ResourceState =>
    ({
      physicalId,
      resourceType: 'AWS::IAM::Role',
      properties: {},
      attributes,
      dependencies: [],
    }) as ResourceState;
  const deployedArn = 'arn:aws:iam::123456789012:role/S1-TaskRole30FC0FBB-abc123';

  it.each([
    ['Fn::GetAtt', { 'Fn::GetAtt': ['TaskRole30FC0FBB', 'Arn'] }],
    ['Ref', { Ref: 'TaskRole30FC0FBB' }],
  ])('%s: returns the recorded Arn attribute (--from-state)', (_label, ref) => {
    const stack = buildStack('S1', {
      TaskRole30FC0FBB: role(),
      TD: makeTaskDef({ taskRoleArn: ref }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      stateResources: {
        TaskRole30FC0FBB: record('S1-TaskRole30FC0FBB-abc123', { Arn: deployedArn }),
      },
    });
    expect(r.taskRoleArn).toBe(deployedArn);
    expect(r.taskRoleUnresolved).toBeUndefined();
  });

  it('builds the ARN from the physical name when the record has no Arn (--from-cfn-stack)', () => {
    const stack = buildStack('S1', {
      TaskRole30FC0FBB: role(),
      TD: makeTaskDef({ taskRoleArn: { 'Fn::GetAtt': ['TaskRole30FC0FBB', 'Arn'] } }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      stateResources: { TaskRole30FC0FBB: record('S1-TaskRole30FC0FBB-abc123', {}) },
    });
    expect(r.taskRoleArn).toBe(
      `arn:${TASK_ROLE_PARTITION_PLACEHOLDER}:iam::${TASK_ROLE_ACCOUNT_PLACEHOLDER}:role/S1-TaskRole30FC0FBB-abc123`
    );
    expect(r.taskRoleUnresolved).toBeUndefined();
  });

  it.each([
    ['/svc/', 'role/svc/Name'],
    ['/', 'role/Name'],
    [undefined, 'role/Name'],
  ])('reads the template Path %j into the name-built ARN', (path, tail) => {
    const stack = buildStack('S1', {
      R: role(path === undefined ? {} : { Path: path }),
      TD: makeTaskDef({ taskRoleArn: { Ref: 'R' } }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      stateResources: { R: record('Name', {}) },
    });
    expect(r.taskRoleArn).toBe(
      `arn:${TASK_ROLE_PARTITION_PLACEHOLDER}:iam::${TASK_ROLE_ACCOUNT_PLACEHOLDER}:${tail}`
    );
    expect(r.taskRoleUnresolved).toBeUndefined();
  });

  it.each([['no-slashes'], [{ Ref: 'PathParam' }]])(
    'refuses to build the ARN from a non-literal Path %j and says so',
    (path) => {
      const stack = buildStack('S1', {
        R: role({ Path: path }),
        TD: makeTaskDef({ taskRoleArn: { Ref: 'R' } }),
      });
      const r = resolveEcsTaskTarget('TD', [stack], {
        stateResources: { R: record('Name', {}) },
      });
      expect(r.taskRoleArn).toBe(
        `arn:${TASK_ROLE_PARTITION_PLACEHOLDER}:iam::${TASK_ROLE_ACCOUNT_PLACEHOLDER}:role/R`
      );
      expect(r.taskRoleUnresolved).toEqual({ logicalId: 'R', reason: 'path-not-literal' });
    }
  );

  it('a recorded role whose name IS its logical id is not flagged', () => {
    const stack = buildStack('S1', {
      TaskRole: role({ RoleName: 'TaskRole' }),
      TD: makeTaskDef({ taskRoleArn: { Ref: 'TaskRole' } }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      stateResources: { TaskRole: record('TaskRole', {}) },
    });
    expect(r.taskRoleUnresolved).toBeUndefined();
  });

  it('ignoreStateForRoles resolves the roles without the record', () => {
    const stack = buildStack('S1', {
      TaskRole30FC0FBB: role(),
      TD: makeTaskDef({ taskRoleArn: { 'Fn::GetAtt': ['TaskRole30FC0FBB', 'Arn'] } }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      stateResources: {
        TaskRole30FC0FBB: record('S1-TaskRole30FC0FBB-abc123', { Arn: deployedArn }),
      },
      ignoreStateForRoles: true,
    });
    expect(r.taskRoleUnresolved).toEqual({ logicalId: 'TaskRole30FC0FBB', reason: 'no-record' });
  });

  it('ignoreStateForRoles keeps resolving a Fn::Sub role ARN over pseudo parameters', () => {
    const stack = buildStack('S1', {
      TaskRole30FC0FBB: role(),
      TD: makeTaskDef({
        taskRoleArn: { 'Fn::Sub': 'arn:${AWS::Partition}:iam::${AWS::AccountId}:role/Fixed' },
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      stateResources: {
        TaskRole30FC0FBB: record('S1-TaskRole30FC0FBB-abc123', { Arn: deployedArn }),
      },
      pseudoParameters: { accountId: '123456789012', partition: 'aws' },
      ignoreStateForRoles: true,
    });
    expect(r.taskRoleArn).toBe('arn:aws:iam::123456789012:role/Fixed');
  });

  it('keeps the logical-id placeholder and flags it when the record lacks the role', () => {
    const stack = buildStack('S1', {
      TaskRole30FC0FBB: role(),
      TD: makeTaskDef({ taskRoleArn: { 'Fn::GetAtt': ['TaskRole30FC0FBB', 'Arn'] } }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], { stateResources: {} });
    expect(r.taskRoleArn).toBe(
      `arn:${TASK_ROLE_PARTITION_PLACEHOLDER}:iam::${TASK_ROLE_ACCOUNT_PLACEHOLDER}:role/TaskRole30FC0FBB`
    );
    expect(r.taskRoleUnresolved).toEqual({ logicalId: 'TaskRole30FC0FBB', reason: 'no-record' });
  });

  it('flags the placeholder with no state source at all', () => {
    const stack = buildStack('S1', {
      MyRole: role(),
      TD: makeTaskDef({ taskRoleArn: { Ref: 'MyRole' } }),
    });
    const r = resolveEcsTaskTarget('TD', [stack]);
    expect(r.taskRoleUnresolved).toEqual({ logicalId: 'MyRole', reason: 'no-state' });
  });

  it('does not flag a literal TaskRoleArn, and the ExecutionRoleArn reads state too', () => {
    const stack = buildStack('S1', {
      Exec: role(),
      TD: makeTaskDef({
        taskRoleArn: 'arn:aws:iam::111111111111:role/Literal',
        executionRoleArn: { 'Fn::GetAtt': ['Exec', 'Arn'] },
      }),
    });
    const execArn = 'arn:aws:iam::123456789012:role/S1-Exec-xyz';
    const r = resolveEcsTaskTarget('TD', [stack], {
      stateResources: { Exec: record('S1-Exec-xyz', { Arn: execArn }) },
    });
    expect(r.taskRoleUnresolved).toBeUndefined();
    expect(r.executionRoleArn).toBe(execArn);
  });

  it('needsTaskRoleState is false for a literal or non-role TaskRoleArn', () => {
    const literal = buildStack('S1', {
      TD: makeTaskDef({ taskRoleArn: 'arn:aws:iam::111111111111:role/Literal' }),
    });
    const bucket = buildStack('S2', {
      B: { Type: 'AWS::S3::Bucket', Properties: {} },
      TD: makeTaskDef({ taskRoleArn: { Ref: 'B' } }),
    });
    expect(detectEcsImageResolutionNeeds(literal).needsTaskRoleState).toBe(false);
    expect(detectEcsImageResolutionNeeds(bucket).needsTaskRoleState).toBe(false);
  });
});

// Gap 6 of #286: Volumes[].Host.SourcePath as a CFn intrinsic. Verified
// via real `cdk synth` on 2026-05-12 against `new ecs.Ec2TaskDefinition({
// volumes: [{ name, host: { sourcePath: cdk.Fn.sub('...') } }] })`.
describe('parseVolume intrinsic Host.SourcePath (Gap 6 of #286)', () => {
  it('flat-string SourcePath still resolves to an absolute hostPath', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        volumes: [{ Name: 'plain', Host: { SourcePath: '/data' } }],
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack]);
    expect(r.volumes[0]?.kind).toBe('host');
    expect((r.volumes[0] as { hostPath?: string }).hostPath).toBe('/data');
  });

  it('substitutes Fn::Sub Host.SourcePath against pseudo parameters', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        volumes: [
          {
            Name: 'subbed',
            Host: { SourcePath: { 'Fn::Sub': '/data/${AWS::Region}/shared' } },
          },
        ],
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      stateResources: {},
      pseudoParameters: { region: 'us-east-1' },
    });
    expect((r.volumes[0] as { hostPath?: string }).hostPath).toBe('/data/us-east-1/shared');
  });

  it('substitutes Fn::Join Host.SourcePath against pseudo parameters', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        volumes: [
          {
            Name: 'joined',
            Host: {
              SourcePath: {
                'Fn::Join': ['/', ['/data', { Ref: 'AWS::Region' }, 'shared']],
              },
            },
          },
        ],
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      stateResources: {},
      pseudoParameters: { region: 'us-east-1' },
    });
    expect((r.volumes[0] as { hostPath?: string }).hostPath).toBe('/data/us-east-1/shared');
  });

  it('substitutes Ref Host.SourcePath against state', () => {
    const stack = buildStack('S1', {
      MyParam: { Type: 'AWS::SSM::Parameter', Properties: {} },
      TD: makeTaskDef({
        volumes: [
          {
            Name: 'parambacked',
            Host: { SourcePath: { Ref: 'MyParam' } },
          },
        ],
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      stateResources: {
        MyParam: {
          physicalId: '/host/shared/path',
          resourceType: 'AWS::SSM::Parameter',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    });
    expect((r.volumes[0] as { hostPath?: string }).hostPath).toBe('/host/shared/path');
  });

  it('hard-errors when Host.SourcePath is an intrinsic but no --from-state context is supplied', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        volumes: [
          {
            Name: 'subbed',
            Host: { SourcePath: { 'Fn::Sub': '/data/${AWS::Region}' } },
          },
        ],
      }),
    });
    expect(() => resolveEcsTaskTarget('TD', [stack])).toThrow(
      /Host\.SourcePath is a CFn intrinsic.*Pass --from-state/
    );
  });

  it('hard-errors when an intrinsic Host.SourcePath cannot be resolved against the supplied context', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        volumes: [
          {
            Name: 'subbed',
            Host: { SourcePath: { 'Fn::Sub': '/data/${AWS::Region}' } },
          },
        ],
      }),
    });
    // pseudoParameters.region missing — substitution fails.
    expect(() =>
      resolveEcsTaskTarget('TD', [stack], { stateResources: {}, pseudoParameters: {} })
    ).toThrow(/Host\.SourcePath could not be resolved/);
  });

  it('hard-errors when Host.SourcePath is a non-string non-object value', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        volumes: [{ Name: 'badtype', Host: { SourcePath: 12345 } }],
      }),
    });
    expect(() => resolveEcsTaskTarget('TD', [stack])).toThrow(
      /Host\.SourcePath must be a string or a CFn intrinsic/
    );
  });

  it('flags intrinsic Host.SourcePath in detectEcsImageResolutionNeeds.needsEnvOrSecretSubstitution', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        volumes: [
          {
            Name: 'subbed',
            Host: { SourcePath: { 'Fn::Sub': '/data/${AWS::Region}' } },
          },
        ],
      }),
    });
    const needs = detectEcsImageResolutionNeeds(stack);
    expect(needs.needsEnvOrSecretSubstitution).toBe(true);
  });

  it('does NOT flag a flat-string Host.SourcePath', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        volumes: [{ Name: 'plain', Host: { SourcePath: '/data' } }],
      }),
    });
    const needs = detectEcsImageResolutionNeeds(stack);
    expect(needs.needsEnvOrSecretSubstitution).toBe(false);
  });
});

describe('custom-named cdkd asset repo classification (issue #1025)', () => {
  const pseudo = {
    accountId: '123456789012',
    region: 'us-east-1',
    partition: 'aws',
    urlSuffix: 'amazonaws.com',
  };

  it('classifies an Fn::Sub placeholder-host URI targeting the marker-named repo as cdk-asset', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image: {
          'Fn::Sub':
            '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/my-custom-repo:abcdef1234567890',
        },
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      pseudoParameters: pseudo,
      cdkAssetContainerRepo: 'my-custom-repo',
    });
    const img = r.containers[0]!.image;
    expect(img.kind).toBe('cdk-asset');
    if (img.kind === 'cdk-asset') {
      expect(img.assetHash).toBe('abcdef1234567890');
    }
  });

  it('classifies the same URI WITHOUT the marker context as ecr (post-substitution)', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image: {
          'Fn::Sub':
            '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/my-custom-repo:abcdef1234567890',
        },
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], { pseudoParameters: pseudo });
    const img = r.containers[0]!.image;
    expect(img.kind).toBe('ecr');
    if (img.kind === 'ecr') {
      expect(img.uri).toBe(
        '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-custom-repo:abcdef1234567890'
      );
    }
  });

  it('classifies a concrete literal URI targeting the marker-named repo as cdk-asset', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image: '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-custom-repo:abc1234567',
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      cdkAssetContainerRepo: 'my-custom-repo',
    });
    const img = r.containers[0]!.image;
    expect(img.kind).toBe('cdk-asset');
    if (img.kind === 'cdk-asset') {
      expect(img.assetHash).toBe('abc1234567');
    }
  });

  it('matches the combined name:tag@digest form Docker accepts (digest stripped first, then tag)', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image:
          '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-custom-repo:1.0@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      cdkAssetContainerRepo: 'my-custom-repo',
    });
    expect(r.containers[0]!.image.kind).toBe('cdk-asset');
  });

  it('matches a namespaced repo name (contains /) with a trailing tag', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image: '123456789012.dkr.ecr.us-east-1.amazonaws.com/team/assets-repo:abc1234567',
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      cdkAssetContainerRepo: 'team/assets-repo',
    });
    expect(r.containers[0]!.image.kind).toBe('cdk-asset');
  });

  it('does NOT match a different repo name in the marker context (stays ecr)', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image: '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-custom-repo:abc1234567',
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      cdkAssetContainerRepo: 'some-other-repo',
    });
    expect(r.containers[0]!.image.kind).toBe('ecr');
  });

  it('does NOT classify a non-ECR public image as cdk-asset even when its path matches the marker name (host guard)', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({ image: 'docker.io/nginx/foo:latest' }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      cdkAssetContainerRepo: 'nginx/foo',
    });
    expect(r.containers[0]!.image.kind).toBe('public');
  });

  it('still classifies the conventional cdkd-container-assets- shape with no marker context', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image:
          '123456789012.dkr.ecr.us-east-1.amazonaws.com/cdkd-container-assets-123456789012-us-east-1:deadbeefcafe',
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack]);
    const img = r.containers[0]!.image;
    expect(img.kind).toBe('cdk-asset');
    if (img.kind === 'cdk-asset') {
      expect(img.assetHash).toBe('deadbeefcafe');
    }
  });

  it('still classifies the CDK-bootstrap cdk-<qualifier>-container-assets- shape with no marker context', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image:
          '123456789012.dkr.ecr.us-east-1.amazonaws.com/cdk-hnb659fds-container-assets-123456789012-us-east-1:deadbeefcafe',
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack]);
    expect(r.containers[0]!.image.kind).toBe('cdk-asset');
  });

  it('matches the marker-named repo through a trailing @<digest>', () => {
    const stack = buildStack('S1', {
      TD: makeTaskDef({
        image:
          '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-custom-repo@sha256:0123456789abcdef',
      }),
    });
    const r = resolveEcsTaskTarget('TD', [stack], {
      cdkAssetContainerRepo: 'my-custom-repo',
    });
    expect(r.containers[0]!.image.kind).toBe('cdk-asset');
  });

  // Issue #1846: the host test behind the marker-named repo match used to be the
  // case-sensitive substring `.dkr.ecr.`, so every FIPS / dual-stack form and an
  // upper-cased host missed the local asset path and fell through to an ECR pull.
  describe('every ECR host form reaches the marker-named repo match (issue #1846)', () => {
    it.each([
      ['FIPS', '123456789012.dkr.ecr-fips.us-east-1.amazonaws.com'],
      ['dual-stack', '123456789012.dkr-ecr.us-east-1.on.aws'],
      ['dual-stack FIPS', '123456789012.dkr-ecr-fips.us-gov-west-1.on.aws'],
      ['upper-cased plain', '123456789012.DKR.ECR.US-EAST-1.AMAZONAWS.COM'],
      ['China partition plain', '123456789012.dkr.ecr.cn-north-1.amazonaws.com.cn'],
    ])('classifies the %s host form as cdk-asset with the marker context', (_label, host) => {
      const stack = buildStack('S1', {
        TD: makeTaskDef({ image: `${host}/my-custom-repo:abc1234567` }),
      });
      const r = resolveEcsTaskTarget('TD', [stack], { cdkAssetContainerRepo: 'my-custom-repo' });
      const img = r.containers[0]!.image;
      expect(img.kind).toBe('cdk-asset');
      if (img.kind === 'cdk-asset') expect(img.assetHash).toBe('abc1234567');
      expect(detectEcsImageResolutionNeeds(stack).needsAssetRepoMarker).toBe(true);
    });

    it('keeps tolerating an unresolved dual-stack placeholder host', () => {
      const stack = buildStack('S1', {
        TD: makeTaskDef({
          image: {
            'Fn::Sub': '${AWS::AccountId}.dkr-ecr.${AWS::Region}.on.aws/my-custom-repo:abcdef1234567890',
          },
        }),
      });
      expect(detectEcsImageResolutionNeeds(stack).needsAssetRepoMarker).toBe(true);
      const r = resolveEcsTaskTarget('TD', [stack], {
        pseudoParameters: pseudo,
        cdkAssetContainerRepo: 'my-custom-repo',
      });
      expect(r.containers[0]!.image).toEqual({ kind: 'cdk-asset', assetHash: 'abcdef1234567890' });
    });

    it('classifies a dual-stack RepositoryUri from state through the second site (classifyResolvedImage)', () => {
      const stack = buildStack('S1', {
        MyRepo: { Type: 'AWS::ECR::Repository', Properties: {} },
        TD: makeTaskDef({ image: { 'Fn::GetAtt': ['MyRepo', 'RepositoryUri'] } }),
      });
      const stateResources: Record<string, ResourceState> = {
        MyRepo: {
          physicalId: 'my-custom-repo',
          resourceType: 'AWS::ECR::Repository',
          properties: {},
          attributes: { RepositoryUri: '123456789012.dkr-ecr.us-east-1.on.aws/my-custom-repo' },
          dependencies: [],
        },
      };
      const withMarker = resolveEcsTaskTarget('TD', [stack], {
        stateResources,
        cdkAssetContainerRepo: 'my-custom-repo',
      });
      expect(withMarker.containers[0]!.image.kind).toBe('cdk-asset');
      const withoutMarker = resolveEcsTaskTarget('TD', [stack], { stateResources });
      expect(withoutMarker.containers[0]!.image).toMatchObject({ kind: 'ecr', region: 'us-east-1' });
    });

    it('still pulls a FIPS host as ecr when the repo is not the marker-named one', () => {
      const stack = buildStack('S1', {
        TD: makeTaskDef({
          image: '123456789012.dkr.ecr-fips.us-east-1.amazonaws.com/my-custom-repo:abc1234567',
        }),
      });
      const r = resolveEcsTaskTarget('TD', [stack], { cdkAssetContainerRepo: 'some-other-repo' });
      expect(r.containers[0]!.image).toMatchObject({ kind: 'ecr', region: 'us-east-1' });
    });

    it.each([
      ['a label glued to a longer label', '123456789012.xdkr-ecr.us-east-1.on.aws'],
      ['an underscore spelling', '123456789012.dkr_ecr.us-east-1.amazonaws.com'],
      ['a non-ECR registry', 'registry.example.com'],
    ])('does NOT treat %s as an ECR host', (_label, host) => {
      const stack = buildStack('S1', {
        TD: makeTaskDef({ image: `${host}/my-custom-repo:abc1234567` }),
      });
      const r = resolveEcsTaskTarget('TD', [stack], { cdkAssetContainerRepo: 'my-custom-repo' });
      expect(r.containers[0]!.image.kind).toBe('public');
      expect(detectEcsImageResolutionNeeds(stack).needsAssetRepoMarker).toBe(false);
    });
  });

  describe('detectEcsImageResolutionNeeds.needsAssetRepoMarker', () => {
    it('flags a non-conventional ECR image (concrete host)', () => {
      const stack = buildStack('S1', {
        TD: makeTaskDef({
          image: '123456789012.dkr.ecr.us-east-1.amazonaws.com/my-custom-repo:abc1234567',
        }),
      });
      const needs = detectEcsImageResolutionNeeds(stack);
      expect(needs.needsAssetRepoMarker).toBe(true);
    });

    it('flags a non-conventional ECR image (Fn::Sub placeholder host)', () => {
      const stack = buildStack('S1', {
        TD: makeTaskDef({
          image: {
            'Fn::Sub':
              '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/my-custom-repo:abc1234567',
          },
        }),
      });
      const needs = detectEcsImageResolutionNeeds(stack);
      expect(needs.needsAssetRepoMarker).toBe(true);
    });

    it('does NOT flag conventional cdk-asset shapes', () => {
      const stack = buildStack('S1', {
        A: makeTaskDef({
          image:
            '123456789012.dkr.ecr.us-east-1.amazonaws.com/cdkd-container-assets-123456789012-us-east-1:deadbeefcafe',
        }),
        B: makeTaskDef({
          image: {
            'Fn::Sub':
              '${AWS::AccountId}.dkr.ecr.${AWS::Region}.${AWS::URLSuffix}/cdk-hnb659fds-container-assets-${AWS::AccountId}-${AWS::Region}:deadbeefcafe',
          },
        }),
      });
      const needs = detectEcsImageResolutionNeeds(stack);
      expect(needs.needsAssetRepoMarker).toBe(false);
    });

    it('does NOT flag public images', () => {
      const stack = buildStack('S1', {
        A: makeTaskDef({ image: 'nginx:alpine' }),
        B: makeTaskDef({ image: 'docker.io/nginx/foo:latest' }),
        C: makeTaskDef({ image: 'public.ecr.aws/nginx/nginx:alpine' }),
      });
      const needs = detectEcsImageResolutionNeeds(stack);
      expect(needs.needsAssetRepoMarker).toBe(false);
    });
  });
});

describe('resolveEcsTaskTarget: a construct path under a CDK Stage (go-to-k/cdkd#3953)', () => {
  function stageStack(stackName: string, displayName: string, logicalId: string): StackInfo {
    return {
      ...buildStack(stackName, {
        [logicalId]: makeTaskDef({ cdkPath: `${displayName}/TD/Resource` }),
      }),
      displayName,
    };
  }

  it('resolves a path in a stack under a Stage', () => {
    const api = stageStack('MyStage-Api', 'MyStage/Api', 'ApiTD');
    const top = stageStack('Top', 'Top', 'TopTD');
    expect(resolveEcsTaskTarget('MyStage/Api/TD', [top, api]).taskDefinitionLogicalId).toBe('ApiTD');
  });

  it('resolves a path under a NESTED Stage by the longest prefix', () => {
    const outer = stageStack('Outer', 'Outer', 'OuterTD');
    const inner = stageStack('Outer-Inner-Api', 'Outer/Inner/Api', 'InnerTD');
    expect(
      resolveEcsTaskTarget('Outer/Inner/Api/TD', [outer, inner]).taskDefinitionLogicalId
    ).toBe('InnerTD');
  });

  it('does not let a stack claim a sibling whose name it prefixes', () => {
    const api = stageStack('MyStage-Api', 'MyStage/Api', 'ApiTD');
    const v2 = stageStack('MyStage-ApiV2', 'MyStage/ApiV2', 'V2TD');
    expect(resolveEcsTaskTarget('MyStage/ApiV2/TD', [api, v2]).taskDefinitionLogicalId).toBe(
      'V2TD'
    );
  });

  it('leaves the Stack:LogicalId form on the stack pattern it names', () => {
    const api = stageStack('MyStage-Api', 'MyStage/Api', 'ApiTD');
    const top = stageStack('Top', 'Top', 'TopTD');
    expect(resolveEcsTaskTarget('MyStage-Api:ApiTD', [top, api]).taskDefinitionLogicalId).toBe(
      'ApiTD'
    );
    // The stack a colon form NAMES wins even when its path part starts with
    // another stack's path.
    expect(() => resolveEcsTaskTarget('Top:MyStage/Api/TD', [top, api])).toThrow(
      /did not match any ECS task definition in Top\./
    );
  });

  it('still routes a head no stack path prefixes through the stack matcher', () => {
    // A wildcard head selects the stack through matchStacks as before; the
    // path itself is then matched literally, so it names no task there.
    const api = stageStack('MyStage-Api', 'MyStage/Api', 'ApiTD');
    const top = stageStack('Top', 'Top', 'TopTD');
    expect(() => resolveEcsTaskTarget('To*/TD', [api, top])).toThrow(
      /did not match any ECS task definition in Top\./
    );
  });
});
