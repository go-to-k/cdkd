import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { ccAlreadyExistsError } from '../_aws-sdk-error.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

/** Verbatim AWS message: it carries no code and no "already exists". */
const ELBV2_MESSAGE =
  "A target group with the same name 'CdkdX-Tg' exists, but with different settings";
const ELBV2_NAME = 'DuplicateTargetGroupNameException';
const TYPE = 'AWS::ElasticLoadBalancingV2::TargetGroup';
const TG_NAME = 'CdkdX-Tg';
/**
 * ELBv2's provider rewrites the name it sends, so only an id naming the sent name proves the
 * holder.
 */
const NEW_ARN = `arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/${TG_NAME}/0123456789abcdef`;

const silentLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => silentLogger,
} as unknown as RollbackExecutorContext['logger'];

function res(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys',
    resourceType: TYPE,
    properties: {},
    attributes: {},
    dependencies: [],
    ...overrides,
  };
}

function reverseReplacementOp(): CompletedOperation {
  return {
    logicalId: 'Tg',
    changeType: 'UPDATE',
    resourceType: TYPE,
    physicalId: NEW_ARN,
    previousState: res({ physicalId: 'arn-old', resourceType: TYPE, properties: { Name: TG_NAME } }),
  };
}

function makeCtx(provider: { delete?: unknown; create?: unknown }): RollbackExecutorContext {
  return {
    region: 'us-east-1',
    logger: silentLogger,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
}

function nameOnlyCollision(): Error {
  const e = new Error(ELBV2_MESSAGE);
  e.name = ELBV2_NAME;
  return e;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('the reverse-replacement arm routes a NAME-only collision to delete-new-first (#3208)', () => {
  it('deletes the new resource, then re-creates the old one', () => {
    const calls: string[] = [];
    let seen = 0;
    const create = vi.fn(async () => {
      calls.push('create');
      if (seen++ === 0) throw nameOnlyCollision();
      return { physicalId: 'arn-restored', attributes: {} };
    });
    const del = vi.fn(async () => {
      calls.push('delete');
      return undefined;
    });
    const ctx = makeCtx({ create, delete: del });
    const state: Record<string, ResourceState> = {
      Tg: res({ physicalId: NEW_ARN, properties: { Name: TG_NAME } }),
    };

    return replayRollback([reverseReplacementOp()], state, 'CdkdX', ctx).then((result) => {
      expect(result.failures).toBe(0);
      expect(calls).toEqual(['create', 'delete', 'create']);
      expect(state['Tg']?.physicalId).toBe('arn-restored');
    });
  });

  it('a failure that is NOT a collision still fails the op without deleting anything', () => {
    const create = vi.fn(async () => {
      // Must stay non-transient: an authorization error would hit the IAM-propagation retries and
      // time out.
      throw new Error('ValidationError: Port must be an integer between 1 and 65535');
    });
    const del = vi.fn().mockResolvedValue(undefined);
    const ctx = makeCtx({ create, delete: del });
    const state: Record<string, ResourceState> = {
      Tg: res({ physicalId: NEW_ARN, properties: { Name: TG_NAME } }),
    };

    return replayRollback([reverseReplacementOp()], state, 'CdkdX', ctx).then((result) => {
      expect(result.failures).toBe(1);
      expect(del).not.toHaveBeenCalled();
      expect(state['Tg']?.physicalId).toBe(NEW_ARN);
    });
  });

  it('a collision naming ANOTHER resource does not reach the destructive fallback', () => {
    const create = vi.fn(async () => {
      const child = Object.assign(nameOnlyCollision(), { logicalId: 'SomeOtherResource' });
      throw new Error('Failed to create resource SomeOtherResource', { cause: child });
    });
    const del = vi.fn().mockResolvedValue(undefined);
    const ctx = makeCtx({ create, delete: del });
    const state: Record<string, ResourceState> = {
      Tg: res({ physicalId: NEW_ARN, properties: { Name: TG_NAME } }),
    };

    return replayRollback([reverseReplacementOp()], state, 'CdkdX', ctx).then((result) => {
      expect(result.failures).toBe(1);
      expect(del).not.toHaveBeenCalled();
      expect(state['Tg']?.physicalId).toBe(NEW_ARN);
    });
  });
});

describe('a cdkd refusal quoting a template value does not reach delete-new-first (#3816)', () => {
  it('fails the op without deleting the new resource', () => {
    const create = vi.fn(async () => {
      throw Object.assign(
        new Error('Tg HealthCheckPath must start with "/", got "x already exists" — cdkd refuses'),
        { logicalId: 'Tg' }
      );
    });
    const del = vi.fn().mockResolvedValue(undefined);
    const ctx = makeCtx({ create, delete: del });
    const state: Record<string, ResourceState> = {
      Tg: res({ physicalId: NEW_ARN, properties: { Name: TG_NAME } }),
    };

    return replayRollback([reverseReplacementOp()], state, 'CdkdX', ctx).then((result) => {
      expect(result.failures).toBe(1);
      expect(del).not.toHaveBeenCalled();
      expect(state['Tg']?.physicalId).toBe(NEW_ARN);
    });
  });
});

describe('a Glue connection id is read by the route that made it (#9017)', () => {
  // `1|orders` is the connection `orders` of catalog 1 on Cloud Control, and a connection really
  // named `1|orders` on the SDK route.
  it.each([
    ['cc-api', undefined, true],
    [undefined, 'cc-api', true],
    ['sdk', undefined, false],
    [undefined, undefined, false],
  ] as const)('record route %s, journal route %s: deletes the new one: %s', async (route, opRoute, deletes) => {
    const resourceType = 'AWS::Glue::Connection';
    const create = vi
      .fn()
      .mockRejectedValueOnce(
        ccAlreadyExistsError(
          "CREATE failed for Conn: Resource of type 'AWS::Glue::Connection' with identifier 'orders' already exists."
        )
      )
      .mockResolvedValue({ physicalId: 'orders', attributes: {} });
    const del = vi.fn().mockResolvedValue(undefined);
    const inner = (name?: string) => ({ CatalogId: '1', ConnectionInput: { ...(name && { Name: name }) } });
    const state: Record<string, ResourceState> = {
      Conn: res({
        physicalId: '1|orders',
        resourceType,
        properties: inner(),
        ...(route && { provisionedBy: route }),
      }),
    };
    const op: CompletedOperation = {
      logicalId: 'Conn',
      changeType: 'UPDATE',
      resourceType,
      physicalId: '1|orders',
      ...(opRoute && { provisionedBy: opRoute }),
      previousState: res({ physicalId: 'orders', resourceType, properties: inner('orders') }),
    };
    const result = await replayRollback([op], state, 'CdkdX', makeCtx({ create, delete: del }));
    expect(result.failures).toBe(deletes ? 0 : 1);
    expect(del).toHaveBeenCalledTimes(deletes ? 1 : 0);
    const lines = vi.mocked(silentLogger.warn).mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.includes('Underlying collision'))).toBe(!deletes);
  });
});

describe('rollback of a connection move whose two ids are spelled alike (#9017)', () => {
  it('re-creates the old one and deletes the new one', async () => {
    const resourceType = 'AWS::Glue::Connection';
    const row = (provisionedBy: 'sdk' | 'cc-api', name: string) =>
      res({
        physicalId: '1|orders',
        resourceType,
        properties: { CatalogId: '1', ConnectionInput: { Name: name } },
        provisionedBy,
      });
    const now = row('cc-api', 'orders');
    const state: Record<string, ResourceState> = { Conn: now };
    const create = vi.fn().mockResolvedValue({ physicalId: '1|orders', attributes: {} });
    const del = vi.fn().mockResolvedValue(undefined);
    const op: CompletedOperation = {
      logicalId: 'Conn',
      changeType: 'UPDATE',
      resourceType,
      physicalId: now.physicalId,
      properties: now.properties,
      provisionedBy: 'cc-api',
      previousState: row('sdk', '1|orders'),
    };
    const result = await replayRollback([op], state, 'CdkdX', makeCtx({ create, delete: del }));
    expect(result.failures).toBe(0);
    expect(create).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledTimes(1);
    expect(state['Conn']).toMatchObject({ provisionedBy: 'sdk', properties: op.previousState!.properties });
  });
});
