import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import {
  runWithRealAws,
  setAwsEndpointOverrideSource,
} from '../../../src/utils/aws-client-defaults.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import {
  noteWrittenSecretVersion,
  writtenSecretVersion,
} from '../../../src/provisioning/secret-written-versions.js';
import { ConsoleLogger } from '../../../src/utils/logger.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';
import {
  withStackRecords,
  type StackRecordsView,
} from '../../../src/deployment/stack-records-scope.js';

const send = vi.fn();
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-secrets-manager')>()),
  SecretsManagerClient: function SecretsManagerClient() {
    return { send: (cmd: unknown) => send(cmd), config: { region: async () => 'us-east-1' } };
  },
}));

const POLICY_TYPE = 'AWS::SecretsManager::ResourcePolicy';
const ROTATION_TYPE = 'AWS::SecretsManager::RotationSchedule';
const ARN = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:db-AbCdEf';
const LAMBDA = 'arn:aws:lambda:us-east-1:000000000000:function:rotate';
const POLICY = {
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Principal: { AWS: '*' }, Action: 'secretsmanager:GetSecretValue', Resource: '*' }],
};
const TLS_DENY = {
  Effect: 'Deny',
  Principal: { AWS: '*' },
  Action: 'secretsmanager:*',
  Resource: '*',
  Condition: { Bool: { 'aws:SecureTransport': 'false' } },
};
const classes = await loadProviderClasses();

function registry(): ProviderRegistry {
  const reg = new ProviderRegistry();
  registerAllProviders(reg, classes);
  return reg;
}
const policyProvider = () =>
  registry().getProvider(POLICY_TYPE) as InstanceType<typeof classes.EmulatorSecretResourcePolicyProvider>;
const rotationProvider = () =>
  registry().getProvider(ROTATION_TYPE) as InstanceType<typeof classes.EmulatorSecretRotationScheduleProvider>;

let responses: Record<string, unknown>;
const commands = () => send.mock.calls.map(([cmd]) => cmd.constructor.name as string);
const input = (name: string) =>
  send.mock.calls.find(([cmd]) => cmd.constructor.name === name)?.[0].input as Record<string, unknown>;
const failure = (run: Promise<unknown>): Promise<Error> =>
  run.then(
    () => new Error('resolved'),
    (e: unknown) => e as Error
  );
const awsError = (name: string, message: string) =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode: 400 } });

beforeEach(() => {
  setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9297' }));
  responses = {};
  send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
    const reply = responses[cmd.constructor.name];
    if (reply instanceof Error) throw reply;
    if (reply !== undefined) return reply;
    return { ARN };
  });
});
afterEach(() => {
  setAwsEndpointOverrideSource(undefined);
  vi.restoreAllMocks();
});

/** Captures warnings; call the result for the text logged so far. */
function warnings(): () => string {
  const spy = vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => undefined);
  return () => spy.mock.calls.map((c) => String(c[0])).join('\n');
}

describe.each([POLICY_TYPE, ROTATION_TYPE])('%s routing (#8351)', (type) => {
  it('selects the SDK route only for a new emulator record; real AWS and recorded CC keep Cloud Control', () => {
    const reg = registry();
    expect(reg.getProviderFor({ resourceType: type }).provisionedBy).toBe('sdk');
    expect(reg.getProviderFor({ resourceType: type, provisionedBy: 'cc-api' }).provisionedBy).toBe('cc-api');
    expect(runWithRealAws(() => registry().getProviderFor({ resourceType: type })).provisionedBy).toBe('cc-api');
    setAwsEndpointOverrideSource(undefined);
    expect(registry().getProviderFor({ resourceType: type }).provisionedBy).toBe('cc-api');
  });
});

describe('AWS Emulator ResourcePolicy (#8351)', () => {
  it('puts the policy with BlockPublicPolicy and records the secret ARN', async () => {
    const result = await policyProvider().create('Policy', POLICY_TYPE, {
      SecretId: 'db',
      ResourcePolicy: POLICY,
      BlockPublicPolicy: true,
    });
    expect(result).toEqual({ physicalId: ARN, attributes: {} });
    expect(input('PutResourcePolicyCommand')).toEqual({
      SecretId: 'db',
      ResourcePolicy: JSON.stringify(POLICY),
      BlockPublicPolicy: true,
    });
  });

  it("sends a string policy as given, and blocks public policies when BlockPublicPolicy is undeclared (CloudFormation's default)", async () => {
    await policyProvider().create('Policy', POLICY_TYPE, { SecretId: 'db', ResourcePolicy: '{"a":1}' });
    expect(input('PutResourcePolicyCommand')).toEqual({
      SecretId: 'db',
      ResourcePolicy: '{"a":1}',
      BlockPublicPolicy: true,
    });
  });

  it('sends BlockPublicPolicy false only when declared so', async () => {
    await policyProvider().create('Policy', POLICY_TYPE, { SecretId: 'db', ResourcePolicy: POLICY, BlockPublicPolicy: 'false' });
    expect(input('PutResourcePolicyCommand')!['BlockPublicPolicy']).toBe(false);
  });

  it('refuses a malformed BlockPublicPolicy or a missing policy before any call', async () => {
    await expect(
      policyProvider().create('Policy', POLICY_TYPE, { SecretId: 'db', ResourcePolicy: POLICY, BlockPublicPolicy: 'yes' })
    ).rejects.toThrow(/BlockPublicPolicy/);
    await expect(policyProvider().create('Policy', POLICY_TYPE, { SecretId: 'db' })).rejects.toThrow(/ResourcePolicy/);
    expect(send).not.toHaveBeenCalled();
  });

  it("surfaces AWS's refusal of a public policy", async () => {
    responses['PutResourcePolicyCommand'] = awsError('PublicPolicyException', 'grants Public access');
    const error = await failure(
      policyProvider().create('Policy', POLICY_TYPE, { SecretId: 'db', ResourcePolicy: POLICY, BlockPublicPolicy: true })
    );
    expect(error.message).toMatch(/Failed to create Policy: .*grants Public access/);
  });

  it("removes the policy when the emulator's TLS-deny drop leaves no statement", async () => {
    const warn = warnings();
    await policyProvider().update(
      'Policy',
      ARN,
      POLICY_TYPE,
      { SecretId: ARN, ResourcePolicy: { Version: '2012-10-17', Statement: [TLS_DENY] } },
      { SecretId: ARN, ResourcePolicy: POLICY }
    );
    expect(commands()).toEqual(['DeleteResourcePolicyCommand']);
    expect(warn()).toMatch(/aws:SecureTransport/);
  });

  it('puts the new policy on update', async () => {
    await policyProvider().update('Policy', ARN, POLICY_TYPE, { SecretId: ARN, ResourcePolicy: POLICY }, {});
    expect(input('PutResourcePolicyCommand')!['SecretId']).toBe(ARN);
  });

  it('refuses an update in another region before any call', async () => {
    await expect(
      policyProvider().update('Policy', ARN, POLICY_TYPE, { SecretId: ARN, ResourcePolicy: POLICY }, {}, { expectedRegion: 'eu-west-1' })
    ).rejects.toThrow(/region/i);
    expect(send).not.toHaveBeenCalled();
  });

  describe('delete', () => {
    it('deletes the policy from the secret', async () => {
      await policyProvider().delete('Policy', ARN, POLICY_TYPE, {}, { expectedRegion: 'us-east-1' });
      expect(input('DeleteResourcePolicyCommand')).toEqual({ SecretId: ARN });
    });

    it.each([
      ['a deleted secret', awsError('ResourceNotFoundException', 'gone')],
      ['a secret scheduled for deletion', awsError('InvalidRequestException', 'it was marked for deletion.')],
    ])('treats %s as done', async (_label, error) => {
      responses['DeleteResourcePolicyCommand'] = error;
      await expect(policyProvider().delete('Policy', ARN, POLICY_TYPE)).resolves.toBeUndefined();
    });

    it('keeps the record on any other failure, marked not gone whatever its text', async () => {
      responses['DeleteResourcePolicyCommand'] = awsError('InvalidRequestException', 'not found anywhere');
      const error = await failure(policyProvider().delete('Policy', ARN, POLICY_TYPE));
      expect(isMarkedNotGone(error)).toBe(true);
    });

    it('refuses another region, marked not gone', async () => {
      const error = await failure(policyProvider().delete('Policy', ARN, POLICY_TYPE, {}, { expectedRegion: 'eu-west-1' }));
      expect(isMarkedNotGone(error)).toBe(true);
      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('readCurrentState', () => {
    it('reads the live policy back', async () => {
      responses['GetResourcePolicyCommand'] = { ARN, ResourcePolicy: JSON.stringify(POLICY, null, 2) };
      expect(await policyProvider().readCurrentState(ARN, 'Policy', POLICY_TYPE, { SecretId: 'db', ResourcePolicy: { other: 1 } })).toEqual({
        SecretId: 'db',
        ResourcePolicy: POLICY,
      });
    });

    it('reads what this run sends for the record as the record (TLS deny dropped)', async () => {
      const recorded = { Version: '2012-10-17', Statement: [...POLICY.Statement, TLS_DENY] };
      responses['GetResourcePolicyCommand'] = { ARN, ResourcePolicy: JSON.stringify(POLICY) };
      expect(await policyProvider().readCurrentState(ARN, 'Policy', POLICY_TYPE, { SecretId: 'db', ResourcePolicy: recorded })).toEqual({
        SecretId: 'db',
        ResourcePolicy: recorded,
      });
    });

    it('reads a policy recorded as a JSON string, TLS deny included, as the record', async () => {
      const recorded = JSON.stringify({ Version: '2012-10-17', Statement: [...POLICY.Statement, TLS_DENY] });
      responses['GetResourcePolicyCommand'] = { ARN, ResourcePolicy: JSON.stringify(POLICY) };
      expect(await policyProvider().readCurrentState(ARN, 'Policy', POLICY_TYPE, { SecretId: 'db', ResourcePolicy: recorded })).toEqual({
        SecretId: 'db',
        ResourcePolicy: recorded,
      });
    });

    it('reads no policy as the record when this run sends none for it (only the TLS deny, #6636)', async () => {
      const recorded = { Version: '2012-10-17', Statement: [TLS_DENY] };
      responses['GetResourcePolicyCommand'] = { ARN };
      expect(await policyProvider().readCurrentState(ARN, 'Policy', POLICY_TYPE, { SecretId: 'db', ResourcePolicy: recorded })).toEqual({
        SecretId: 'db',
        ResourcePolicy: recorded,
      });
    });

    it('reads a live policy that does not parse as its text, never as removed', async () => {
      responses['GetResourcePolicyCommand'] = { ARN, ResourcePolicy: 'not json' };
      expect(await policyProvider().readCurrentState(ARN, 'Policy', POLICY_TYPE, { SecretId: 'db', ResourcePolicy: POLICY })).toEqual({
        SecretId: 'db',
        ResourcePolicy: 'not json',
      });
    });

    it('reads no policy as an absent ResourcePolicy, and a deleted secret as not found', async () => {
      responses['GetResourcePolicyCommand'] = { ARN };
      expect(await policyProvider().readCurrentState(ARN, 'Policy', POLICY_TYPE, { SecretId: 'db' })).toEqual({ SecretId: 'db' });
      responses['GetResourcePolicyCommand'] = awsError('ResourceNotFoundException', 'gone');
      expect(await policyProvider().readCurrentState(ARN, 'Policy', POLICY_TYPE, {})).toBe(RESOURCE_NOT_FOUND);
    });
  });

  it('imports a secret only while it holds a policy', async () => {
    const importInput = { logicalId: 'Policy', resourceType: POLICY_TYPE, stackName: 's', region: 'us-east-1', properties: { SecretId: 'db' } };
    responses['GetResourcePolicyCommand'] = { ARN };
    expect(await policyProvider().import(importInput)).toBeNull();
    responses['GetResourcePolicyCommand'] = { ARN, ResourcePolicy: JSON.stringify(POLICY) };
    expect(await policyProvider().import(importInput)).toEqual({ physicalId: ARN, attributes: {} });
  });
});

describe('AWS Emulator RotationSchedule (#8351)', () => {
  const bag = { SecretId: 'db', RotationLambdaARN: LAMBDA, RotationRules: { AutomaticallyAfterDays: 30 } };

  it('turns rotation on at once by default, as CloudFormation does, and records the secret ARN', async () => {
    const result = await rotationProvider().create('Rotation', ROTATION_TYPE, bag);
    expect(result).toEqual({ physicalId: ARN, attributes: {} });
    expect(input('RotateSecretCommand')).toEqual({
      SecretId: 'db',
      RotationLambdaARN: LAMBDA,
      RotationRules: { AutomaticallyAfterDays: 30 },
      RotateImmediately: true,
    });
  });

  it('forgets the version cdkd last wrote: the rotation writes a newer one (#9805)', async () => {
    for (const secretId of ['db', ARN]) {
      noteWrittenSecretVersion([ARN], 'v-written');
      await rotationProvider().create('Rotation', ROTATION_TYPE, { ...bag, SecretId: secretId });
      expect(writtenSecretVersion(ARN)).toBeUndefined();
    }
  });

  it('forgets the written version before rotating: a rotation that throws may have started (#9805)', async () => {
    noteWrittenSecretVersion([ARN], 'v-written');
    responses['RotateSecretCommand'] = awsError('InternalServiceError', 'mid-rotation');
    await rotationProvider()
      .create('Rotation', ROTATION_TYPE, { ...bag, SecretId: ARN })
      .catch(() => {});
    expect(writtenSecretVersion(ARN)).toBeUndefined();
  });

  it('honours RotateImmediatelyOnUpdate: false on create and update', async () => {
    const p = { ...bag, RotateImmediatelyOnUpdate: 'false' };
    await rotationProvider().create('Rotation', ROTATION_TYPE, p);
    await rotationProvider().update('Rotation', ARN, ROTATION_TYPE, p, bag);
    const sent = send.mock.calls.map(([cmd]) => cmd.input.RotateImmediately as unknown);
    expect(sent).toEqual([false, false]);
  });

  it('refuses a malformed RotateImmediatelyOnUpdate or AutomaticallyAfterDays before any call', async () => {
    await expect(rotationProvider().create('Rotation', ROTATION_TYPE, { ...bag, RotateImmediatelyOnUpdate: 'soon' })).rejects.toThrow(
      /RotateImmediatelyOnUpdate/
    );
    await expect(
      rotationProvider().create('Rotation', ROTATION_TYPE, { ...bag, RotationRules: { AutomaticallyAfterDays: 1.5 } })
    ).rejects.toThrow(/AutomaticallyAfterDays/);
    expect(send).not.toHaveBeenCalled();
  });

  it('warns and enables nothing for a hosted rotation function alone', async () => {
    const warn = warnings();
    const result = await rotationProvider().create('Rotation', ROTATION_TYPE, {
      SecretId: 'db',
      HostedRotationLambda: { RotationType: 'PostgreSQLSingleUser' },
      RotationRules: { AutomaticallyAfterDays: 30 },
    });
    expect(result.physicalId).toBe(ARN);
    expect(commands()).toEqual(['DescribeSecretCommand']);
    expect(warn()).toMatch(/Rotation: .*HostedRotationLambda.*does not turn rotation on.*RotationLambdaARN/);
  });

  it('warns and uses RotationLambdaARN alone when both are declared', async () => {
    const warn = warnings();
    await rotationProvider().create('Rotation', ROTATION_TYPE, { ...bag, HostedRotationLambda: { RotationType: 'x' } });
    expect(commands()).toEqual(['RotateSecretCommand']);
    expect(warn()).toMatch(/RotationLambdaARN alone/);
  });

  it("surfaces AWS's refusal of an uninvokable function", async () => {
    responses['RotateSecretCommand'] = awsError('AccessDeniedException', 'Secrets Manager cannot invoke the specified Lambda function.');
    const error = await failure(rotationProvider().create('Rotation', ROTATION_TYPE, bag));
    expect(error.message).toMatch(/Failed to create Rotation: .*cannot invoke/);
  });

  describe('delete', () => {
    it('cancels rotation', async () => {
      await rotationProvider().delete('Rotation', ARN, ROTATION_TYPE, {}, { expectedRegion: 'us-east-1' });
      expect(input('CancelRotateSecretCommand')).toEqual({ SecretId: ARN });
    });

    it.each([
      ['a deleted secret', awsError('ResourceNotFoundException', 'gone')],
      ['a secret scheduled for deletion', awsError('InvalidRequestException', 'it was marked for deletion.')],
    ])('treats %s as done', async (_label, error) => {
      responses['CancelRotateSecretCommand'] = error;
      await expect(rotationProvider().delete('Rotation', ARN, ROTATION_TYPE)).resolves.toBeUndefined();
    });

    it('keeps the record on any other failure, marked not gone', async () => {
      responses['CancelRotateSecretCommand'] = awsError('AccessDeniedException', 'denied');
      expect(isMarkedNotGone(await failure(rotationProvider().delete('Rotation', ARN, ROTATION_TYPE)))).toBe(true);
    });
  });

  describe('readCurrentState', () => {
    it('reads rotation off as SecretId alone, even with leftover settings', async () => {
      responses['DescribeSecretCommand'] = { ARN, RotationEnabled: false, RotationLambdaARN: LAMBDA, RotationRules: { AutomaticallyAfterDays: 7 } };
      expect(await rotationProvider().readCurrentState(ARN, 'Rotation', ROTATION_TYPE, bag)).toEqual({ SecretId: 'db' });
    });

    it('drops the AutomaticallyAfterDays echo of a schedule expression unless the record declares it (#6497)', async () => {
      const live = { AutomaticallyAfterDays: 10, ScheduleExpression: 'rate(10 days)', Duration: '2h' };
      responses['DescribeSecretCommand'] = { ARN, RotationEnabled: true, RotationLambdaARN: LAMBDA, RotationRules: live };
      expect(
        await rotationProvider().readCurrentState(ARN, 'Rotation', ROTATION_TYPE, {
          SecretId: 'db',
          RotationRules: { ScheduleExpression: 'rate(10 days)', Duration: '2h' },
        })
      ).toEqual({ SecretId: 'db', RotationLambdaARN: LAMBDA, RotationRules: { ScheduleExpression: 'rate(10 days)', Duration: '2h' } });
      expect(
        await rotationProvider().readCurrentState(ARN, 'Rotation', ROTATION_TYPE, {
          SecretId: 'db',
          RotationRules: { AutomaticallyAfterDays: 10, ScheduleExpression: 'rate(10 days)' },
        })
      ).toMatchObject({ RotationRules: live });
    });

    it('reads a deleted secret as not found', async () => {
      responses['DescribeSecretCommand'] = awsError('ResourceNotFoundException', 'gone');
      expect(await rotationProvider().readCurrentState(ARN, 'Rotation', ROTATION_TYPE, bag)).toBe(RESOURCE_NOT_FOUND);
    });
  });

  it('imports a secret only while its rotation is on', async () => {
    const importInput = { logicalId: 'Rotation', resourceType: ROTATION_TYPE, stackName: 's', region: 'us-east-1', properties: { SecretId: 'db' } };
    responses['DescribeSecretCommand'] = { ARN, RotationEnabled: false };
    expect(await rotationProvider().import(importInput)).toBeNull();
    responses['DescribeSecretCommand'] = { ARN, RotationEnabled: true };
    expect(await rotationProvider().import(importInput)).toEqual({ physicalId: ARN, attributes: {} });
  });
});

describe('a state-borne update (rollback replay, drift --revert) warns where the template path refuses', () => {
  it.each([{ replayingState: true }, { desiredFromAwsReadback: true }])(
    'ResourcePolicy: a malformed recorded BlockPublicPolicy is left to AWS (%o)',
    async (context) => {
      const warn = warnings();
      await policyProvider().update(
        'Policy',
        ARN,
        POLICY_TYPE,
        { SecretId: ARN, ResourcePolicy: POLICY, BlockPublicPolicy: 'maybe' },
        {},
        context
      );
      expect(input('PutResourcePolicyCommand')).toEqual({
        SecretId: ARN,
        ResourcePolicy: JSON.stringify(POLICY),
        BlockPublicPolicy: true,
      });
      expect(warn()).toMatch(/Policy: the recorded BlockPublicPolicy .*blocked/);
    }
  );

  it('ResourcePolicy: the template path refuses it before any call', async () => {
    await expect(
      policyProvider().update('Policy', ARN, POLICY_TYPE, { SecretId: ARN, ResourcePolicy: POLICY, BlockPublicPolicy: 'maybe' }, {})
    ).rejects.toThrow(/BlockPublicPolicy must be true or false/);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([{ replayingState: true }, { desiredFromAwsReadback: true }])(
    'RotationSchedule: malformed recorded members are left out and nothing rotates at once (%o)',
    async (context) => {
      const warn = warnings();
      await rotationProvider().update(
        'Rotation',
        ARN,
        ROTATION_TYPE,
        { SecretId: ARN, RotationLambdaARN: LAMBDA, RotationRules: 'weekly', RotateImmediatelyOnUpdate: 'soon' },
        {},
        context
      );
      expect(input('RotateSecretCommand')).toEqual({ SecretId: ARN, RotationLambdaARN: LAMBDA, RotateImmediately: false });
      expect(warn()).toMatch(/recorded RotationRules is malformed[\s\S]*recorded RotateImmediatelyOnUpdate is malformed/);
    }
  );

  it('RotationSchedule: the template path refuses them before any call, addressing the recorded secret otherwise', async () => {
    await expect(
      rotationProvider().update('Rotation', ARN, ROTATION_TYPE, { SecretId: ARN, RotationRules: 'weekly' }, {})
    ).rejects.toThrow(/RotationRules/);
    expect(send).not.toHaveBeenCalled();
    await rotationProvider().update('Rotation', ARN, ROTATION_TYPE, { SecretId: 'db', RotationLambdaARN: LAMBDA }, {});
    expect(input('RotateSecretCommand')!['SecretId']).toBe(ARN);
  });
});

describe('a renamed construct: two records on one secret (specs/tla/secret-slot)', () => {
  const survivorOf = (type: string, properties: Record<string, unknown>): StackRecordsView => {
    const records = [['Survivor', { resourceType: type, physicalId: ARN, properties }]] as const;
    return { live: () => records, survivors: () => records } as unknown as StackRecordsView;
  };

  it("ResourcePolicy: the old record's delete puts the surviving record's policy back", async () => {
    const survivorPolicy = { Version: '2012-10-17', Statement: [{ ...POLICY.Statement[0], Sid: 'New' }] };
    await withStackRecords(survivorOf(POLICY_TYPE, { SecretId: ARN, ResourcePolicy: survivorPolicy }), () =>
      policyProvider().delete('Old', ARN, POLICY_TYPE, { SecretId: ARN, ResourcePolicy: POLICY })
    );
    expect(commands()).toEqual(['PutResourcePolicyCommand']);
    expect(input('PutResourcePolicyCommand')).toEqual({
      SecretId: ARN,
      ResourcePolicy: JSON.stringify(survivorPolicy),
      BlockPublicPolicy: true,
    });
  });

  it('ResourcePolicy: an unreadable survivor fails the delete, marked not gone, writing nothing', async () => {
    const error = await failure(
      withStackRecords(survivorOf(POLICY_TYPE, { SecretId: ARN }), () =>
        policyProvider().delete('Old', ARN, POLICY_TYPE, { SecretId: ARN, ResourcePolicy: POLICY })
      )
    );
    expect(isMarkedNotGone(error)).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it("RotationSchedule: the delete re-applies the surviving record's rotation, never rotating at once", async () => {
    await withStackRecords(
      survivorOf(ROTATION_TYPE, { SecretId: ARN, RotationLambdaARN: LAMBDA, RotationRules: { AutomaticallyAfterDays: 7 } }),
      () => rotationProvider().delete('Old', ARN, ROTATION_TYPE, { SecretId: ARN, RotationLambdaARN: LAMBDA })
    );
    expect(commands()).toEqual(['RotateSecretCommand']);
    expect(input('RotateSecretCommand')).toEqual({
      SecretId: ARN,
      RotationLambdaARN: LAMBDA,
      RotationRules: { AutomaticallyAfterDays: 7 },
      RotateImmediately: false,
    });
  });

  it('ignores a surviving record of another secret', async () => {
    const records = [['Survivor', { resourceType: ROTATION_TYPE, physicalId: `${ARN}x`, properties: { SecretId: 'x' } }]] as const;
    const other = { live: () => records, survivors: () => records } as unknown as StackRecordsView;
    await withStackRecords(other, () => rotationProvider().delete('Old', ARN, ROTATION_TYPE, { SecretId: ARN }));
    expect(commands()).toEqual(['CancelRotateSecretCommand']);
  });
});

describe('RotationSchedule: a hosted rotation function alone, and drift --revert', () => {
  it('an update to a hosted function alone turns rotation off, as its warning says', async () => {
    const warn = warnings();
    await rotationProvider().update('Rotation', ARN, ROTATION_TYPE, { SecretId: ARN, HostedRotationLambda: { RotationType: 'x' } }, {});
    expect(commands()).toEqual(['CancelRotateSecretCommand']);
    expect(warn()).toMatch(/turns rotation off/);
  });

  it('the delete of a hosted-only record changes nothing: it turned nothing on', async () => {
    await rotationProvider().delete('Rotation', ARN, ROTATION_TYPE, { SecretId: ARN, HostedRotationLambda: { RotationType: 'x' } });
    expect(send).not.toHaveBeenCalled();
  });

  it('a revert from a readback (no RotateImmediatelyOnUpdate) never rotates at once', async () => {
    await rotationProvider().update(
      'Rotation',
      ARN,
      ROTATION_TYPE,
      { SecretId: ARN, RotationLambdaARN: LAMBDA, RotationRules: { AutomaticallyAfterDays: 7 } },
      {},
      { desiredFromAwsReadback: true }
    );
    expect(input('RotateSecretCommand')!['RotateImmediately']).toBe(false);
  });

  it('reads back the external-rotation settings, and declares the write-only members unknown', async () => {
    responses['DescribeSecretCommand'] = {
      ARN,
      RotationEnabled: true,
      ExternalSecretRotationRoleArn: 'arn:aws:iam::000000000000:role/r',
      ExternalSecretRotationMetadata: [{ Key: 'k', Value: 'v' }],
    };
    expect(await rotationProvider().readCurrentState(ARN, 'Rotation', ROTATION_TYPE, { SecretId: 'db' })).toEqual({
      SecretId: 'db',
      ExternalSecretRotationRoleArn: 'arn:aws:iam::000000000000:role/r',
      ExternalSecretRotationMetadata: [{ Key: 'k', Value: 'v' }],
    });
    expect(rotationProvider().getDriftUnknownPaths()).toEqual(['RotateImmediatelyOnUpdate', 'HostedRotationLambda']);
    expect(policyProvider().getDriftUnknownPaths()).toEqual(['BlockPublicPolicy']);
  });

  it('refuses an update or delete in another region before any call', async () => {
    await expect(
      rotationProvider().update('Rotation', ARN, ROTATION_TYPE, { SecretId: ARN }, {}, { expectedRegion: 'eu-west-1' })
    ).rejects.toThrow(/region/i);
    const error = await failure(rotationProvider().delete('Rotation', ARN, ROTATION_TYPE, {}, { expectedRegion: 'eu-west-1' }));
    expect(isMarkedNotGone(error)).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('fix round 2: survivor safeguards, hosted-only updates, revert of BlockPublicPolicy', () => {
  const view = (properties: Record<string, unknown>, type: string, fresh = false): StackRecordsView => {
    const records = [['Survivor', { resourceType: type, physicalId: ARN, properties }]] as const;
    return {
      live: () => records,
      survivors: () => records,
      ...(fresh && { writtenFreshThisRun: (id: string) => id === 'Survivor' }),
    } as unknown as StackRecordsView;
  };

  it.each([
    ['ResourcePolicy', POLICY_TYPE, { SecretId: ARN, ResourcePolicy: { Statement: [{ Principal: '{{resolve:secretsmanager:p}}' }] } }],
    ['RotationSchedule', ROTATION_TYPE, { SecretId: ARN, RotationLambdaARN: '***' }],
  ])('%s: a survivor holding a redacted or unresolved value is never sent; the slot is left, with a warning', async (_n, type, bag) => {
    const warn = warnings();
    const provider = type === POLICY_TYPE ? policyProvider() : rotationProvider();
    await withStackRecords(view(bag, type), () => provider.delete('Old', ARN, type, { SecretId: ARN, RotationLambdaARN: LAMBDA, ResourcePolicy: POLICY }));
    expect(send).not.toHaveBeenCalled();
    expect(warn()).toMatch(/Old: Survivor still holds this secret's .*left as it is/);
  });

  it.each([POLICY_TYPE, ROTATION_TYPE])('%s: a survivor written by this deploy already holds the slot: nothing is sent', async (type) => {
    const provider = type === POLICY_TYPE ? policyProvider() : rotationProvider();
    await withStackRecords(view({ SecretId: ARN, RotationLambdaARN: LAMBDA, ResourcePolicy: POLICY }, type, true), () =>
      provider.delete('Old', ARN, type, { SecretId: ARN, RotationLambdaARN: LAMBDA, ResourcePolicy: POLICY })
    );
    expect(send).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'RotationSchedule: a hosted-only survivor (written this deploy: %s) over a deleted record that turned rotation on turns it off',
    async (fresh) => {
      await withStackRecords(view({ SecretId: ARN, HostedRotationLambda: { RotationType: 'x' } }, ROTATION_TYPE, fresh), () =>
        rotationProvider().delete('Old', ARN, ROTATION_TYPE, { SecretId: ARN, RotationLambdaARN: LAMBDA })
      );
      expect(commands()).toEqual(['CancelRotateSecretCommand']);
    }
  );

  it('RotationSchedule: a hosted-only to hosted-only update leaves rotation as it is', async () => {
    const hosted = { SecretId: ARN, HostedRotationLambda: { RotationType: 'x' } };
    await rotationProvider().update('Rotation', ARN, ROTATION_TYPE, hosted, hosted);
    expect(commands()).toEqual(['DescribeSecretCommand']);
  });

  it('ResourcePolicy: a revert from a readback (no BlockPublicPolicy) restores the policy as it was accepted', async () => {
    await policyProvider().update('Policy', ARN, POLICY_TYPE, { SecretId: ARN, ResourcePolicy: POLICY }, {}, { desiredFromAwsReadback: true });
    expect(input('PutResourcePolicyCommand')).toEqual({ SecretId: ARN, ResourcePolicy: JSON.stringify(POLICY) });
  });
});

describe('RotationSchedule: a hosted-only create on a secret that is gone', () => {
  it('fails the create, naming the resource, rather than recording a missing secret', async () => {
    warnings();
    responses['DescribeSecretCommand'] = awsError('ResourceNotFoundException', 'Secrets Manager cannot find the specified secret.');
    const error = await failure(
      rotationProvider().create('Rotation', ROTATION_TYPE, { SecretId: 'db', HostedRotationLambda: { RotationType: 'x' } })
    );
    expect(error.message).toMatch(/Failed to create Rotation: .*cannot find the specified secret/);
  });
});

describe('ResourcePolicy: a create whose policy is only the TLS deny', () => {
  it.each([{}, { replayingState: true }])('removes any policy instead of putting one (%o)', async (context) => {
    warnings();
    const result = await policyProvider().create(
      'Policy',
      POLICY_TYPE,
      { SecretId: 'db', ResourcePolicy: { Version: '2012-10-17', Statement: [TLS_DENY] } },
      context
    );
    expect(result.physicalId).toBe(ARN);
    expect(commands()).toEqual(['DeleteResourcePolicyCommand']);
  });
});
