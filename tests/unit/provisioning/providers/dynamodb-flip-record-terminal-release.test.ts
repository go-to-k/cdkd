import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../../src/provisioning/resource-timeout-registry.js';
import { DescribeTableCommand, DeleteTableCommand, UpdateTableCommand } from '@aws-sdk/client-dynamodb';

const { mockSend, mockAutoScalingSend } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  mockAutoScalingSend: vi.fn(),
}));

vi.mock('../../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    dynamoDB: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('@aws-sdk/client-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-dynamodb')>();
  return {
    ...actual,
    DynamoDBClient: vi.fn((cfg: { region?: string } | undefined) => ({
      send: mockSend,
      config: { region: () => Promise.resolve(cfg?.region ?? 'us-east-1') },
    })),
  };
});

vi.mock('@aws-sdk/client-application-auto-scaling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-application-auto-scaling')>();
  return {
    ...actual,
    ApplicationAutoScalingClient: vi.fn(() => ({
      send: mockAutoScalingSend,
    })),
  };
});

vi.mock('../../../../src/utils/logger.js', () => {
  const logger: Record<string, unknown> = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  logger['child'] = () => logger;
  return { getLogger: () => logger };
});

import { DynamoDBTableProvider } from '../../../../src/provisioning/providers/dynamodb-table-provider.js';
import { deleteTableRetryDelays as tableRetryDelays } from '../../../../src/provisioning/providers/dynamodb-table-provider.js';
import {
  DynamoDBGlobalTableProvider,
  autoScalingRetryDelays,
  deleteTableRetryDelays as globalTableRetryDelays,
} from '../../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { getLogger } from '../../../../src/utils/logger.js';
import { InterruptedWaitError } from '../../../../src/provisioning/interrupt-watch.js';
import type { DeleteContext } from '../../../../src/provisioning/region-check.js';
import {
  DYNAMODB_DELETE_MIN_RESOURCE_TIMEOUT_MS as DELETE_BUDGET_REUSE_WINDOW_MS,
  DYNAMODB_DELETE_DEADLINE_MARGIN_MS,
  dynamoDbDeleteBudgetOverride,
} from '../../../../src/provisioning/providers/dynamodb-delete-budget.js';

const logger = getLogger() as unknown as {
  debug: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
};

const TABLE_NAME = 'orders';
const LOGICAL_ID = 'Orders';
const REMOVE_PROTECTION: DeleteContext = { removeProtection: true };
const PLAIN_DELETE: DeleteContext = {};
/** Must match the mocked client's region so `assertRegionMatch` passes. */
const CLIENT_REGION = 'us-east-1';

function errorLines(): string {
  return logger.error.mock.calls.map((c) => String(c[0])).join('\n');
}

function reEnableCalls(): UpdateTableCommand[] {
  return mockSend.mock.calls
    .map((c) => c[0])
    .filter(
      (command): command is UpdateTableCommand =>
        command instanceof UpdateTableCommand && command.input.DeletionProtectionEnabled === true
    );
}

function flipOffCalls(): UpdateTableCommand[] {
  return mockSend.mock.calls
    .map((c) => c[0])
    .filter(
      (command): command is UpdateTableCommand =>
        command instanceof UpdateTableCommand && command.input.DeletionProtectionEnabled === false
    );
}

function registrySize(instance: unknown): number {
  return (instance as { protectionFlips: { size: number } }).protectionFlips.size;
}

/**
 * Not AccessDeniedException: AWS's "is not authorized to perform" wording matches a retryable
 * pattern.
 */
function terminalDeleteRefusal(): Error {
  return Object.assign(
    new Error('Attempt to change a resource which is still in use: Table is being created'),
    { name: 'ResourceInUseException' }
  );
}

function throttleRefusal(): Error {
  return Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
}

interface Behaviour {
  protectionOn: boolean;
  onDelete: (attempt: number) => Promise<unknown>;
  onReEnable?: (call: number) => Promise<unknown>;
}

let deleteAttempts = 0;

function install(behaviour: Behaviour): void {
  let flipped = false;
  let reEnableAttempts = 0;
  deleteAttempts = 0;
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof DescribeTableCommand) {
      return Promise.resolve({
        Table: {
          TableName: TABLE_NAME,
          TableStatus: 'ACTIVE',
          DeletionProtectionEnabled: behaviour.protectionOn && !flipped,
          GlobalSecondaryIndexes: [],
          Replicas: [{ RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' }],
        },
      });
    }
    if (command instanceof UpdateTableCommand) {
      if (command.input.DeletionProtectionEnabled === false) {
        flipped = true;
        return Promise.resolve({});
      }
      if (command.input.DeletionProtectionEnabled === true) {
        reEnableAttempts += 1;
        if (behaviour.onReEnable !== undefined) {
          const call = reEnableAttempts;
          return behaviour.onReEnable(call).then((result) => {
            flipped = false;
            return result;
          });
        }
        flipped = false;
        return Promise.resolve({});
      }
      return Promise.resolve({});
    }
    if (command instanceof DeleteTableCommand) {
      deleteAttempts += 1;
      return behaviour.onDelete(deleteAttempts);
    }
    return Promise.resolve({});
  });
}

interface ProviderCase {
  readonly resourceType: string;
  readonly make: () => {
    delete: (
      logicalId: string,
      physicalId: string,
      resourceType: string,
      properties?: Record<string, unknown>,
      context?: DeleteContext
    ) => Promise<void>;
  };
}

const PROVIDERS: readonly ProviderCase[] = [
  { resourceType: 'AWS::DynamoDB::Table', make: () => new DynamoDBTableProvider() },
  { resourceType: 'AWS::DynamoDB::GlobalTable', make: () => new DynamoDBGlobalTableProvider() },
];

describe.each(PROVIDERS)(
  '$resourceType: the flip record and a TERMINAL delete failure (#2244)',
  (provider: ProviderCase) => {
    // Without --remove-protection, deleting a protected GlobalTable refuses on the guard read,
    // before `DeleteTable`.
    const preflightRefuses = provider.resourceType === 'AWS::DynamoDB::GlobalTable';
    const plainRefusal = (original: RegExp): RegExp =>
      preflightRefuses ? /deletion protection enabled in .*cdkd changed nothing/ : original;
    const plainDeleteAttempts = (n: number): number => (preflightRefuses ? n - 1 : n);
    beforeEach(() => {
      mockSend.mockReset();
      mockAutoScalingSend.mockReset();
      logger.debug.mockClear();
      logger.warn.mockClear();
      logger.error.mockClear();
      mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
      autoScalingRetryDelays.sleep = () => Promise.resolve();
      tableRetryDelays.sleep = () => Promise.resolve();
      globalTableRetryDelays.sleep = () => Promise.resolve();
    });

    afterEach(() => {
      delete autoScalingRetryDelays.sleep;
      delete tableRetryDelays.sleep;
      delete globalTableRetryDelays.sleep;
      delete dynamoDbDeleteBudgetOverride.clock;
    });

    it('releases it, so a LATER delete cannot re-enable a guard the user never asked it to touch', async () => {
      install({ protectionOn: true, onDelete: () => Promise.reject(terminalDeleteRefusal()) });
      const instance = provider.make();

      await expect(
        instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
      ).rejects.toThrow(/Attempt to change a resource which is still in use/);

      expect(flipOffCalls()).toHaveLength(1);
      const compensations = reEnableCalls().length;
      expect(compensations).toBe(1);
      expect(reEnableCalls()[0]?.input).toMatchObject({
        TableName: TABLE_NAME,
        DeletionProtectionEnabled: true,
      });

      await expect(
        instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, PLAIN_DELETE)
      ).rejects.toThrow(plainRefusal(/Attempt to change a resource which is still in use/));

      expect(deleteAttempts).toBe(plainDeleteAttempts(2));
      expect(flipOffCalls()).toHaveLength(1);
      expect(reEnableCalls()).toHaveLength(compensations);
      expect(registrySize(instance)).toBe(0);
    }, 120_000);

    it('keeps ONE record across an attempt-cap-exhausting retry sequence, and it is not inherited past the reuse window', async () => {
      const CAP = 4;
      let now = 0;
      dynamoDbDeleteBudgetOverride.clock = (): number => now;
      install({
        protectionOn: true,
        onDelete: (attempt) =>
          Promise.reject(attempt <= CAP ? throttleRefusal() : terminalDeleteRefusal()),
      });
      const instance = provider.make();

      for (let i = 0; i < CAP; i += 1) {
        await expect(
          instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
        ).rejects.toThrow(/Rate exceeded/);
        now += 60_000;
      }

      expect(deleteAttempts).toBe(CAP);
      expect(flipOffCalls()).toHaveLength(CAP);
      expect(reEnableCalls()).toHaveLength(0);
      expect(registrySize(instance)).toBe(1);

      now += DELETE_BUDGET_REUSE_WINDOW_MS + 1;

      await expect(
        instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, PLAIN_DELETE)
      ).rejects.toThrow(/Attempt to change a resource which is still in use/);

      expect(deleteAttempts).toBe(CAP + 1);
      expect(flipOffCalls()).toHaveLength(CAP);
      expect(reEnableCalls()).toHaveLength(0);
      expect(registrySize(instance)).toBe(0);
    }, 120_000);

    it('holds the record for the window an explicit larger --resource-timeout raised (#8742)', async () => {
      setResolvedResourceTimeouts({ perTypeMs: { [provider.resourceType]: 2 * 3_600_000 } });
      try {
        let now = 0;
        dynamoDbDeleteBudgetOverride.clock = (): number => now;
        install({
          protectionOn: true,
          onDelete: (attempt) =>
            Promise.reject(attempt <= 1 ? throttleRefusal() : terminalDeleteRefusal()),
        });
        const instance = provider.make();
        await expect(
          instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
        ).rejects.toThrow(/Rate exceeded/);
        expect(registrySize(instance)).toBe(1);
        now += DELETE_BUDGET_REUSE_WINDOW_MS + 1;
        await expect(
          instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, PLAIN_DELETE)
        ).rejects.toThrow(/Attempt to change a resource which is still in use/);
        expect(reEnableCalls()).toHaveLength(1);
      } finally {
        clearResolvedResourceTimeouts();
      }
    }, 120_000);

    it('sizes the delete allowance and its reuse window from an explicit larger --resource-timeout (#8742)', async () => {
      setResolvedResourceTimeouts({ perTypeMs: { [provider.resourceType]: 2 * 3_600_000 } });
      try {
        install({ protectionOn: false, onDelete: () => Promise.reject(throttleRefusal()) });
        const instance = provider.make();
        const acquire = vi.spyOn(
          (instance as unknown as { deleteBudgets: { acquire: (...a: unknown[]) => unknown } })
            .deleteBudgets,
          'acquire'
        );
        await expect(
          instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, PLAIN_DELETE)
        ).rejects.toThrow(/Rate exceeded/);
        const [, totalMs, , reuseWithinMs] = acquire.mock.calls[0] ?? [];
        expect(totalMs).toBe(2 * 3_600_000 - DYNAMODB_DELETE_DEADLINE_MARGIN_MS);
        expect(reuseWithinMs).toBe(2 * 3_600_000);
      } finally {
        clearResolvedResourceTimeouts();
      }
    }, 120_000);

    it('releases it on the Ctrl-C route as well, which is the one that most needs it', async () => {
      install({
        protectionOn: true,
        onDelete: () => Promise.reject(new InterruptedWaitError('DeleteTable')),
      });
      const instance = provider.make();

      await expect(
        instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
      ).rejects.toThrow(/interrupted by user \(SIGINT\)/);

      expect(flipOffCalls()).toHaveLength(1);
      const compensations = reEnableCalls().length;
      expect(compensations).toBe(1);

      await expect(
        instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, PLAIN_DELETE)
      ).rejects.toThrow(plainRefusal(/interrupted by user \(SIGINT\)/));

      expect(deleteAttempts).toBe(plainDeleteAttempts(2));
      expect(flipOffCalls()).toHaveLength(1);
      expect(reEnableCalls()).toHaveLength(compensations);
      expect(registrySize(instance)).toBe(0);
    }, 120_000);

    it('releases under the REGION-QUALIFIED key, not under the bare table name', async () => {
      const REGIONAL: DeleteContext = { removeProtection: true, expectedRegion: CLIENT_REGION };
      const REGIONAL_PLAIN: DeleteContext = { expectedRegion: CLIENT_REGION };
      install({ protectionOn: true, onDelete: () => Promise.reject(terminalDeleteRefusal()) });
      const instance = provider.make();

      await expect(
        instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REGIONAL)
      ).rejects.toThrow(/Attempt to change a resource which is still in use/);

      expect(flipOffCalls()).toHaveLength(1);
      const compensations = reEnableCalls().length;
      expect(compensations).toBe(1);

      await expect(
        instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REGIONAL_PLAIN)
      ).rejects.toThrow(plainRefusal(/Attempt to change a resource which is still in use/));

      expect(deleteAttempts).toBe(plainDeleteAttempts(2));
      expect(flipOffCalls()).toHaveLength(1);
      expect(reEnableCalls()).toHaveLength(compensations);
      expect(registrySize(instance)).toBe(0);
    }, 120_000);

    it('still re-enables when a THROTTLE sequence ENDS terminally, so the release cannot go unconditional', async () => {
      install({
        protectionOn: true,
        onDelete: (attempt) =>
          Promise.reject(attempt < 3 ? throttleRefusal() : terminalDeleteRefusal()),
      });
      const instance = provider.make();

      await expect(
        instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
      ).rejects.toThrow(/Rate exceeded/);
      await expect(
        instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
      ).rejects.toThrow(/Rate exceeded/);
      expect(reEnableCalls()).toHaveLength(0);

      await expect(
        instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
      ).rejects.toThrow(/Attempt to change a resource which is still in use/);

      expect(deleteAttempts).toBe(3);
      expect(flipOffCalls()).toHaveLength(3);
      expect(reEnableCalls()).toHaveLength(1);
      expect(reEnableCalls()[0]?.input).toMatchObject({
        TableName: TABLE_NAME,
        DeletionProtectionEnabled: true,
      });
      expect(registrySize(instance)).toBe(0);
    }, 120_000);

    it('KEEPS it when the compensating re-enable FAILED, so a later delete can retry the one cdkd owes', async () => {
      install({
        protectionOn: true,
        onDelete: () => Promise.reject(terminalDeleteRefusal()),
        onReEnable: (call) =>
          call === 1
            ? Promise.reject(
                Object.assign(new Error('Table is being updated'), {
                  name: 'ResourceInUseException',
                })
              )
            : Promise.resolve({}),
      });
      const instance = provider.make();

      await expect(
        instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
      ).rejects.toThrow(/Attempt to change a resource which is still in use/);

      expect(flipOffCalls()).toHaveLength(1);
      expect(reEnableCalls()).toHaveLength(1);
      expect(errorLines()).toContain('could NOT re-enable');

      await expect(
        instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, PLAIN_DELETE)
      ).rejects.toThrow(/Attempt to change a resource which is still in use/);

      expect(deleteAttempts).toBe(2);
      expect(flipOffCalls()).toHaveLength(1);
      expect(reEnableCalls()).toHaveLength(2);
      expect(reEnableCalls()[1]?.input).toMatchObject({
        TableName: TABLE_NAME,
        DeletionProtectionEnabled: true,
      });
      expect(registrySize(instance)).toBe(0);
    }, 120_000);
  }
);
