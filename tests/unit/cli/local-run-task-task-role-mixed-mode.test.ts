import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { setActiveWorkloadAwsWiring, setAwsEmulatorServiceRouting } from 'cdk-local/internal';
import {
  buildEcsImageResolutionContext,
  taskRoleRecordIsEmulatorSide,
} from '../../../src/cli/commands/local-run-task/image-context.js';
import { resolveEcsTaskTarget } from '../../../src/local/ecs-task-resolver.js';
import { taskRoleNameIsLogicalIdWarning } from '../../../src/cli/commands/local-run-task/stack-account.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';

/**
 * go-to-k/cdkd#6189 in AWS Emulator mixed mode: the task role is assumed in
 * real AWS, so the state record's role is used only when its IAM resources are
 * real AWS's too (IAM excepted under `Parameters`).
 */

const EMULATOR_URL = 'https://127.0.0.1:9297';

function mixedWiring(realServices: string[]): Parameters<typeof setActiveWorkloadAwsWiring>[0] {
  // The routing cdk-local consults per service; activation installs it beside the wiring.
  setAwsEmulatorServiceRouting({
    realServices,
    override: { endpoint: EMULATOR_URL },
    envOverrides: undefined,
  } as unknown as Parameters<typeof setAwsEmulatorServiceRouting>[0]);
  return {
    mode: 'forward',
    env: { AWS_ENDPOINT_URL: 'https://127.0.0.1:47297' },
    scrubEnvKeys: [],
    mounts: [],
    loopbackPorts: [9297, 47297],
    probeHealth: true,
    mixed: {
      realServices,
      emulatorEndpoint: { url: EMULATOR_URL, hostname: '127.0.0.1', port: 9297, loopback: true },
      resignPort: 47297,
      resignEndpoint: 'https://127.0.0.1:47297',
      emulatorCredentials: { accessKeyId: 'emulator-key', secretAccessKey: 'emulator-secret' },
      region: 'us-east-1',
      resignConfigHostPath: '/tmp/cdkd-unit-resign/resign.json',
      emulatorClientOverride: {
        endpoint: EMULATOR_URL,
        credentials: { accessKeyId: 'emulator-key', secretAccessKey: 'emulator-secret' },
      },
    },
    dispose: () => {},
  } as unknown as Parameters<typeof setActiveWorkloadAwsWiring>[0];
}

const STACK: StackInfo = {
  stackName: 'Cdkd6189Stack',
  displayName: 'Cdkd6189Stack',
  artifactId: 'Cdkd6189Stack',
  region: 'us-east-1',
  dependencyNames: [],
  template: {
    Resources: {
      TaskRole30FC0FBB: {
        Type: 'AWS::IAM::Role',
        Properties: { AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [] } },
      },
      TaskDef: {
        Type: 'AWS::ECS::TaskDefinition',
        Properties: {
          TaskRoleArn: { 'Fn::GetAtt': ['TaskRole30FC0FBB', 'Arn'] },
          ContainerDefinitions: [
            {
              Name: 'app',
              Image: 'public.ecr.aws/nginx/nginx:alpine',
              // An env intrinsic: state is loaded for it whatever the role does.
              Environment: [{ Name: 'ROLE', Value: { Ref: 'TaskRole30FC0FBB' } }],
            },
          ],
        },
      },
    },
  },
} as unknown as StackInfo;

const EMULATOR_ARN = 'arn:aws:iam::000000000000:role/Cdkd6189Stack-TaskRole30FC0FBB-emu';

/**
 * `realSideLogicalIds`: the record's provenance (go-to-k/cdkd#8382), as
 * cdk-local's mixed-mode providers set it; `null` leaves it unknown.
 */
function provider(realSideLogicalIds: string[] | null = ['TaskRole30FC0FBB']) {
  return {
    load: vi.fn().mockResolvedValue({
      region: 'us-east-1',
      ...(realSideLogicalIds !== null && { realSideLogicalIds }),
      resources: {
        TaskRole30FC0FBB: {
          physicalId: 'Cdkd6189Stack-TaskRole30FC0FBB-emu',
          resourceType: 'AWS::IAM::Role',
          properties: {},
          attributes: { Arn: EMULATOR_ARN },
          dependencies: [],
        },
      },
    }),
    buildCrossStackResolver: vi.fn(),
    dispose: vi.fn(),
  };
}

afterEach(() => {
  setActiveWorkloadAwsWiring(undefined);
  setAwsEmulatorServiceRouting(undefined);
});

describe('bare --assume-task-role in AWS Emulator mixed mode (go-to-k/cdkd#6189)', () => {
  it('IAM on the emulator: the record is not used for the role, and the fallback says why', async () => {
    setActiveWorkloadAwsWiring(mixedWiring(['STS']));
    expect(taskRoleRecordIsEmulatorSide()).toBe(true);
    const { context } = await buildEcsImageResolutionContext(STACK, provider() as never, {
      assumeTaskRole: true,
    } as never);
    // State is still loaded for the env intrinsic...
    expect(context?.stateResources).toBeDefined();
    // ...but the role keeps the placeholder rather than the emulator's ARN.
    const task = resolveEcsTaskTarget('Cdkd6189Stack:TaskDef', [STACK], context);
    expect(task.taskRoleArn).not.toBe(EMULATOR_ARN);
    expect(task.taskRoleUnresolved).toEqual({ logicalId: 'TaskRole30FC0FBB', reason: 'no-record' });
  });

  it('IAM excepted under Parameters: the record names the role', async () => {
    setActiveWorkloadAwsWiring(mixedWiring(['STS', 'IAM']));
    expect(taskRoleRecordIsEmulatorSide()).toBe(false);
    const { context } = await buildEcsImageResolutionContext(STACK, provider() as never, {
      assumeTaskRole: true,
    } as never);
    const task = resolveEcsTaskTarget('Cdkd6189Stack:TaskDef', [STACK], context);
    expect(task.taskRoleArn).toBe(EMULATOR_ARN);
    expect(task.taskRoleUnresolved).toBeUndefined();
  });

  it.each([
    ['unknown provenance', null],
    ['the role record is the emulator copy', [] as string[]],
  ])(
    'IAM excepted, %s: the record is not used, and the fallback says why (go-to-k/cdkd#8382)',
    async (_name, realSide) => {
      setActiveWorkloadAwsWiring(mixedWiring(['STS', 'IAM']));
      const { context } = await buildEcsImageResolutionContext(STACK, provider(realSide) as never, {
        assumeTaskRole: true,
      } as never);
      const task = resolveEcsTaskTarget('Cdkd6189Stack:TaskDef', [STACK], context);
      expect(task.taskRoleArn).not.toBe(EMULATOR_ARN);
      expect(task.taskRoleUnresolved).toEqual({ logicalId: 'TaskRole30FC0FBB', reason: 'no-record' });
      expect(taskRoleNameIsLogicalIdWarning('TaskRole30FC0FBB', 'mixed-mode-unverified')).toContain(
        'came from real AWS'
      );
    }
  );

  it('IAM on the emulator: no state is loaded for the role alone', async () => {
    setActiveWorkloadAwsWiring(mixedWiring(['STS']));
    const roleOnly = structuredClone(STACK);
    const td = roleOnly.template.Resources!['TaskDef']!.Properties as Record<string, unknown>;
    td['ContainerDefinitions'] = [{ Name: 'app', Image: 'public.ecr.aws/nginx/nginx:alpine' }];
    const p = provider();
    await buildEcsImageResolutionContext(roleOnly, p as never, { assumeTaskRole: true } as never);
    expect(p.load).not.toHaveBeenCalled();
    setActiveWorkloadAwsWiring(mixedWiring(['STS', 'IAM']));
    await buildEcsImageResolutionContext(roleOnly, p as never, { assumeTaskRole: true } as never);
    expect(p.load).toHaveBeenCalledTimes(1);
  });

  it('outside mixed mode the record is always the right side', () => {
    expect(taskRoleRecordIsEmulatorSide()).toBe(false);
  });
});

/**
 * go-to-k/cdkd#8382: a composite TaskRoleArn (`Fn::Join` / `Fn::Sub`) over a
 * state record is held to the same rule as a `Ref`: in mixed mode every record
 * it reads must be proven to come from real AWS, whatever its type, or the bare
 * `--assume-task-role` gets no ARN (`taskRoleUnproven`).
 */
describe.each([
  [
    'Fn::Join',
    { 'Fn::Join': ['', ['arn:aws:iam::111111111111:role/', { 'Fn::GetAtt': ['Names', 'RoleName'] }]] },
  ],
  ['Fn::Sub', { 'Fn::Sub': 'arn:aws:iam::111111111111:role/${Names.RoleName}' }],
])('a %s task role over a custom resource attribute in mixed mode (#8382)', (_name, roleArn) => {
  const stack = () => {
    const s = structuredClone(STACK);
    s.template.Resources!['Names'] = { Type: 'Custom::Names', Properties: {} };
    const td = s.template.Resources!['TaskDef']!.Properties as Record<string, unknown>;
    td['TaskRoleArn'] = roleArn;
    return s;
  };
  const withRecord = (realSideLogicalIds: string[] | null) => {
    const p = provider(realSideLogicalIds);
    p.load.mockResolvedValue({
      region: 'us-east-1',
      ...(realSideLogicalIds !== null && { realSideLogicalIds }),
      resources: {
        Names: {
          physicalId: 'names',
          resourceType: 'Custom::Names',
          properties: {},
          attributes: { RoleName: 'emulator-role' },
          dependencies: [],
        },
      },
    });
    return p;
  };

  it.each([
    ['the record is the emulator copy', [] as string[]],
    ['provenance unknown', null],
  ])('%s: no ARN, and the task role is marked unproven', async (_n, realSide) => {
    setActiveWorkloadAwsWiring(mixedWiring(['STS', 'IAM']));
    const { context } = await buildEcsImageResolutionContext(stack(), withRecord(realSide) as never, {
      assumeTaskRole: true,
    } as never);
    const task = resolveEcsTaskTarget('Cdkd6189Stack:TaskDef', [stack()], context);
    expect(task.taskRoleArn).toBeUndefined();
    expect(task.taskRoleUnproven).toBe(true);
  });

  it('the record proven real: the ARN resolves', async () => {
    setActiveWorkloadAwsWiring(mixedWiring(['STS', 'IAM']));
    const { context } = await buildEcsImageResolutionContext(stack(), withRecord(['Names']) as never, {
      assumeTaskRole: true,
    } as never);
    const task = resolveEcsTaskTarget('Cdkd6189Stack:TaskDef', [stack()], context);
    expect(task.taskRoleArn).toBe('arn:aws:iam::111111111111:role/emulator-role');
    expect(task.taskRoleUnproven).toBeUndefined();
  });

  it('the bare flag warns that it assumes no task role', () => {
    expect(
      taskRoleNameIsLogicalIdWarning('TaskDef', 'mixed-mode-unverified-expression')
    ).toContain('assumes no task role');
  });
});

describe('a Fn::Join task role over an SSM-typed parameter in mixed mode (#8382)', () => {
  // A parameter carries no provenance: its value may be read from the
  // emulator's SSM, so a role expression gets none in mixed mode.
  const stack = () => {
    const s = structuredClone(STACK);
    (s.template as unknown as Record<string, unknown>)["Parameters"] = {
      RoleNameParam: { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/app/role' },
    };
    const td = s.template.Resources!['TaskDef']!.Properties as Record<string, unknown>;
    td['TaskRoleArn'] = {
      'Fn::Join': ['', ['arn:aws:iam::111111111111:role/', { Ref: 'RoleNameParam' }]],
    };
    return s;
  };
  const context = { stateResources: {}, stateParameters: { RoleNameParam: 'emulator-role' } };

  it('mixed mode: no ARN, and the task role is marked unproven', () => {
    setActiveWorkloadAwsWiring(mixedWiring(['STS', 'IAM']));
    const task = resolveEcsTaskTarget('Cdkd6189Stack:TaskDef', [stack()], {
      ...context,
      stateRealSideLogicalIds: [],
    } as never);
    expect(task.taskRoleArn).toBeUndefined();
    expect(task.taskRoleUnproven).toBe(true);
  });

  it('outside mixed mode the parameter resolves the ARN', () => {
    const task = resolveEcsTaskTarget('Cdkd6189Stack:TaskDef', [stack()], context as never);
    expect(task.taskRoleArn).toBe('arn:aws:iam::111111111111:role/emulator-role');
  });

  it('with no state source the mixed-mode warning names the state flags, not a record', () => {
    const text = taskRoleNameIsLogicalIdWarning('TaskRole30FC0FBB', 'mixed-mode-no-state-source');
    expect(text).toContain('--from-cfn-stack');
    expect(text).toContain('assumes no task role');
    expect(text).not.toContain('state source does not show');
  });
});
