import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import type { ResourceState } from '../../../src/types/state.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    secretsManager: { send: vi.fn() },
    ssm: { send: vi.fn() },
  }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const PARAM_TYPE = 'AWS::SSM::Parameter';

const warnLines: string[] = [];
const silentLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn((line: unknown) => {
    warnLines.push(String(line));
  }),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => silentLogger,
} as unknown as RollbackExecutorContext['logger'];

function res(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys',
    resourceType: PARAM_TYPE,
    properties: {},
    attributes: {},
    dependencies: [],
    ...overrides,
  };
}

function makeCtx(provider: Record<string, unknown>): RollbackExecutorContext {
  return {
    region: 'us-east-1',
    logger: silentLogger,
    providerRegistry: {
      getProviderFor: () => ({ provider }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: () => {},
  };
}

beforeEach(() => {
  warnLines.length = 0;
  resetAccountInfoCache();
});

describe('rollback replay refuses a REDACTED baseline (issue #2274)', () => {
  it('revert (UPDATE): does not call provider.update with the mask', async () => {
    const update = vi.fn();
    const ctx = makeCtx({ update });
    const prev = res({
      properties: { Name: '/app/token', Value: SECRET_MASK },
    });
    const state: Record<string, ResourceState> = {
      Param: res({ properties: { Name: '/app/token', Value: 'something-else' } }),
    };
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Param',
        changeType: 'UPDATE',
        resourceType: PARAM_TYPE,
        physicalId: 'phys',
        previousState: prev,
      },
    ];

    const result = await replayRollback(ops, state, 'S', ctx);

    expect(update).not.toHaveBeenCalled();
    expect(result.failures).toBe(1);
    expect(warnLines.join('\n')).toContain('redaction mask');
    expect(warnLines.join('\n')).toContain("cdkd deploy");
    const refusal = warnLines.join('\n');
    expect(refusal).toContain('NoEcho');
    expect(refusal).toContain('cdkd import');
    expect(refusal).toContain('cloudformation:DescribeType');
    expect(refusal).toContain('SPLICED from a masked record of ANOTHER resource');
    expect(refusal).toContain("'cdkd orphan --force'");
    expect(refusal).toContain('Fn::GetAtt or a Ref');
    expect(refusal).not.toMatch(
      /(record|baseline)[^.]{0,40}(written|adopted)[^.]{0,40}(Cloud Control|cdkd import)/i
    );
  });

  it('names the Fn::Base64 encoding of a secret as a cause, with the remedy true of it (issue #2881)', async () => {
    const update = vi.fn();
    const ctx = makeCtx({ update });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Param',
        changeType: 'UPDATE',
        resourceType: PARAM_TYPE,
        physicalId: 'phys',
        previousState: res({ properties: { Name: '/app/ud', Value: SECRET_MASK } }),
      },
    ];

    const result = await replayRollback(
      ops,
      { Param: res({ properties: { Name: '/app/ud', Value: 'ZW5jb2RlZA==' } }) },
      'S',
      ctx
    );

    expect(update).not.toHaveBeenCalled();
    expect(result.failures).toBe(1);
    const refusal = warnLines.join('\n');
    expect(refusal).toContain('five ways a baseline comes to hold it');
    expect(refusal).toContain("(4) A NoEcho template parameter's value");
    expect(refusal).toContain('(5) Two secret values cdkd resolved overlap inside the value');
    expect(refusal).toContain('(2) The Fn::Base64 encoding of a secret value');
    expect(refusal).toContain("restore the property with a 'cdkd deploy' that changes this resource");
    expect(refusal).toContain('a re-deploy that leaves this resource unchanged sends it nothing');
    expect(refusal).toContain('stop encoding the secret into the property');
    expect(refusal).toContain("not by writing the secret's plaintext into the template");
    expect(refusal.indexOf('(1) A NoEcho')).toBeLessThan(refusal.indexOf('(2) The Fn::Base64'));
    expect(refusal.indexOf('(2) The Fn::Base64')).toBeLessThan(
      refusal.indexOf('(3) The value was SPLICED')
    );
  });

  it('reverse-replacement (CREATE): does not re-create from the mask', async () => {
    const create = vi.fn();
    const del = vi.fn();
    const ctx = makeCtx({ create, delete: del });
    const prev = res({
      physicalId: 'phys-OLD',
      properties: { Name: '/app/token', Value: SECRET_MASK },
    });
    const state: Record<string, ResourceState> = {
      Param: res({ physicalId: 'phys-NEW', properties: { Name: '/app/token', Value: 'x' } }),
    };
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Param',
        changeType: 'UPDATE',
        resourceType: PARAM_TYPE,
        physicalId: 'phys-NEW',
        previousState: prev,
      },
    ];

    const result = await replayRollback(ops, state, 'S', ctx);

    expect(create).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    expect(result.failures).toBe(1);
  });

  it('--revert-failed: does not call provider.update with the mask', async () => {
    const update = vi.fn();
    const ctx = makeCtx({ update });
    const state: Record<string, ResourceState> = {
      Param: res({ properties: { Name: '/app/token', Value: 'attempted' } }),
    };
    const failed: FailedOperation[] = [
      {
        logicalId: 'Param',
        changeType: 'UPDATE',
        resourceType: PARAM_TYPE,
        physicalId: 'phys',
        previousState: res({ properties: { Name: '/app/token', Value: SECRET_MASK } }),
        attemptedProperties: { Name: '/app/token', Value: 'attempted' },
      },
    ];

    const result = await replayFailedOperations(failed, state, 'S', ctx, {});

    expect(update).not.toHaveBeenCalled();
    expect(result.failures).toBe(1);
  });

  it('does NOT refuse when only the CURRENT side carries a mask (the negative case)', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys', wasReplaced: false });
    const ctx = makeCtx({ update });
    const prev = res({ properties: { Name: '/app/token', Value: 'baseline' } });
    const state: Record<string, ResourceState> = {
      Param: res({ properties: { Name: '/app/token', Value: SECRET_MASK } }),
    };
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Param',
        changeType: 'UPDATE',
        resourceType: PARAM_TYPE,
        physicalId: 'phys',
        previousState: prev,
      },
    ];

    const result = await replayRollback(ops, state, 'S', ctx);

    expect(update).toHaveBeenCalledTimes(1);
    expect((update.mock.calls[0]![3] as Record<string, unknown>)['Value']).toBe('baseline');
    expect(result.failures).toBe(0);
  });
});
