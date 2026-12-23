import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import fc from 'fast-check';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  CloudControlOperationFailedError,
  CloudControlWaitAbandonedError,
} from '../../../src/provisioning/cloud-control/shared.js';
import { createdBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { extractDeploymentEventError } from '../../../src/types/deployment-events.js';
import { withRetry } from '../../../src/deployment/retry.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors/marks.js';

const { send, lambda, log } = vi.hoisted(() => ({ send: vi.fn(), lambda: vi.fn(), log: vi.fn() }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: async () => 'us-east-1' } },
    lambda: { send: lambda, config: { region: async () => 'us-east-1' } },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ child: () => ({ debug: log, info: log, warn: log, error: log }) }),
}));

const CANARY = 'AWS::Synthetics::Canary';
const NAME = 'replica-test';
const REPLICAS = [{ Location: 'us-west-2' }];
const CAUSE = 'The role defined for the function cannot be assumed by Lambda.';
const TOKEN = 'original-request';

function script(
  identifier: string | undefined,
  code = 'GeneralServiceException',
  status = 'FAILED',
  type = CANARY,
  text = CAUSE
) {
  let creates = 0;
  send.mockImplementation(async (command: { constructor: { name: string } }) => {
    switch (command.constructor.name) {
      case 'CreateResourceCommand':
        creates++;
        if (creates > 1) throw new Error('Resource name already exists');
        return { ProgressEvent: { RequestToken: TOKEN } };
      case 'GetResourceRequestStatusCommand':
        return {
          ProgressEvent: {
            OperationStatus: status,
            Identifier: identifier,
            StatusMessage: text,
            ErrorCode: code,
            TypeName: type,
          },
        };
      case 'GetResourceCommand':
        // A read by name can return a different holder with identical settings.
        return {
          ResourceDescription: {
            Properties: JSON.stringify({
              Name: NAME,
              Replicas: REPLICAS,
              Id: 'aa7c771e-d9b5-481d-8739-cedb418378b9',
            }),
          },
        };
      default:
        throw new Error('unexpected Cloud Control call');
    }
  });
  return () => creates;
}

async function attempt(provider: CloudControlProvider, replicas: unknown, masked = false) {
  return withRetry(
    () =>
      provider.create(
        'Target',
        CANARY,
        {
          Name: NAME,
          Replicas: replicas,
          ...(masked && { ExecutionRoleArn: 'role-secret' }),
        },
        masked ? { maskSecrets: (s) => s.replaceAll('role-secret', '***') } : undefined
      ),
    'Target',
    { sleep: async () => {} }
  ).then(
    () => {
      throw new Error('expected a failed create');
    },
    (e: unknown) => {
      expect(e).toBeInstanceOf(Error);
      return e as Error;
    }
  );
}

describe('failed Cloud Control CREATE and unconfirmed cleanup (#8375)', () => {
  let provider: CloudControlProvider;
  beforeEach(() => {
    provider = new CloudControlProvider();
    vi.spyOn(provider, 'sleep').mockResolvedValue();
  });

  it('records the failure and recovery handle, never a deletable orphan or its companions', async () => {
    const creates = script(NAME);
    const remove = vi.spyOn(provider, 'delete').mockResolvedValue(undefined);
    const error = await attempt(provider, REPLICAS);
    expect(creates()).toBe(1);
    expect(remove).not.toHaveBeenCalled();
    expect(lambda).not.toHaveBeenCalled();
    expect(createdBeforeFailure(error, 'Target', CANARY)).toBeUndefined();
    const event = extractDeploymentEventError(error);
    expect(event.message).toContain(CAUSE);
    expect(event.message).toContain(NAME);
    expect(event.message).toContain('canary ID');
    expect(event.message).toContain('execution role');
    expect(event.message).toContain(
      'get-resource-request-status --request-token original-request --region us-east-1'
    );
  });

  it('property: any nonempty replica list vetoes a delete and a retry even when the handler omitted or changed the name', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ Location: fc.string() }), { minLength: 1, maxLength: 5 }),
        fc.constantFrom(NAME, 'another-name', undefined),
        async (replicas, id) => {
          const creates = script(id);
          const remove = vi.spyOn(provider, 'delete').mockResolvedValue(undefined);
          const error = await attempt(provider, replicas);
          expect(remove).not.toHaveBeenCalled();
          expect(creates()).toBe(1);
          expect(isMarkedNonRetryable(error)).toBe(true);
          expect(error.message).toContain(TOKEN);
        }
      ),
      { numRuns: 32 }
    );
  });

  it('keeps the request handle when the FAILED event provides no name', async () => {
    const creates = script(undefined);
    const error = await attempt(provider, REPLICAS);
    expect(creates()).toBe(1);
    expect(error.message).toContain(TOKEN);
    expect(error.message).not.toContain('reported name');
  });

  it.each(['request', '1'])(
    'keeps only the generated command when the masked name is %s',
    async (name) => {
      const fake = `aws cloudcontrol get-resource-request-status --request-token bait-${name}`;
      script(name, 'GeneralServiceException', 'FAILED', CANARY, `${CAUSE} ${fake}`);
      const error = await attempt(provider, REPLICAS, true);
      const event = extractDeploymentEventError(error);
      expect(event.message).toContain('bait-***');
      expect(event.message).not.toContain(fake);
      expect(event.message).toContain('reported name: ***');
      expect(event.message).toMatch(
        /cloudcontrol get-resource-request-status --request-token original-request --region us-east-1$/
      );
      expect(isMarkedNonRetryable(error)).toBe(true);
    }
  );

  it.each(['1', undefined])(
    'still masks a secret in the generated command for %s',
    async (name) => {
      script(name);
      vi.spyOn(provider, 'buildResumeCommand').mockResolvedValue(
        'aws --profile role-secret cloudcontrol get-resource-request-status --request-token original-request --region us-east-1'
      );
      const error = await attempt(provider, REPLICAS, true);
      expect(error.message).toContain('aws --profile *** cloudcontrol');
      expect(error.message).not.toContain('role-secret');
    }
  );

  it('keeps the protected-resource lookup intact in the warning and the error (#8310)', async () => {
    const type = 'AWS::CloudTrail::EventDataStore';
    script('1', 'GeneralServiceException', 'FAILED', type);
    const error = await provider
      .create(
        'Target',
        type,
        { Name: '1', TerminationProtectionEnabled: true, Tags: [{ Value: 'role-secret' }] },
        { maskSecrets: (s) => s.replaceAll('role-secret', '***') }
      )
      .catch((e: unknown) => e);
    const check = '--request-token original-request --region us-east-1';
    expect(extractDeploymentEventError(error).message).toContain(check);
    expect(
      log.mock.calls
        .flat()
        .some((m: string) => m.includes('TerminationProtectionEnabled') && m.includes(check))
    ).toBe(true);
  });

  it.each([
    ['group', 2],
    ['different-group', 1],
  ])(
    'retries only when CodeDeploy names the same missing group (%s)',
    async (reported, expected) => {
      const type = 'AWS::CodeDeploy::DeploymentGroup';
      const creates = script(
        'app|group',
        'GeneralServiceException',
        'FAILED',
        type,
        'AWS CodeDeploy does not have the permissions required to assume the role'
      );
      vi.spyOn(provider, 'delete').mockRejectedValue(
        new CloudControlOperationFailedError(
          `DELETE failed for Target: No Deployment Group found for name: ${reported} (Service: CodeDeploy, Status Code: 400)`,
          type,
          'Target',
          'app|group',
          'GeneralServiceException',
          'DELETE'
        )
      );
      const error = await withRetry(
        () =>
          provider.create('Target', type, { ApplicationName: 'app', DeploymentGroupName: 'group' }),
        'Target',
        { sleep: async () => {} }
      ).catch((e: unknown) => e);
      expect(creates()).toBe(expected);
      expect(isMarkedNonRetryable(error)).toBe(expected === 1);
    }
  );

  it('keeps a secret-derived identifier out of warnings and the persisted message', async () => {
    script('derived-name');
    vi.spyOn(provider, 'delete').mockResolvedValue(undefined);
    const error = await attempt(provider, REPLICAS, true);
    const diagnostic = JSON.stringify([log.mock.calls, extractDeploymentEventError(error)]);
    expect(diagnostic).toContain('canary ID');
    expect(diagnostic).not.toContain('derived-name');
    expect(diagnostic).not.toContain('role-secret');
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it.each(['AlreadyExists', 'ResourceConflict', 'CANCEL_COMPLETE'])(
    'does not claim or delete a %s holder',
    async (code) => {
      script(NAME, code, code === 'CANCEL_COMPLETE' ? code : 'FAILED');
      const remove = vi.spyOn(provider, 'delete').mockResolvedValue(undefined);
      await expect(
        provider.create('Target', CANARY, { Name: NAME, Replicas: REPLICAS })
      ).rejects.toThrow(code === 'CANCEL_COMPLETE' ? 'cancelled' : CAUSE);
      expect(remove).not.toHaveBeenCalled();
      expect(log.mock.calls.flat().join(' ')).not.toContain('canary ID');
    }
  );

  it.each(['refused', 'skipped', 'abandoned', 'untyped not found'])(
    'retains the original failure when the delete is %s',
    async (result) => {
      const creates = script(NAME);
      const remove = vi.spyOn(provider, 'delete');
      if (result === 'skipped')
        remove.mockResolvedValue({ outcome: 'skipped', reason: 'unverified' });
      else if (result === 'abandoned')
        remove.mockRejectedValue(
          new CloudControlWaitAbandonedError(
            'status not found',
            CANARY,
            'Target',
            'delete-token',
            'DELETE',
            NAME
          )
        );
      else if (result === 'untyped not found')
        remove.mockRejectedValue(new Error('dependency not found'));
      else
        remove.mockRejectedValue(
          new CloudControlOperationFailedError(
            'Failed to remove replicas: us-west-2: null',
            CANARY,
            'Target',
            NAME,
            'GeneralServiceException',
            'DELETE'
          )
        );
      const error = await attempt(provider, undefined);
      expect(remove).toHaveBeenCalledTimes(result === 'refused' ? 5 : 1);
      expect(creates()).toBe(1);
      expect(error.message).toContain(CAUSE);
      expect(error.message).toContain('could not confirm');
      expect(error.message).toContain(TOKEN);
      expect(isMarkedNonRetryable(error)).toBe(true);
      expect(lambda).not.toHaveBeenCalled();
    }
  );

  it('allows a retry when Cloud Control confirms absence with a typed not-found', async () => {
    const creates = script(NAME);
    const respond = send.getMockImplementation()!;
    // Gone for the delete is gone for the read that confirms it (go-to-k/cdkd#8713).
    let gone = false;
    send.mockImplementation(async (command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'DeleteResourceCommand' || (gone && command.constructor.name === 'GetResourceCommand')) {
        gone = true;
        throw Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' });
      }
      return respond(command);
    });
    const error = await attempt(provider, undefined);
    expect(error.message).toContain('Resource name already exists');
    expect(creates()).toBe(2);
    expect(lambda).toHaveBeenCalled();
  });

  it.each([{ replicas: undefined }, { replicas: [] }, { replicas: null }])(
    'allows a retry after a confirmed single-location delete (Replicas $replicas)',
    async ({ replicas }) => {
      const creates = script(NAME);
      const remove = vi.spyOn(provider, 'delete').mockResolvedValue(undefined);
      const error = await attempt(provider, replicas);
      expect(creates()).toBe(2);
      expect(error.message).toContain('Resource name already exists');
      expect(remove).toHaveBeenCalledTimes(1);
      expect(lambda).toHaveBeenCalled();
    }
  );

  it('keeps cleanup and retry available on other resource types with Replicas', async () => {
    const type = 'AWS::DynamoDB::GlobalTable';
    const creates = script(NAME, 'GeneralServiceException', 'FAILED', type);
    const remove = vi.spyOn(provider, 'delete').mockResolvedValue(undefined);
    await expect(
      withRetry(
        () =>
          provider.create('Target', type, { TableName: NAME, Replicas: [{ Region: 'us-west-2' }] }),
        'Target',
        { sleep: async () => {} }
      )
    ).rejects.toThrow('Resource name already exists');
    expect(remove).toHaveBeenCalledTimes(1);
    expect(creates()).toBe(2);
  });
});

describe('a failed CREATE that names no remnant (#9025)', () => {
  const TARGET = 'AWS::BedrockAgentCore::GatewayTarget';
  const HIDDEN = 'Resource Handler Internal Failure';

  async function creates(type: string, props: Record<string, unknown>, identifier?: string) {
    const provider = new CloudControlProvider();
    vi.spyOn(provider, 'sleep').mockResolvedValue();
    vi.spyOn(provider, 'delete').mockResolvedValue(undefined);
    const count = script(identifier, 'InternalFailure', 'FAILED', type, HIDDEN);
    const error = await withRetry(() => provider.create('Target', type, props), 'Target', {
      freshPrincipalAtMs: () => Date.now(),
      sleep: async () => {},
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    return count();
  }

  it('is replayed against a fresh role only when a replay cannot make a second resource', async () => {
    expect(await creates(TARGET, { GatewayIdentifier: 'g', Name: 't' })).toBe(2);
    expect(await creates(TARGET, { GatewayIdentifier: 'g' })).toBe(1);
    // No measured refusal of a second create.
    expect(await creates('AWS::Logs::LogGroup', { LogGroupName: 'g' })).toBe(1);
    expect(await creates('AWS::EC2::VPC', { CidrBlock: '10.0.0.0/16' })).toBe(1);
  });
});

describe('a taken name reported under another code, with an identifier (#9025)', () => {
  it.each(['GeneralServiceException', 'InternalFailure', undefined])('never deletes it (%s)', async (code) => {
    const provider = new CloudControlProvider();
    vi.spyOn(provider, 'sleep').mockResolvedValue();
    const remove = vi.spyOn(provider, 'delete').mockResolvedValue(undefined);
    const type = 'AWS::Logs::LogGroup';
    const count = script('taken', code as string, 'FAILED', type, 'Log group taken already exists');
    const error = await provider.create('Target', type, { LogGroupName: 'taken' }).catch((e: unknown) => e);
    expect(count()).toBe(1);
    expect(remove).not.toHaveBeenCalled();
    expect(createdBeforeFailure(error, 'Target', type)).toBeUndefined();
    expect((error as Error).message).toContain('cdkd did not delete it');
  });
});
