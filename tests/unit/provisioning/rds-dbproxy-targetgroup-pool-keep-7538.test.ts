/**
 * go-to-k/cdkd#7538: CloudFormation KEEPS a DB proxy target group's pool
 * settings when the template removes `ConnectionPoolConfigurationInfo` (real
 * A/B: every member read back unchanged; CloudTrail recorded no
 * `ModifyDBProxyTargetGroup` for the removal). cdkd sent `{}`. A template
 * removal now sends nothing and warns; a rollback revert puts back what the
 * restored record observed.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { ModifyDBProxyTargetGroupCommand } from '@aws-sdk/client-rds';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));
const warn = vi.fn();

vi.mock('@aws-sdk/client-rds', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-rds')>('@aws-sdk/client-rds');
  return {
    ...actual,
    RDSClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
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

import { RDSDBProxyTargetGroupProvider } from '../../../src/provisioning/providers/rds-dbproxy-targetgroup-provider.js';

const TYPE = 'AWS::RDS::DBProxyTargetGroup';
const ARN = 'arn:aws:rds:us-east-1:123456789012:target-group:prx-tg-0123';
const POOL = {
  MaxConnectionsPercent: 50,
  MaxIdleConnectionsPercent: 10,
  ConnectionBorrowTimeout: 60,
  InitQuery: 'SET x=1',
  SessionPinningFilters: ['EXCLUDE_VARIABLE_SETS'],
};
const BASE = { DBProxyName: 'proxy', TargetGroupName: 'default' };

const poolCalls = (): Array<Record<string, unknown>> =>
  mockSend.mock.calls
    .map(([c]) => c)
    .filter((c): c is ModifyDBProxyTargetGroupCommand => c instanceof ModifyDBProxyTargetGroupCommand)
    .map((c) => c.input as unknown as Record<string, unknown>);

const lines = (): string[] => warn.mock.calls.map((c) => String(c[0]));

describe('DBProxyTargetGroup: a removed ConnectionPoolConfigurationInfo keeps the live pool (#7538)', () => {
  let provider: RDSDBProxyTargetGroupProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockResolvedValue({ TargetGroups: [{ TargetGroupArn: ARN }] });
    provider = new RDSDBProxyTargetGroupProvider();
  });

  it('sends no ModifyDBProxyTargetGroup on a template removal, and says so', async () => {
    await provider.update('TG', ARN, TYPE, BASE, { ...BASE, ConnectionPoolConfigurationInfo: POOL });
    expect(poolCalls()).toEqual([]);
    expect(lines().join('\n')).toMatch(
      /ConnectionPoolConfigurationInfo was removed from the template; the target group keeps its current pool settings, as CloudFormation keeps them/
    );
  });

  it('still sends a declared change', async () => {
    await provider.update(
      'TG',
      ARN,
      TYPE,
      { ...BASE, ConnectionPoolConfigurationInfo: { ...POOL, MaxConnectionsPercent: 70 } },
      { ...BASE, ConnectionPoolConfigurationInfo: POOL }
    );
    expect(poolCalls()).toHaveLength(1);
    expect(poolCalls()[0]!['ConnectionPoolConfig']).toEqual({ ...POOL, MaxConnectionsPercent: 70 });
  });

  it('puts back the observed pool on a rollback revert of an added block', async () => {
    const observed = { ...POOL, MaxConnectionsPercent: 100, InitQuery: undefined };
    await provider.update(
      'TG',
      ARN,
      TYPE,
      BASE,
      { ...BASE, ConnectionPoolConfigurationInfo: POOL },
      { replayingState: true, restoredObservedProperties: { ...BASE, ConnectionPoolConfigurationInfo: observed } }
    );
    expect(poolCalls()).toHaveLength(1);
    expect(poolCalls()[0]!['ConnectionPoolConfig']).toEqual(observed);
  });

  it('keeps the live pool and warns with no snapshot, or a redacted member', async () => {
    for (const restoredObservedProperties of [
      undefined,
      { ...BASE, ConnectionPoolConfigurationInfo: { ...POOL, InitQuery: '{{resolve:ssm:/q}}' } },
      { ...BASE, ConnectionPoolConfigurationInfo: { ...POOL, InitQuery: '***' } },
      { ...BASE, ConnectionPoolConfigurationInfo: { ...POOL, SessionPinningFilters: ['{{resolve:ssm:/f}}'] } },
      { ...BASE, ConnectionPoolConfigurationInfo: [] },
      { ...BASE, ConnectionPoolConfigurationInfo: 'x' },
    ]) {
      vi.clearAllMocks();
      mockSend.mockResolvedValue({ TargetGroups: [{ TargetGroupArn: ARN }] });
      await provider.update('TG', ARN, TYPE, BASE, { ...BASE, ConnectionPoolConfigurationInfo: POOL }, {
        replayingState: true,
        ...(restoredObservedProperties !== undefined && { restoredObservedProperties }),
      });
      expect(poolCalls()).toEqual([]);
      expect(lines().join('\n')).toMatch(/declares no ConnectionPoolConfigurationInfo and cdkd recorded no usable/);
    }
  });
});
