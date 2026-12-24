/**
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
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import fc from 'fast-check';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors/marks.js';
import { deployStackRecordsView, withStackRecords } from '../../../src/deployment/stack-records-scope.js';

const mockCloudControlSend = vi.fn();
const mockLoggerWarn = vi.fn();
const mockLoggerInfo = vi.fn();

vi.mock('@aws-sdk/client-vpc-lattice', () => ({
  VPCLatticeClient: class {
    send = async () => ({ items: [] });
    destroy(): void {}
  },
  ListTargetsCommand: class {},
}));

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

describe('a failed CREATE whose remnant is still being created (#8063)', () => {
  let provider: CloudControlProvider;
  let sleeps: number[];

  const sleptMs = (): number => sleeps.reduce((a, b) => a + b, 0);

  beforeEach(() => {
    vi.clearAllMocks();
    resetUnsettledDeleteBudgetsForTests();
    disarmInterruptWatchForTests();
    resetInterruptWatchLatch();
    provider = new CloudControlProvider();
    sleeps = [];
    vi.spyOn(provider, 'sleep').mockImplementation((ms: number) => {
      sleeps.push(ms);
      return Promise.resolve();
    });
  });

  it.each([1, 2, REMNANT_DELETE_RETRY_DELAYS_MS.length])(
    'deletes the remnant once it settles, after %i refusal(s), and surfaces the CREATE failure',
    async (refusals) => {
      const cc = scriptCloudControl([...Array.from({ length: refusals }, () => refused()), { status: 'SUCCESS' }]);
      const error = await failedCreate(provider);
      expect(error.message).toContain('same client token');
      expect(cc.deleteCalls()).toBe(refusals + 1);
      expect(retryLines()).toBe(refusals);
      expect(sleptMs()).toBeGreaterThanOrEqual(
        REMNANT_DELETE_RETRY_DELAYS_MS.slice(0, refusals).reduce((a, b) => a + b, 0)
      );
      expect(warnings().filter((w) => w.includes('remnant'))).toEqual([]);
    }
  );

  it('keyed on the handler refusing, not on its wording: any service spelling is re-sent', async () => {
    const cc = scriptCloudControl([
      refused('Resource is in a transitional state and cannot be deleted', 'ResourceConflict'),
      refused('Cannot delete while status is PENDING', 'GeneralServiceException'),
      { status: 'SUCCESS' },
    ]);
    await failedCreate(provider);
    expect(cc.deleteCalls()).toBe(3);
    expect(warnings().filter((w) => w.includes('remnant'))).toEqual([]);
  });

  it('a refusal that never clears is re-sent on the bounded schedule, then warned as before', async () => {
    const cc = scriptCloudControl([refused()]);
    const error = await failedCreate(provider);
    expect(error.message).toContain('same client token');
    expect(cc.deleteCalls()).toBe(REMNANT_DELETE_RETRY_DELAYS_MS.length + 1);
    const remnantWarnings = warnings().filter((w) => w.includes('remnant'));
    expect(remnantWarnings).toHaveLength(1);
    expect(remnantWarnings[0]).toContain('Failed to delete the remnant');
    expect(remnantWarnings[0]).toContain('CREATE_IN_PROGRESS');
  });

  // Only the handler's verdict on the delete is re-sent: a DeleteResource call
  // that throws (AWS refused the REQUEST, not the handler the resource) is not.
  it.each([
    ['a refused DeleteResource request', Object.assign(new Error('1 validation error detected'), { name: 'ValidationException' })],
    ['a transport failure', Object.assign(new Error('socket hang up'), { name: 'TimeoutError' })],
  ])('%s is not re-sent', async (_label, thrown) => {
    let sends = 0;
    scriptCloudControl([refused()]);
    const scripted = mockCloudControlSend.getMockImplementation()!;
    mockCloudControlSend.mockImplementation((command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'DeleteResourceCommand') {
        sends++;
        return Promise.reject(thrown);
      }
      return scripted(command);
    });
    await failedCreate(provider);
    expect(sends).toBe(1);
    expect(retryLines()).toBe(0);
  });

  it.each([...FINAL_HANDLER_ERROR_CODES].filter((c) => c !== 'NotFound'))(
    'a final handler code (%s) is not re-sent',
    async (code) => {
      const cc = scriptCloudControl([refused('refused for good', code)]);
      await failedCreate(provider);
      expect(cc.deleteCalls()).toBe(1);
      expect(retryLines()).toBe(0);
    }
  );

  it('a Ctrl-C during a wait stops the re-sends and warns as before', async () => {
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    try {
      const cc = scriptCloudControl([refused()]);
      let interrupted = false;
      vi.spyOn(provider, 'sleep').mockImplementation((ms: number) => {
        sleeps.push(ms);
        // The first re-send wait: the user presses Ctrl-C.
        if (!interrupted && retryLines() === 1) {
          interrupted = true;
          process.emit('SIGINT');
        }
        return Promise.resolve();
      });
      const error = await failedCreate(provider);
      expect(error.message).toContain('same client token');
      expect(cc.deleteCalls()).toBe(1);
      expect(warnings().filter((w) => w.includes('Failed to delete the remnant'))).toHaveLength(1);
    } finally {
      delete interruptWatchTestSeam.commandOwnsInterrupts;
      disarmInterruptWatchForTests();
      resetInterruptWatchLatch();
    }
  });

  it('an access denial is not re-sent: no wait clears it', async () => {
    const cc = scriptCloudControl([refused('User is not authorized to perform vpc-lattice:DeleteTargetGroup', 'AccessDenied')]);
    await failedCreate(provider);
    expect(cc.deleteCalls()).toBe(1);
    expect(warnings().filter((w) => w.includes('Failed to delete the remnant'))).toHaveLength(1);
  });

  it('a message-only not-found stops re-sends without claiming the remnant is gone', async () => {
    const cc = scriptCloudControl([refused('Target group tg-0a3eac54f25124307 not found', 'InvalidRequest')]);
    await failedCreate(provider);
    expect(cc.deleteCalls()).toBe(1);
    expect(warnings().filter((w) => w.includes('remnant'))).toEqual([]);
  });

  // The worst case is pinned: delete() re-sends a NotStabilized delete for its
  // own window, so this loop never re-sends one (no nested window).
  it('a NotStabilized remnant delete is not re-sent around delete()\'s own re-sends', async () => {
    const cc = scriptCloudControl([refused('Exceeded attempts to wait', 'NotStabilized')]);
    await failedCreate(provider);
    expect(cc.deleteCalls()).toBe(UNSETTLED_DELETE_RESENDS + 1);
    expect(retryLines()).toBe(0);
  });

  it('property: at most the schedule plus one delete()\'s re-sends, whatever the verdicts', async () => {
    const verdict = fc.constantFrom<Verdict>(
      refused(),
      refused('Exceeded attempts to wait', 'NotStabilized'),
      refused('busy', 'ResourceConflict')
    );
    await fc.assert(
      fc.asyncProperty(fc.array(verdict, { minLength: 1, maxLength: 12 }), async (verdicts) => {
        vi.clearAllMocks();
        resetUnsettledDeleteBudgetsForTests();
        const cc = scriptCloudControl(verdicts);
        await failedCreate(provider);
        expect(cc.deleteCalls()).toBeLessThanOrEqual(
          REMNANT_DELETE_RETRY_DELAYS_MS.length + UNSETTLED_DELETE_RESENDS + 1
        );
      }),
      { numRuns: 80 }
    );
  });

  it('the worst case is reached: every outer re-send, then delete()\'s own', async () => {
    const cc = scriptCloudControl([
      ...REMNANT_DELETE_RETRY_DELAYS_MS.map(() => refused()),
      refused('Exceeded attempts to wait', 'NotStabilized'),
    ]);
    await failedCreate(provider);
    expect(cc.deleteCalls()).toBe(REMNANT_DELETE_RETRY_DELAYS_MS.length + UNSETTLED_DELETE_RESENDS + 1);
  });

  it('the schedule is bounded (at most two minutes)', () => {
    const total = REMNANT_DELETE_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(30_000);
    expect(total).toBeLessThanOrEqual(120_000);
  });

  // Twins of SafeCleanup and NoSettlingRemnantLeft in CdkdRemnantSettle.tla.
  it('property: only admitted remnants use the settling schedule', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: REMNANT_DELETE_RETRY_DELAYS_MS.length + 2 }),
        fc.boolean(),
        fc.constantFrom('free', 'self', 'recorded', 'sibling', 'protected'),
        async (settlingRefusals, genuine, owner) => {
          vi.clearAllMocks();
          resetUnsettledDeleteBudgetsForTests();
          const cc = scriptCloudControl(
            genuine
              ? [refused('The target group is in use', 'ResourceConflict')]
              : [...Array.from({ length: settlingRefusals }, () => refused()), { status: 'SUCCESS' }]
          );
          const held = { Other: { resourceType: TYPE, physicalId: REMNANT, properties: {} } };
          const records = owner === 'recorded' ? held : {};
          const view = deployStackRecordsView(records, records, new Set(Object.keys(records)));
          if (owner === 'sibling' || owner === 'self') {
            view.ccCreateKeys?.holder(TYPE, REMNANT, owner === 'self' ? 'LatticeTargetGroup' : 'Other');
          }
          const error = await withStackRecords(view, () => failedCreate(provider, owner === 'protected'));
          if (owner !== 'free' && owner !== 'self') {
            expect(cc.deleteCalls()).toBe(0);
            return;
          }
          const left = warnings().some((w) => w.includes('Failed to delete the remnant'));
          const sends = REMNANT_DELETE_RETRY_DELAYS_MS.length + 1;
          expect(left).toBe(genuine || settlingRefusals >= sends);
          expect(isMarkedNonRetryable(error)).toBe(genuine || settlingRefusals >= sends);
          expect(cc.deleteCalls()).toBe(genuine ? sends : Math.min(settlingRefusals + 1, sends));
        }
      ),
      { numRuns: 60 }
    );
  });
});
