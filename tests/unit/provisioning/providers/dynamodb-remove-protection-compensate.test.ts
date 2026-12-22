import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  DescribeTableCommand,
  DeleteTableCommand,
  ResourceInUseException,
  ResourceNotFoundException,
  UpdateTableCommand,
} from '@aws-sdk/client-dynamodb';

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
  const actual =
    await importOriginal<typeof import('@aws-sdk/client-application-auto-scaling')>();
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
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
} from '../../../../src/provisioning/interrupt-watch.js';
import type { DeleteContext } from '../../../../src/provisioning/region-check.js';
import {
  FORGED_CTRL,
  FORGED_QUOTE,
  expectWithheld,
} from '../pasteable-aws-command-assert.js';
import {
  DYNAMODB_DELETE_MIN_RESOURCE_TIMEOUT_MS,
  type ProtectionCompensationOutcome,
  ProtectionFlipRegistry,
  compensateRemovedDeletionProtection,
  dynamoDbDeleteBudgetOverride,
} from '../../../../src/provisioning/providers/dynamodb-delete-budget.js';

const logger = getLogger() as unknown as {
  debug: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
};

function warnLines(): string {
  return logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
}
function errorLines(): string {
  return logger.error.mock.calls.map((c) => String(c[0])).join('\n');
}
function debugLines(): string {
  return logger.debug.mock.calls.map((c) => String(c[0])).join('\n');
}

const TABLE_NAME = 'orders';
const LOGICAL_ID = 'Orders';
const REMOVE_PROTECTION: DeleteContext = { removeProtection: true };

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

function describeCalls(): DescribeTableCommand[] {
  return mockSend.mock.calls
    .map((c) => c[0])
    .filter((command): command is DescribeTableCommand => command instanceof DescribeTableCommand);
}

/**
 * Not AccessDeniedException: its "is not authorized to perform" text is retryable and takes the
 * wrong arm.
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

function indexBusyRefusal(): Error {
  return Object.assign(
    new Error('Cannot delete table while indexes are being created, updated, or deleted'),
    { name: 'ResourceInUseException' }
  );
}

interface TableShape {
  protectionOn: boolean;
  extraReplicas?: string[];
}

interface Behaviour extends TableShape {
  onDelete: () => Promise<unknown>;
  tableId?: () => string | undefined;
  describeError?: () => Error | undefined;
  reEnableFails?: boolean;
  reEnableError?: () => Error;
  onDescribe?: (n: number) => void;
  observeFails?: boolean;
  observeError?: () => Error;
  flipFails?: boolean;
  flipError?: () => Error;
  afterDeleteDescribeError?: () => Error;
}

/** DescribeTable must report the guard OFF after the flip, so observing after the flip is caught. */
function install(behaviour: Behaviour): void {
  let flipped = false;
  let deleted = false;
  let describes = 0;
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof DescribeTableCommand) {
      describes += 1;
      behaviour.onDescribe?.(describes);
      if (describes === 1 && behaviour.observeFails === true) {
        return Promise.reject(
          behaviour.observeError?.() ??
            Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })
        );
      }
      if (deleted && behaviour.afterDeleteDescribeError !== undefined) {
        return Promise.reject(behaviour.afterDeleteDescribeError());
      }
      const describeError = behaviour.describeError?.();
      if (describeError !== undefined) return Promise.reject(describeError);
      return Promise.resolve({
        Table: {
          TableName: TABLE_NAME,
          TableId: behaviour.tableId?.(),
          TableStatus: 'ACTIVE',
          DeletionProtectionEnabled: behaviour.protectionOn && !flipped,
          GlobalSecondaryIndexes: [],
          Replicas: [
            { RegionName: 'us-east-1', ReplicaStatus: 'ACTIVE' },
            ...(behaviour.extraReplicas ?? []).map((r) => ({
              RegionName: r,
              ReplicaStatus: 'ACTIVE',
            })),
          ],
        },
      });
    }
    if (command instanceof UpdateTableCommand) {
      if (command.input.DeletionProtectionEnabled === false) {
        if (behaviour.flipFails === true) {
          return Promise.reject(
            behaviour.flipError?.() ??
              Object.assign(new Error('Table is being updated'), { name: 'ResourceInUseException' })
          );
        }
        flipped = true;
        return Promise.resolve({});
      }
      if (command.input.DeletionProtectionEnabled === true) {
        return behaviour.reEnableFails
          ? Promise.reject(
              behaviour.reEnableError?.() ??
                Object.assign(new Error('Table is being updated'), {
                  name: 'ResourceInUseException',
                })
            )
          : Promise.resolve({});
      }
      return Promise.resolve({});
    }
    if (command instanceof DeleteTableCommand) {
      return behaviour.onDelete().then((result) => {
        deleted = true;
        return result;
      });
    }
    return Promise.resolve({});
  });
}

interface ProviderCase {
  readonly resourceType: string;
  readonly typeLabel: string;
  readonly make: () => {
    delete: (
      logicalId: string,
      physicalId: string,
      resourceType: string,
      properties?: Record<string, unknown>,
      context?: DeleteContext
    ) => Promise<void>;
  };
  readonly armInterruptRoute: (fire: () => void) => Behaviour;
  /** Keep a literal count: it catches an unconditional DescribeTable added to the delete path. */
  readonly describesWithoutRemoveProtection: number;
}

// Keep literals: a list derived from src/ goes blind when an entry is removed.
const PROVIDERS: readonly ProviderCase[] = [
  {
    resourceType: 'AWS::DynamoDB::Table',
    typeLabel: 'table',
    make: () => new DynamoDBTableProvider(),
    armInterruptRoute: (fire) => ({
      protectionOn: true,
      onDelete: () => {
        fire();
        return Promise.reject(indexBusyRefusal());
      },
    }),
    describesWithoutRemoveProtection: 0,
  },
  {
    resourceType: 'AWS::DynamoDB::GlobalTable',
    typeLabel: 'GlobalTable',
    make: () => new DynamoDBGlobalTableProvider(),
    armInterruptRoute: (fire) => ({
      protectionOn: true,
      extraReplicas: ['us-west-2'],
      // Fire on describe 4, the replica-gone poll's first: an earlier signal reaches no listener
      // and is lost.
      onDescribe: (n) => {
        if (n === 4) fire();
      },
      onDelete: () => Promise.resolve({}),
    }),
    describesWithoutRemoveProtection: 1,
  },
];

/**
 * The interrupt watch arms only when a command owns interrupts; without this override, interrupt
 * cases run unarmed.
 */
function armInterruptWatchForSuite(): void {
  disarmInterruptWatchForTests();
  interruptWatchTestSeam.commandOwnsInterrupts = () => true;
}

let baseline: readonly unknown[] = [];

function fireInterrupt(): void {
  const ours = process.listeners('SIGINT').filter((l) => !baseline.includes(l));
  for (const listener of ours) (listener as unknown as () => void)();
}

describe.each(PROVIDERS)(
  '$resourceType --remove-protection compensation (#1978)',
  (provider: ProviderCase) => {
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
      armInterruptWatchForSuite();
      baseline = process.listeners('SIGINT');
    });

    afterEach(() => {
      delete autoScalingRetryDelays.sleep;
      delete tableRetryDelays.sleep;
      delete globalTableRetryDelays.sleep;
      disarmInterruptWatchForTests();
      delete interruptWatchTestSeam.commandOwnsInterrupts;
    });

    it.each([
      { scenario: 'retries a refused DeleteTable for the same table', outcome: 'retry' },
      { scenario: 'does not retry with an exhausted delete budget', outcome: 'exhausted' },
      {
        scenario: 'neither re-deletes nor restores protection on a replacement table',
        outcome: 'replaced',
      },
    ])('$scenario after a tag conflict', async ({ outcome }) => {
      vi.useFakeTimers();
      let now = 0;
      dynamoDbDeleteBudgetOverride.totalMs = 60_000;
      dynamoDbDeleteBudgetOverride.clock = () => now;
      try {
        let deletes = 0;
        let describesAfterRefusal = 0;
        let refusedAt = Infinity;
        const replacing = outcome === 'replaced';
        install({
          protectionOn: replacing,
          tableId: () => replacing && Date.now() > refusedAt ? 'tid-replacement' : 'tid-original',
          onDescribe: () => {
            if (deletes === 1) describesAfterRefusal += 1;
          },
          onDelete: () => {
            deletes += 1;
            if (deletes !== 1) return Promise.resolve({});
            refusedAt = Date.now();
            if (outcome === 'exhausted') now += 60_000;
            return Promise.reject(
              new ResourceInUseException({
                message:
                  'Attempt to change a resource which is still in use: Table tags are being updated: example',
                $metadata: {},
              })
            );
          },
          afterDeleteDescribeError: () => new ResourceNotFoundException({ message: 'Gone', $metadata: {} }),
        });

        const deletion = provider.make().delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, {
          removeProtection: replacing,
          ...(provider.resourceType === 'AWS::DynamoDB::Table' && {
            recordedAttributes: { TableId: 'tid-original' },
          }),
        });
        const result =
          outcome === 'retry'
            ? expect(deletion).resolves.toBeUndefined()
            : expect(deletion).rejects.toThrow();
        await vi.runAllTimersAsync();
        await result;

        expect(deletes).toBe(outcome === 'retry' ? 2 : 1);
        if (outcome !== 'exhausted') expect(describesAfterRefusal).toBeGreaterThan(0);
        if (replacing) {
          expect(flipOffCalls()).toHaveLength(1);
          expect(reEnableCalls()).toHaveLength(0);
        }
      } finally {
        delete dynamoDbDeleteBudgetOverride.totalMs;
        delete dynamoDbDeleteBudgetOverride.clock;
        vi.useRealTimers();
      }
    });

    it.each([
      { scenario: 'retries with the pre-flip TableId absent from state', outcome: 'retry' },
      ...(provider.resourceType === 'AWS::DynamoDB::Table' ? [{ scenario: 'retries with only the TableId proven in the journal', outcome: 'journal' }] : []),
      { scenario: 'restores protection on the original table after the wait spends the budget', outcome: 'original' },
      { scenario: 'leaves a replacement unprotected after the wait spends the budget', outcome: 'replacement' },
      { scenario: 'stops when the identity read spends the rest of the budget', outcome: 'read budget' },
      { scenario: 'stops and restores on SIGINT during the identity read', outcome: 'interrupt' },
      { scenario: 'restores only the original table on SIGINT during the index retry', outcome: 'index interrupt' },
      ...(provider.resourceType === 'AWS::DynamoDB::GlobalTable'
        ? [{ scenario: 'stops before deleting a replacement observed after the protection flip', outcome: 'after flip' }]
        : []),
      { scenario: 'treats a table gone during the tag wait as deleted', outcome: 'gone' },
      { scenario: 'reports the last index refusal when the mixed wait expires', outcome: 'index budget' },
      { scenario: 'suppresses delete and restore when the identity read is denied', outcome: 'denied' },
      { scenario: 'suppresses delete and restore when the identity read omits TableId', outcome: 'missing' },
      { scenario: 'stops after a replacement during a subsequent index-busy retry', outcome: 'index busy' },
    ])('$scenario after a tag conflict', async ({ outcome }) => {
      vi.useFakeTimers();
      let now = 0;
      dynamoDbDeleteBudgetOverride.totalMs = 60_000;
      dynamoDbDeleteBudgetOverride.clock = () => now;
      try {
        let deletes = 0;
        let refusedAt = Infinity;
        let rereads = 0;
        let indexBackoffs = 0;
        const refusal = new ResourceInUseException({
          message:
            'Attempt to change a resource which is still in use: Table tags are being updated: example',
          $metadata: {},
        });
        const lastRefusal = indexBusyRefusal();
        const indexBackoff = (): Promise<void> => {
          indexBackoffs += 1;
          if (outcome === 'index interrupt') fireInterrupt();
          return Promise.resolve();
        };
        tableRetryDelays.sleep = indexBackoff;
        globalTableRetryDelays.sleep = indexBackoff;
        const afterTagWait = (): boolean => Date.now() > refusedAt;
        const notFound = (): ResourceNotFoundException =>
          new ResourceNotFoundException({ message: 'Gone', $metadata: {} });
        const removeProtection = outcome !== 'journal';
        install({
          protectionOn: removeProtection,
          tableId: () => {
            if (outcome === 'after flip' && flipOffCalls().length) return 'tid-replacement';
            if (!afterTagWait()) return 'tid-original';
            if (outcome === 'missing') return undefined;
            if (outcome === 'replacement' || (outcome === 'index busy' && indexBackoffs > 0)) return 'tid-replacement';
            return 'tid-original';
          },
          describeError: () => {
            if (!afterTagWait()) return undefined;
            rereads += 1;
            if (outcome === 'gone') return notFound();
            if (outcome === 'denied') {
              return Object.assign(new Error('DescribeTable denied'), { name: 'AccessDeniedException' });
            }
            if (outcome === 'read budget' || (outcome === 'index budget' && indexBackoffs > 0)) now += 60_000;
            if (outcome === 'interrupt' && rereads === 1) fireInterrupt();
            return undefined;
          },
          onDelete: () => {
            deletes += 1;
            if (deletes === 1) {
              refusedAt = Date.now();
              if (outcome === 'original' || outcome === 'replacement') {
                setTimeout(() => { now += 60_000; }, 500);
              }
              return Promise.reject(refusal);
            }
            if (outcome.startsWith('index ') && deletes === 2) {
              return Promise.reject(lastRefusal);
            }
            return Promise.resolve({});
          },
          afterDeleteDescribeError: notFound,
        });

        const deletion = provider.make().delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, {
          expectedRegion: 'us-east-1',
          removeProtection,
          ...(outcome === 'journal' && { failedCreateOrphan: true, failedCreateTableId: 'tid-original' }),
          ...(outcome !== 'journal' && outcome !== 'retry' && provider.resourceType === 'AWS::DynamoDB::Table' && {
            recordedAttributes: { TableId: 'tid-original' },
          }),
        });
        let result: Promise<void>;
        if (outcome === 'journal' || outcome === 'retry' || outcome === 'gone') {
          result = expect(deletion).resolves.toBeUndefined();
        } else if (outcome === 'index budget') {
          result = expect(deletion.catch((error: Error) => error.cause)).resolves.toBe(lastRefusal);
        } else if (outcome === 'interrupt' || outcome === 'index interrupt') {
          result = expect(deletion).rejects.toThrow(/interrupted by user \(SIGINT\)/);
        } else if (outcome === 'original' || outcome === 'replacement' || outcome === 'read budget') {
          result = expect(deletion.catch((error: Error) => error.cause)).resolves.toBe(refusal);
        } else {
          result = expect(deletion).rejects.toThrow();
        }
        await vi.runAllTimersAsync();
        await result;

        if (outcome === 'after flip') {
          expect(deletes).toBe(0);
          expect(flipOffCalls()).toHaveLength(1);
          expect(reEnableCalls()).toHaveLength(0);
          return;
        }
        expect(deletes).toBe(outcome === 'journal' || outcome === 'retry' || outcome.startsWith('index ') ? 2 : 1);
        if (outcome === 'gone') expect(rereads).toBe(1);
        else expect(rereads).toBeGreaterThan(0);
        expect(indexBackoffs).toBe(outcome.startsWith('index ') ? 1 : 0);
        expect(flipOffCalls()).toHaveLength(removeProtection ? 1 : 0);
        expect(reEnableCalls()).toHaveLength(outcome.endsWith('interrupt') || outcome === 'original' || outcome.endsWith('budget') ? 1 : 0);
      } finally {
        delete dynamoDbDeleteBudgetOverride.totalMs;
        delete dynamoDbDeleteBudgetOverride.clock;
        vi.useRealTimers();
      }
    });

    it('re-enables the guard when the delete fails terminally, and still reports the delete failure', async () => {
      install({ protectionOn: true, onDelete: () => Promise.reject(terminalDeleteRefusal()) });

      await expect(
        provider
          .make()
          .delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
      ).rejects.toThrow(/Attempt to change a resource which is still in use/);

      expect(flipOffCalls()).toHaveLength(1);
      expect(reEnableCalls()).toHaveLength(1);
      expect(reEnableCalls()[0]?.input).toMatchObject({
        TableName: TABLE_NAME,
        DeletionProtectionEnabled: true,
      });
      expect(warnLines()).toContain(`re-enabled on ${TABLE_NAME}`);
      expect(errorLines()).not.toContain('could NOT re-enable');
    }, 120_000);

    it('does NOT re-enable a guard that was already off before the run', async () => {
      install({ protectionOn: false, onDelete: () => Promise.reject(terminalDeleteRefusal()) });

      await expect(
        provider
          .make()
          .delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
      ).rejects.toThrow(/Attempt to change a resource which is still in use/);

      expect(flipOffCalls()).toHaveLength(1);
      expect(reEnableCalls()).toHaveLength(0);
      expect(warnLines()).not.toContain('re-enabled on');
    }, 120_000);

    it('surfaces the delete failure AND names the table when the re-enable itself fails', async () => {
      install({
        protectionOn: true,
        onDelete: () => Promise.reject(terminalDeleteRefusal()),
        reEnableFails: true,
      });

      await expect(
        provider
          .make()
          .delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
      ).rejects.toThrow(/Attempt to change a resource which is still in use/);

      expect(reEnableCalls()).toHaveLength(1);
      expect(errorLines()).toContain('could NOT re-enable');
      expect(errorLines()).toContain(`DeletionProtectionEnabled on ${TABLE_NAME}`);
      expect(errorLines()).toContain(
        `aws dynamodb update-table --table-name ${TABLE_NAME} --deletion-protection-enabled`
      );
    }, 120_000);

    it.skipIf(provider.resourceType !== 'AWS::DynamoDB::Table')(
      'masks a secret spelled in the failed re-enable class',
      async () => {
        install({
          protectionOn: true,
          onDelete: () => Promise.reject(terminalDeleteRefusal()),
          reEnableFails: true,
          reEnableError: () => Object.assign(new Error('denied'), { name: 'Denieds3cr3tException', $fault: 'client', $metadata: { httpStatusCode: 400 } }),
        });

        await expect(
          provider
            .make()
            .delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, {
              ...REMOVE_PROTECTION,
              maskSecrets: (t: string) => t.split('s3cr3t').join('***'),
            })
        ).rejects.toThrow(/Attempt to change a resource which is still in use/);

        expect(errorLines()).toContain('(Denied***Exception. Re-run with --verbose');
        expect(errorLines()).not.toContain('s3cr3t');
      },
      120_000
    );

    it('re-enables the guard when a Ctrl-C aborts the path after the flip', async () => {
      install(provider.armInterruptRoute(fireInterrupt));

      await expect(
        provider
          .make()
          .delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
      ).rejects.toThrow(/interrupted by user \(SIGINT\)/);

      expect(flipOffCalls()).toHaveLength(1);
      expect(reEnableCalls()).toHaveLength(1);
      expect(reEnableCalls()[0]?.input).toMatchObject({
        TableName: TABLE_NAME,
        DeletionProtectionEnabled: true,
      });
    }, 120_000);

    it('re-enables after a Ctrl-C even when the resource NAME reads as retryable', async () => {
      // Names deliberately contain the retryable pattern `DependencyViolation`.
      const logicalId = 'DependencyViolationHandler';
      const physicalId = 'orders-DependencyViolation';
      install(provider.armInterruptRoute(fireInterrupt));

      await expect(
        provider.make().delete(logicalId, physicalId, provider.resourceType, {}, REMOVE_PROTECTION)
      ).rejects.toThrow(/interrupted by user \(SIGINT\)/);

      expect(reEnableCalls()).toHaveLength(1);
      expect(reEnableCalls()[0]?.input).toMatchObject({
        TableName: physicalId,
        DeletionProtectionEnabled: true,
      });
    }, 120_000);

    it('does NOT re-enable on a RETRYABLE failure, which the outer loop re-enters', async () => {
      install({ protectionOn: true, onDelete: () => Promise.reject(throttleRefusal()) });

      await expect(
        provider
          .make()
          .delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
      ).rejects.toThrow(/Rate exceeded/);

      expect(flipOffCalls()).toHaveLength(1);
      expect(reEnableCalls()).toHaveLength(0);
    }, 120_000);

    it('does NOT touch the guard at all when --remove-protection was not asked for', async () => {
      install({ protectionOn: true, onDelete: () => Promise.reject(terminalDeleteRefusal()) });

      await expect(
        provider.make().delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, {})
      ).rejects.toThrow(
        provider.resourceType === 'AWS::DynamoDB::GlobalTable'
          ? /deletion protection enabled in .*cdkd changed nothing/
          : /Attempt to change a resource which is still in use/
      );

      expect(flipOffCalls()).toHaveLength(0);
      expect(reEnableCalls()).toHaveLength(0);
      expect(describeCalls()).toHaveLength(provider.describesWithoutRemoveProtection);
    }, 120_000);

    it('re-enables when a RETRY re-enters delete() and the SECOND attempt fails terminally', async () => {
      let deleteAttempts = 0;
      install({
        protectionOn: true,
        onDelete: () => {
          deleteAttempts += 1;
          return Promise.reject(deleteAttempts === 1 ? throttleRefusal() : terminalDeleteRefusal());
        },
      });
      const instance = provider.make();

      await expect(
        instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
      ).rejects.toThrow(/Rate exceeded/);
      expect(reEnableCalls()).toHaveLength(0);

      await expect(
        instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
      ).rejects.toThrow(/Attempt to change a resource which is still in use/);

      expect(deleteAttempts).toBe(2);
      expect(flipOffCalls()).toHaveLength(2);
      expect(reEnableCalls()).toHaveLength(1);
      expect(reEnableCalls()[0]?.input).toMatchObject({
        TableName: TABLE_NAME,
        DeletionProtectionEnabled: true,
      });
      expect(warnLines()).toContain(`re-enabled on ${TABLE_NAME}`);
    }, 120_000);

    it('re-enables after a retry sequence that OUTLIVES the reuse window (#2211)', async () => {
      const WINDOW_MS = DYNAMODB_DELETE_MIN_RESOURCE_TIMEOUT_MS;
      let now = 0;
      dynamoDbDeleteBudgetOverride.clock = () => now;
      try {
        let deleteAttempts = 0;
        install({
          protectionOn: true,
          onDelete: () => {
            deleteAttempts += 1;
            return Promise.reject(
              deleteAttempts < 3 ? throttleRefusal() : terminalDeleteRefusal()
            );
          },
        });
        const instance = provider.make();

        await expect(
          instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
        ).rejects.toThrow(/Rate exceeded/);
        expect(reEnableCalls()).toHaveLength(0);

        now += WINDOW_MS - 60_000;
        await expect(
          instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
        ).rejects.toThrow(/Rate exceeded/);
        expect(reEnableCalls()).toHaveLength(0);

        now += WINDOW_MS - 60_000;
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
        expect(warnLines()).toContain(`re-enabled on ${TABLE_NAME}`);
      } finally {
        delete dynamoDbDeleteBudgetOverride.clock;
      }
    }, 120_000);

    it('does NOT claim the table is LIVE when the re-enable itself gets ResourceNotFound (#2224)', async () => {
      install({
        protectionOn: true,
        onDelete: () =>
          Promise.reject(new ResourceNotFoundException({ message: 'not found', $metadata: {} })),
        reEnableFails: true,
        reEnableError: () =>
          new ResourceNotFoundException({ message: 'Requested resource not found', $metadata: {} }),
      });

      const instance = provider.make();
      await expect(
        instance.delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, {
          ...REMOVE_PROTECTION,
          expectedRegion: 'eu-west-1',
        })
      ).rejects.toThrow(/Refusing to treat NotFound as idempotent delete success/);

      expect(reEnableCalls()).toHaveLength(1);
      expect(errorLines()).not.toContain('LIVE with its deletion protection still off');
      expect(errorLines()).not.toContain('could NOT re-enable');
      expect(debugLines()).not.toContain('ResourceNotFound');
      expect(warnLines()).toContain('could not re-enable');
      expect(warnLines()).toContain('not in this region or account');
      expect(registrySize(instance)).toBe(1);
    }, 120_000);

    it('does NOT re-enable when the pre-flip OBSERVATION itself failed', async () => {
      install({
        protectionOn: true,
        observeFails: true,
        onDelete: () => Promise.reject(terminalDeleteRefusal()),
      });

      await expect(
        provider
          .make()
          .delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
      ).rejects.toThrow(/Attempt to change a resource which is still in use/);

      expect(flipOffCalls()).toHaveLength(1);
      expect(reEnableCalls()).toHaveLength(0);
      expect(warnLines()).not.toContain('re-enabled on');
    }, 120_000);

    it("masks the failed observation's debug line with the delete's maskSecrets (#5180)", async () => {
      install({
        protectionOn: true,
        observeFails: true,
        observeError: () =>
          Object.assign(new Error(`Rate exceeded for ${TABLE_NAME}`), {
            name: 'ThrottlingException',
          }),
        onDelete: () => Promise.reject(terminalDeleteRefusal()),
      });
      await expect(
        provider.make().delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, {
          ...REMOVE_PROTECTION,
          maskSecrets: (text: string) => text.split(TABLE_NAME).join('***'),
        })
      ).rejects.toThrow(/Attempt to change a resource which is still in use/);
      const line = logger.debug.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.startsWith('Could not read DeletionProtectionEnabled'));
      expect(line).toBe(
        'Could not read DeletionProtectionEnabled on *** before disabling it: Rate exceeded for ***'
      );
    }, 120_000);

    it('masks the flip-off and post-flip wait failure lines with the delete\'s maskSecrets (#5180)', async () => {
      const awsError = (what: string) =>
        Object.assign(new Error(`${what} for ${TABLE_NAME}`), { name: 'InternalServerError' });
      const run = async (b: Partial<Behaviour>) => {
        logger.debug.mockClear();
        install({ protectionOn: true, onDelete: () => Promise.reject(terminalDeleteRefusal()), ...b });
        await provider
          .make()
          .delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, {
            ...REMOVE_PROTECTION,
            maskSecrets: (text: string) => text.split(TABLE_NAME).join('***'),
          })
          .catch(() => undefined);
        return logger.debug.mock.calls
          .map((c) => String(c[0]))
          .filter((l) => l.startsWith('Could not '));
      };
      const flipLines = await run({ flipFails: true, flipError: () => awsError('flip refused') });
      const flip = flipLines.find((l) => l.startsWith('Could not disable DeletionProtectionEnabled'));
      expect(flip).toContain('flip refused for ***');
      expect(flip).not.toContain(TABLE_NAME);
      const waitLines = await run({
        onDescribe: (n) => {
          if (n === 2) throw awsError('wait failed');
        },
      });
      const wait = waitLines.find((l) => l.startsWith('Could not wait for table'));
      expect(wait).toContain('wait failed for ***');
      expect(wait).not.toContain(TABLE_NAME);
    }, 120_000);

    it('flattens a line break in the failed observation, masking the value first (#5180)', async () => {
      const secret = 'first\nsecond';
      install({
        protectionOn: true,
        observeFails: true,
        observeError: () =>
          Object.assign(new Error(`Rate exceeded for ${secret}`), { name: 'ThrottlingException' }),
        onDelete: () => Promise.reject(terminalDeleteRefusal()),
      });
      await expect(
        provider.make().delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, {
          ...REMOVE_PROTECTION,
          maskSecrets: (text: string) => text.split(secret).join('***'),
        })
      ).rejects.toThrow(/Attempt to change a resource which is still in use/);
      const line = logger.debug.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.startsWith('Could not read DeletionProtectionEnabled'));
      expect(line).toBe(
        `Could not read DeletionProtectionEnabled on ${TABLE_NAME} before disabling it: Rate exceeded for ***`
      );
    }, 120_000);

    it('does NOT re-enable when the flip-off UpdateTable was REJECTED', async () => {
      install({
        protectionOn: true,
        flipFails: true,
        onDelete: () => Promise.reject(terminalDeleteRefusal()),
      });

      await expect(
        provider
          .make()
          .delete(LOGICAL_ID, TABLE_NAME, provider.resourceType, {}, REMOVE_PROTECTION)
      ).rejects.toThrow(/Attempt to change a resource which is still in use/);

      expect(flipOffCalls()).toHaveLength(1);
      expect(reEnableCalls()).toHaveLength(0);
      expect(errorLines()).not.toContain('could NOT re-enable');
    }, 120_000);
  }
);


describe('AWS::DynamoDB::GlobalTable: an ACCEPTED delete is never compensated (#1978)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    mockAutoScalingSend.mockReset();
    logger.debug.mockClear();
    logger.warn.mockClear();
    logger.error.mockClear();
    mockAutoScalingSend.mockResolvedValue({ ScalableTargets: [], ScalingPolicies: [] });
    autoScalingRetryDelays.sleep = () => Promise.resolve();
    globalTableRetryDelays.sleep = () => Promise.resolve();
  });

  afterEach(() => {
    delete autoScalingRetryDelays.sleep;
    delete globalTableRetryDelays.sleep;
  });

  it('does NOT re-enable when the gone-wait fails after DeleteTable succeeded', async () => {
    // Inject the wait's failure: the real timeout takes 600 polls of a real 1s sleep.
    install({
      protectionOn: true,
      onDelete: () => Promise.resolve({}),
      afterDeleteDescribeError: () => new Error(`Table ${TABLE_NAME} did not disappear within 600s`),
    });

    await expect(
      new DynamoDBGlobalTableProvider().delete(
        LOGICAL_ID,
        TABLE_NAME,
        'AWS::DynamoDB::GlobalTable',
        {},
        REMOVE_PROTECTION
      )
    ).rejects.toThrow(/did not disappear within/);

    expect(flipOffCalls()).toHaveLength(1);
    expect(reEnableCalls()).toHaveLength(0);
    expect(warnLines()).not.toContain('re-enabled on');
    expect(errorLines()).not.toContain('LIVE with its deletion protection still off');
  }, 120_000);
});

describe('ProtectionFlipRegistry (#1978)', () => {
  const KEY = 'us-east-1\u0000orders';
  const WINDOW_MS = 1_800_000;

  it('returns the SAME record on re-entry inside the reuse window', () => {
    const registry = new ProtectionFlipRegistry();
    const first = registry.acquire(KEY, WINDOW_MS);
    first.flippedOffByThisRun = true;

    expect(registry.acquire(KEY, WINDOW_MS).flippedOffByThisRun).toBe(true);
    expect(registry.size).toBe(1);
  });

  it('does NOT share a record across regions with the same table name', () => {
    const registry = new ProtectionFlipRegistry();
    registry.acquire('us-east-1\u0000orders', WINDOW_MS).flippedOffByThisRun = true;

    expect(registry.acquire('us-west-2\u0000orders', WINDOW_MS).flippedOffByThisRun).toBe(false);
    expect(registry.size).toBe(2);
  });

  it('starts a fresh record after release, and after the reuse window elapses', () => {
    const registry = new ProtectionFlipRegistry();
    registry.acquire(KEY, WINDOW_MS).flippedOffByThisRun = true;
    registry.release(KEY);
    expect(registry.size).toBe(0);
    expect(registry.acquire(KEY, WINDOW_MS).flippedOffByThisRun).toBe(false);

    // One registry per arm: every acquire restarts the idle window.
    let now = 0;
    const atBoundary = new ProtectionFlipRegistry();
    atBoundary.acquire(KEY, WINDOW_MS, () => now).flippedOffByThisRun = true;
    now = WINDOW_MS;
    expect(atBoundary.acquire(KEY, WINDOW_MS, () => now).flippedOffByThisRun).toBe(true);

    now = 0;
    const pastWindow = new ProtectionFlipRegistry();
    pastWindow.acquire(KEY, WINDOW_MS, () => now).flippedOffByThisRun = true;
    now = WINDOW_MS + 1;
    expect(pastWindow.acquire(KEY, WINDOW_MS, () => now).flippedOffByThisRun).toBe(false);
  });

  it('still AGES OUT a record that was reused, so sliding does not make it permanent', () => {
    let now = 0;
    const clock = (): number => now;
    const registry = new ProtectionFlipRegistry();

    registry.acquire(KEY, WINDOW_MS, clock).flippedOffByThisRun = true;

    now = WINDOW_MS - 1;
    expect(registry.acquire(KEY, WINDOW_MS, clock).flippedOffByThisRun).toBe(true);

    now += WINDOW_MS + 1;
    expect(registry.acquire(KEY, WINDOW_MS, clock).flippedOffByThisRun).toBe(false);
  });

  it('SLIDES the window on reuse, so a retry sequence outliving it keeps its latch (#2211)', () => {
    let now = 0;
    const clock = (): number => now;
    const registry = new ProtectionFlipRegistry();

    const attempt1 = registry.acquire(KEY, WINDOW_MS, clock);
    attempt1.flippedOffByThisRun = true;

    now += WINDOW_MS - 60_000;
    const attempt2 = registry.acquire(KEY, WINDOW_MS, clock);
    expect(attempt2).toBe(attempt1);
    expect(attempt2.flippedOffByThisRun).toBe(true);

    now += WINDOW_MS - 60_000;
    const attempt3 = registry.acquire(KEY, WINDOW_MS, clock);
    expect(attempt3).toBe(attempt1);
    expect(attempt3.flippedOffByThisRun).toBe(true);
    expect(registry.size).toBe(1);
  });

  it('skips the compensation once the delete was ACCEPTED', async () => {
    const calls: string[] = [];
    const stub = {
      debug: () => {},
      info: () => {},
      warn: (line: string) => calls.push(`warn:${line}`),
      error: (line: string) => calls.push(`error:${line}`),
    };
    const base = {
      error: terminalDeleteRefusal(),
      logicalId: LOGICAL_ID,
      physicalId: TABLE_NAME,
      typeLabel: 'GlobalTable',
      logger: stub as never,
    };

    let reEnables = 0;
    const accepted = await compensateRemovedDeletionProtection({
      ...base,
      flip: { flippedOffByThisRun: true, deleteAccepted: true },
      reEnable: async () => {
        reEnables += 1;
      },
    });
    expect(reEnables).toBe(0);
    expect(calls).toHaveLength(0);
    expect(accepted).toBe('not-applicable');

    const notAccepted = await compensateRemovedDeletionProtection({
      ...base,
      flip: { flippedOffByThisRun: true, deleteAccepted: false },
      reEnable: async () => {
        reEnables += 1;
      },
    });
    expect(reEnables).toBe(1);
    expect(calls.join('\n')).toContain(`re-enabled on ${TABLE_NAME}`);
    expect(notAccepted).toBe('restored');
  });
});

describe('compensateRemovedDeletionProtection: failed re-enable log level (#2224)', () => {
  interface Captured {
    debug: string[];
    warn: string[];
    error: string[];
    outcome: ProtectionCompensationOutcome;
  }

  function run(reEnableError: unknown, region?: string): Promise<Captured> {
    const captured: Captured = { debug: [], warn: [], error: [], outcome: 'not-applicable' };
    const stub = {
      debug: (line: string) => captured.debug.push(line),
      info: () => {},
      warn: (line: string) => captured.warn.push(line),
      error: (line: string) => captured.error.push(line),
    };
    return compensateRemovedDeletionProtection({
      flip: { flippedOffByThisRun: true, deleteAccepted: false },
      error: terminalDeleteRefusal(),
      logicalId: LOGICAL_ID,
      physicalId: TABLE_NAME,
      typeLabel: 'table',
      logger: stub as never,
      ...(region ? { region } : {}),
      reEnable: () => Promise.reject(reEnableError),
    }).then((outcome) => {
      captured.outcome = outcome;
      return captured;
    });
  }

  it('WARNS, without asserting the table is live, when the re-enable gets ResourceNotFound', async () => {
    const captured = await run(
      new ResourceNotFoundException({ message: 'Requested resource not found', $metadata: {} })
    );

    expect(captured.error).toHaveLength(0);
    expect(captured.debug).toHaveLength(1);
    expect(captured.debug[0]).toContain('Requested resource not found');

    const warned = captured.warn.join('\n');
    expect(warned).not.toContain('that table is LIVE');
    expect(warned).toContain('most commonly');
    expect(warned).toContain('not in this region or account');
    expect(warned).toContain(`aws dynamodb describe-table --table-name ${TABLE_NAME}`);
    expect(warned).toContain(`aws dynamodb update-table --table-name ${TABLE_NAME}`);
    expect(warned).toContain('(ResourceNotFoundException. Re-run with --verbose');
    expect(warned).not.toContain('Requested resource not found');
    expect(captured.outcome).toBe('failed');
  });

  it('renders --region on BOTH remediation commands when the caller knows it', async () => {
    const captured = await run(
      new ResourceNotFoundException({ message: 'Requested resource not found', $metadata: {} }),
      'eu-west-1'
    );

    const warned = captured.warn.join('\n');
    expect(warned).toContain(`describe-table --table-name ${TABLE_NAME} --region eu-west-1`);
    expect(warned).toContain(`update-table --table-name ${TABLE_NAME} --region eu-west-1`);
  });

  it('omits --region entirely when the caller does not know it', async () => {
    const captured = await run(
      new ResourceNotFoundException({ message: 'Requested resource not found', $metadata: {} })
    );

    expect(captured.warn.join('\n')).not.toContain('--region');
  });

  it('keeps the ERROR line for a re-enable that fails any OTHER way (control)', async () => {
    const captured = await run(
      Object.assign(new Error('Table is being updated'), { name: 'ResourceInUseException' })
    );

    expect(captured.debug).toHaveLength(0);
    expect(captured.warn).toHaveLength(0);
    expect(captured.error.join('\n')).toContain('could NOT re-enable');
    expect(captured.error.join('\n')).toContain('LIVE with its deletion protection still off');
    expect(captured.error.join('\n')).toContain(
      `aws dynamodb update-table --table-name ${TABLE_NAME}`
    );
    expect(captured.outcome).toBe('failed');
  });

  it('matches on the SDK error NAME, not on the class identity', async () => {
    const captured = await run(
      Object.assign(new Error('Requested resource not found'), {
        name: 'ResourceNotFoundException',
      })
    );

    expect(captured.error).toHaveLength(0);
    expect(captured.debug).toHaveLength(0);
    expect(captured.warn.join('\n')).toContain('could not re-enable');
  });
});

describe('compensateRemovedDeletionProtection: pasteable remediation commands (#3136)', () => {
  async function lines(physicalId: string, reEnableError: unknown, region?: string): Promise<string> {
    const out: string[] = [];
    const stub = {
      debug: () => {},
      info: () => {},
      warn: (line: string) => out.push(line),
      error: (line: string) => out.push(line),
    };
    await compensateRemovedDeletionProtection({
      flip: { flippedOffByThisRun: true, deleteAccepted: false },
      error: terminalDeleteRefusal(),
      logicalId: LOGICAL_ID,
      physicalId,
      typeLabel: 'table',
      logger: stub as never,
      ...(region ? { region } : {}),
      reEnable: () => Promise.reject(reEnableError),
    });
    return out.join('\n');
  }
  const rnf = (): unknown =>
    new ResourceNotFoundException({ message: 'Requested resource not found', $metadata: {} });
  const inUse = (): unknown =>
    Object.assign(new Error('Table is being updated'), { name: 'ResourceInUseException' });

  it('the ResourceNotFound arm withholds both commands for a forged table name carrying a quote', async () => {
    expectWithheld(await lines(FORGED_QUOTE, rnf(), 'eu-west-1'), 'aws dynamodb');
  });

  it('the ResourceNotFound arm withholds both commands for a control byte', async () => {
    expectWithheld(await lines(FORGED_CTRL, rnf()), 'aws dynamodb');
  });

  it('the live-table ERROR arm withholds its restore command for a quote and for a control byte', async () => {
    expectWithheld(await lines(FORGED_QUOTE, inUse()), 'aws dynamodb');
    const withheld = await lines(FORGED_CTRL, inUse());
    expectWithheld(withheld, 'aws dynamodb');
    expect(withheld).toContain('LIVE with its deletion protection still off');
  });
});

