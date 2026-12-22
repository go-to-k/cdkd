/**
 * go-to-k/cdkd#8837: a failed Cloud Control CREATE's remnant delete runs on
 * past the per-resource deadline (`--resource-timeout`), under
 * `continueAfterDeadline`: it is a cleanup that must finish, or the remnant
 * stays in AWS out of state. Scaffolding from the #8063 suite.
 *
 * go-to-k/cdkd#8063: a failed Cloud Control CREATE's remnant can still be in
 * its own create when the FAILED event arrives (`AWS::VpcLattice::TargetGroup`
 * read `CREATE_IN_PROGRESS`, measured), and the service refuses its delete
 * until it leaves that state. The remnant delete is re-sent while the handler
 * refuses it, on a bounded schedule, so the remnant does not stay in AWS out
 * of state (where it blocked the rollback's VPC delete).
 *
 * Driven through `create()` with a mocked Cloud Control client and a stubbed
 * `sleep`, so the REAL schedule runs.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors/marks.js';
import { deployStackRecordsView, withStackRecords } from '../../../src/deployment/stack-records-scope.js';

const mockCloudControlSend = vi.fn();
const mockLoggerWarn = vi.fn();
const mockLoggerInfo = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('ap-northeast-1') },
    },
    cloudFormation: { send: vi.fn(() => Promise.reject(new Error('no schema in this test'))) },
    lambda: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: mockLoggerInfo,
      warn: mockLoggerWarn,
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { resetUnsettledDeleteBudgetsForTests } from '../../../src/provisioning/cloud-control/handler-settle.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { REMNANT_DELETE_RETRY_DELAYS_MS } from '../../../src/provisioning/cloud-control/create.js';
import {
  FINAL_HANDLER_ERROR_CODES,
  UNSETTLED_DELETE_RESENDS,
} from '../../../src/provisioning/cloud-control/handler-settle.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  resetInterruptWatchLatch,
} from '../../../src/provisioning/interrupt-watch.js';

const TYPE = 'AWS::VpcLattice::TargetGroup';
const REMNANT = 'arn:aws:vpc-lattice:ap-northeast-1:123456789012:targetgroup/tg-0a3eac54f25124307';
// Copied from the live repro (ap-northeast-1, 2026-12-11).
const CREATE_FAILURE =
  'The request uses the same client token as a previous, but non-identical request. Do not reuse a ' +
  'client token with different requests, unless the requests are identical. (Service: VpcLattice, ' +
  'Status Code: 409, Request ID: 1b4a3e7c-ff82-4fa3-8bd8-de1716ff90a8) (SDK Attempt Count: 1)';
const STILL_CREATING =
  'Invalid resource status for this operation, resource id tg-0a3eac54f25124307, status: ' +
  'CREATE_IN_PROGRESS. (Service: VpcLattice, Status Code: 409, Request ID: dd7178c4-9b8b-4429-9628-32694cb746ff) ' +
  '(SDK Attempt Count: 1)';

type Verdict = { status: 'SUCCESS' } | { status: 'FAILED'; code: string; message: string };

/**
 * Cloud Control answering one failed CREATE, then each DeleteResource with the
 * next of `deletes` (the last one repeats).
 */
function scriptCloudControl(deletes: Verdict[]): { deleteCalls: () => number } {
  let deleteCount = 0;
  mockCloudControlSend.mockImplementation((command: { constructor: { name: string }; input: Record<string, unknown> }) => {
    const kind = command.constructor.name;
    if (kind === 'CreateResourceCommand') {
      return Promise.resolve({ ProgressEvent: { RequestToken: 'create-token', OperationStatus: 'IN_PROGRESS' } });
    }
    if (kind === 'DeleteResourceCommand') {
      deleteCount++;
      return Promise.resolve({ ProgressEvent: { RequestToken: `delete-${deleteCount}`, OperationStatus: 'IN_PROGRESS' } });
    }
    if (kind === 'GetResourceRequestStatusCommand') {
      const token = String(command.input['RequestToken']);
      if (token === 'create-token') {
        return Promise.resolve({
          ProgressEvent: {
            Operation: 'CREATE',
            OperationStatus: 'FAILED',
            Identifier: REMNANT,
            ErrorCode: 'InvalidRequest',
            StatusMessage: CREATE_FAILURE,
          },
        });
      }
      const n = Number(token.replace('delete-', ''));
      const verdict = deletes[Math.min(n, deletes.length) - 1]!;
      return Promise.resolve({
        ProgressEvent:
          verdict.status === 'SUCCESS'
            ? { Operation: 'DELETE', OperationStatus: 'SUCCESS', Identifier: REMNANT }
            : {
                Operation: 'DELETE',
                OperationStatus: 'FAILED',
                Identifier: REMNANT,
                ErrorCode: verdict.code,
                StatusMessage: verdict.message,
              },
      });
    }
    if (kind === 'GetResourceCommand') {
      return Promise.reject(Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' }));
    }
    return Promise.resolve({});
  });
  return { deleteCalls: () => deleteCount };
}

const refused = (message = STILL_CREATING, code = 'InvalidRequest'): Verdict => ({
  status: 'FAILED',
  code,
  message,
});

async function failedCreate(provider: CloudControlProvider, locked = false): Promise<Error> {
  const error = await provider
    .create('LatticeTargetGroup', locked ? 'AWS::CloudTrail::EventDataStore' : TYPE,
      locked ? { TerminationProtectionEnabled: true } : { Type: 'IP', Config: { Port: 80 } })
    .then(
      () => undefined,
      (e: unknown) => e
    );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

const warnings = (): string[] => mockLoggerWarn.mock.calls.map((c) => String(c[0]));
const retryLines = (): number =>
  mockLoggerInfo.mock.calls.filter((c) => String(c[0]).includes('refused its delete')).length;

describe("a failed CREATE's remnant delete past --resource-timeout (#8837)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetUnsettledDeleteBudgetsForTests();
    disarmInterruptWatchForTests();
    resetInterruptWatchLatch();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps re-sending the refused remnant delete until it succeeds after the deadline fired', async () => {
    const cc = scriptCloudControl([refused(), refused(), { status: 'SUCCESS' }]);
    const provider = new CloudControlProvider();
    let inner!: Promise<Error>;
    const outer = withResourceDeadline(
      () => {
        inner = failedCreate(provider);
        return inner;
      },
      { warnAfterMs: 100, timeoutMs: 1_000, onTimeout: () => new Error('deadline fired') }
    );
    const settled = Promise.allSettled([outer, inner]);
    await vi.advanceTimersByTimeAsync(3_600_000);
    await settled;
    await expect(outer).rejects.toThrow('deadline fired');
    const error = await inner;
    expect(error.message).toContain('same client token');
    expect(cc.deleteCalls()).toBe(3);
    expect(warnings().filter((w) => w.includes('remnant'))).toEqual([]);
  });
});
