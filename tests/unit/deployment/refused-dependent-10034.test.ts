// go-to-k/cdkd#10034: under --no-wait a call AWS refuses because what it depends on is not ready
// waits for that resource and is sent once more. The matrix drives the real `withRetry`, readiness
// run and scope, so no type or wording has to be listed for a new dependent to be covered.
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({ provisionResource: vi.fn() }));
vi.mock('../../../src/deployment/deploy-engine/provision.js', () => ({
  provisionResource: (...args: unknown[]) => mocks.provisionResource(...args),
}));
vi.mock('../../../src/deployment/deploy-engine/signal-receiver-run.js', () => ({
  awaitCreationSignals: async () => undefined,
  refuseUnservedSignalWait: () => undefined,
}));

import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { provisionCreateUpdateNode } from '../../../src/deployment/deploy-engine/execute/provision-node.js';
import type { DeployRun } from '../../../src/deployment/deploy-engine/execute/run.js';
import { DeferredReadinessRun } from '../../../src/deployment/deferred-readiness-run.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { withRetry } from '../../../src/deployment/retry.js';
import {
  markAuxiliaryFailure,
  markCreatedBeforeFailure,
} from '../../../src/provisioning/auxiliary-failure.js';
import {
  CloudControlOperationFailedError,
  CloudControlWaitAbandonedError,
  noteNamedEarlier,
} from '../../../src/provisioning/cloud-control/shared.js';
import {
  awaitDeferredResource,
  unreadyUpstreamOf,
  withDeferredReadinessScope,
  type DeferredReadinessEntry,
} from '../../../src/provisioning/deferred-readiness.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const DEPENDENT = 'Dependent';

function sdk(name: string, message: string, status = 400): Error {
  return Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } });
}
function wrapped(cause: Error): Error {
  return new ProvisioningError(`Failed to create ${DEPENDENT}`, 'T', DEPENDENT, undefined, cause);
}
function cc(message: string, code: string, physicalId?: string): CloudControlOperationFailedError {
  return new CloudControlOperationFailedError(
    `CREATE failed for ${DEPENDENT}: ${message}`,
    'T',
    DEPENDENT,
    physicalId,
    code,
    'CREATE'
  );
}

/** Measured refusals, then wordings nobody has measured. */
const WAITS: Record<string, () => Error> = {
  'RDS secret attachment': () =>
    cc(
      "Can't find the endpoint address for target with identifier up-id and status creating.",
      'GeneralServiceException'
    ),
  'endpoint service': () => cc(
      'arn must be in the active state (Service: Ec2, Status Code: 400, Request ID: r) (SDK Attempt Count: 1)',
      'InvalidRequest'
    ),
  route: () => wrapped(sdk('IncorrectInstanceState', 'The instance is not running')),
  'target group, its half-made copy deleted': () =>
    markAuxiliaryFailure(wrapped(sdk('InvalidTargetException', 'not in running state')), DEPENDENT),
  // The provider has removed what such a create named before it throws.
  'a failed create whose remnant was removed': () => cc('not ready', 'InvalidRequest', 'made-id'),
  'a refused Cloud Control update': () =>
    new CloudControlOperationFailedError(
      'UPDATE failed: busy',
      'T',
      DEPENDENT,
      'id',
      'ResourceConflict',
      'UPDATE'
    ),
  'a refusal the handler relays under its general code': () =>
    cc('not ready (Service: Ec2, Status Code: 400)', 'GeneralServiceException'),
  'an unmeasured refusal': () => wrapped(sdk('SomethingNewException', 'come back later', 409)),
};
const NEVER_WAITS: Record<string, () => Error> = {
  'a permission': () => wrapped(sdk('AccessDenied', 'You are not authorized to do this', 403)),
  'a malformed request': () =>
    wrapped(
      sdk(
        'ValidationException',
        "1 validation error detected: Value 'x' at 'y' failed to satisfy constraint: Member must have length less than 3"
      )
    ),
  'a 403 without permission wording': () => wrapped(sdk('AccessDeniedException', 'Forbidden', 403)),
  'a handler without access': () => cc('Forbidden', 'AccessDenied'),
  'a quota': () => cc('The limit is 5', 'ServiceLimitExceeded'),
  'a create that made something and met a conflict': () =>
    cc('another operation runs', 'ResourceConflict', 'made-id'),
  'a create that named something in an earlier event only': () =>
    noteNamedEarlier(cc('not ready (Service: Ec2, Status Code: 400)', 'GeneralServiceException')),
  'an unnamed create that failed for its own reason': () =>
    cc('up-id broke (Service: Ec2, Status Code: 500)', 'GeneralServiceException'),
  'an unnamed create that names a longer id': () => cc('up-id-2 broke', 'GeneralServiceException'),
  'an unnamed create that names another id ending alike': () =>
    cc('group-id, startup-id broke', 'GeneralServiceException'),
  'an unnamed create that names a resource only': () =>
    cc('db-1 broke', 'GeneralServiceException'),
  'an SDK quota': () => wrapped(sdk('VpcLimitExceeded', 'The maximum number of VPCs')),
  'a target group quota': () => wrapped(sdk('TooManyTargetGroups', 'Too many')),
  'a service quota': () => wrapped(sdk('ServiceQuotaExceededException', 'Quota')),
  'an unnamed create that did not stabilize': () => cc('not stable', 'NotStabilized'),
  'an unnamed create whose handler broke': () => cc('broke', 'InternalFailure'),
  'a property the handler cannot update': () => cc('no update', 'NotUpdatable'),
  'handler credentials': () => cc('Forbidden', 'InvalidCredentials'),
  'an answer that is no refusal': () => wrapped(sdk('ServiceUnavailable', 'broke', 501)),
  'an update AWS may still be applying': () =>
    new CloudControlWaitAbandonedError('lost the poll', 'T', DEPENDENT, 'token', 'UPDATE', 'id'),
  'an update whose status poll was refused': () =>
    new CloudControlWaitAbandonedError(
      'lost the poll',
      'T',
      DEPENDENT,
      'token',
      'UPDATE',
      'id',
      sdk('ValidationException', 'no such request')
    ),
  'a taken name from an SDK call': () =>
    wrapped(sdk('ResourceConflictException', 'The name already exists', 409)),
  'a name cdkd knows only by the error class': () =>
    wrapped(sdk('DuplicateTargetGroupNameException', 'Choose another one')),
  'a role the service cannot assume': () =>
    wrapped(sdk('InvalidParameterException', 'The role is not authorized to do this')),
  'a taken name': () => cc('already exists', 'AlreadyExists'),
  'a refusal cdkd makes itself': () => new Error('cdkd does not support this'),
  'a non-retryable mark': () => markNonRetryable(sdk('Whatever', 'no')),
  'a resource left behind': () => {
    const error = wrapped(sdk('Whatever', 'no'));
    markCreatedBeforeFailure(error, DEPENDENT, 'T', 'made-id');
    return error;
  },
};

type Upstream = 'none' | 'pending' | 'ready' | 'failed' | 'notAfterRefusal' | 'iam-propagation';

async function deploy(upstream: Upstream, error: () => Error, failures = 1, indirect = false) {
  const readiness = new DeferredReadinessRun({
    logger: { info: () => undefined, debug: () => undefined },
    region: 'us-east-1',
    budget: () => ({ warnAfterMs: 30_000, timeoutMs: 60_000 }),
    interrupted: () => false,
  });
  const wait = vi.fn(async () => {
    if (upstream === 'failed') throw new Error('the upstream failed');
  });
  if (upstream !== 'none') {
    const entry: DeferredReadinessEntry = {
      wait,
      inContext: (fn) => fn(),
      kind: upstream === 'iam-propagation' ? 'iam-propagation' : 'skipped-wait',
      ...(upstream === 'notAfterRefusal' && { notAfterRefusal: true }),
    };
    readiness.record('Up', 'AWS::EC2::Instance', 'CREATE', new Map([['up-id', entry]]));
    if (upstream === 'ready') {
      await readiness.awaitReady('Up', 'somebody else');
      wait.mockClear();
    }
  }
  const template = {
    Resources: {
      Up: { Type: 'AWS::EC2::Instance', Properties: {} },
      Mid: { Type: 'AWS::SNS::Topic', Properties: { X: { Ref: 'Up' } } },
      [DEPENDENT]: { Type: 'T', Properties: { Target: { Ref: indirect ? 'Mid' : 'Up' } } },
    },
  };
  const dagBuilder = new DagBuilder();
  const engine = {
    deferredReadiness: readiness,
    dagBuilder,
    secretsRun: {
      perResourceSecrets: new Map(),
      secretNameNeedles: new Map(),
      previousGenerationIds: new Set(),
    },
    logger: { info: () => undefined, debug: () => undefined, warn: () => undefined },
    replacementRun: new Proxy({}, { get: () => new Map() }),
    attemptedResolvedProps: new Map(),
    resolvedUpdatePolicies: new Map(),
    options: {},
    interrupted: false,
  };
  let sent = 0;
  let failure: Error | undefined;
  mocks.provisionResource.mockImplementation(() =>
    withRetry(
      async () => {
        sent++;
        if (sent <= failures) throw error();
      },
      DEPENDENT,
      { sleep: async () => undefined, unreadyUpstream: () => unreadyUpstreamOf(DEPENDENT) }
    ).catch((e: Error) => {
      failure = e;
    })
  );
  const run = {
    engine,
    template,
    dag: dagBuilder.buildGraph(template as never),
    currentState: { resources: {} },
    stackName: 'App',
    newResources: {},
    actualCounts: {},
    completedOperations: [],
    failedOperations: [],
    reportedCreatesToSettle: [],
    startedUpdates: new Set(),
    settledUpdates: new Set(),
    inFlightWrites: new Map(),
    inFlightCreatedSinks: new Map(),
    saveStateAfterResource: async () => undefined,
  } as unknown as DeployRun;
  // Only the call is under test: what the node records after it needs a whole deploy.
  await provisionCreateUpdateNode(run, {} as never, () => undefined, {
    id: DEPENDENT,
    data: { logicalId: DEPENDENT, changeType: 'CREATE', resourceType: 'T' },
  } as never).catch(() => undefined);
  return { sent, waited: wait.mock.calls.length, failure };
}

beforeEach(() => mocks.provisionResource.mockReset());

describe('a refused dependent of a resource whose wait --no-wait skipped (#10034)', () => {
  for (const [name, error] of Object.entries(WAITS)) {
    it(`${name}: waits for the upstream and is sent again`, async () => {
      expect(await deploy('pending', error)).toEqual({ sent: 2, waited: 1, failure: undefined });
    });

    it(`${name}: a second refusal is final`, async () => {
      const result = await deploy('pending', error, Infinity);
      expect(result).toMatchObject({ sent: 2, waited: 1 });
      expect(result.failure).toBeInstanceOf(Error);
    });

    for (const upstream of ['none', 'ready', 'notAfterRefusal', 'iam-propagation'] as const) {
      it(`${name}: upstream ${upstream}, so the refusal stands`, async () => {
        const result = await deploy(upstream, error, Infinity);
        expect(result).toMatchObject({ sent: 1, waited: 0 });
        expect(result.failure).toBeInstanceOf(Error);
      });
    }

    it(`${name}: a failed upstream is named, and nothing is sent again`, async () => {
      const result = await deploy('failed', error, Infinity);
      expect(result).toMatchObject({ sent: 1, waited: 1 });
      expect(result.failure?.message).toContain('Up (AWS::EC2::Instance) did not become ready');
    });
  }

  for (const [name, error] of Object.entries(NEVER_WAITS)) {
    it(`${name} is not waited for`, async () => {
      expect(await deploy('pending', error, Infinity)).toMatchObject({ sent: 1, waited: 0 });
    });
  }

  for (const upstream of ['none', 'pending'] as const) {
    it(`a nested stack also waits for what its stack depends on (own upstream: ${upstream})`, async () => {
      const parent = vi.fn(async () => undefined);
      const result = await withDeferredReadinessScope(
        { logicalId: 'Nested', unreadyUpstream: () => parent } as never,
        () => deploy(upstream, WAITS['route']!)
      );
      expect(result).toEqual({ sent: 2, waited: upstream === 'pending' ? 1 : 0, failure: undefined });
      expect(parent).toHaveBeenCalledTimes(1);
    });
  }

  it('looks for a resource it is given by id in the stack around it too', async () => {
    const inParent = vi.fn(async () => undefined);
    let found: Promise<void> | undefined;
    await withDeferredReadinessScope(
      { logicalId: 'Nested', awaitDeferredResource: () => inParent() } as never,
      () =>
        deploy('pending', () => {
          found = awaitDeferredResource(DEPENDENT, 'T', 'id-of-the-parent', 'a reason');
          return WAITS['route']!();
        })
    );
    expect(found).toBeInstanceOf(Promise);
    expect(inParent).toHaveBeenCalledTimes(1);
  });

  it('waits only for what it depends on directly', async () => {
    expect(await deploy('pending', WAITS['route']!, Infinity, true)).toMatchObject({
      sent: 1,
      waited: 0,
    });
  });
});

describe('the upstream is read before the call, not after its refusal', () => {
  it('sends again when the upstream became ready while the call was refused', async () => {
    let open = true;
    const awaited = vi.fn(async () => undefined);
    let sent = 0;
    await withRetry(
      async () => {
        sent++;
        open = false;
        if (sent === 1) throw WAITS['route']!();
      },
      DEPENDENT,
      { sleep: async () => undefined, unreadyUpstream: () => (open ? awaited : undefined) }
    );
    expect([sent, awaited.mock.calls.length]).toEqual([2, 1]);
  });

  it("takes the name of a resource in the stack around a nested one for the upstream's", async () => {
    const error = (): Error => cc('parent-id is creating', 'GeneralServiceException');
    for (const upstream of ['none', 'pending'] as const) {
      const parent = Object.assign(vi.fn(async () => undefined), {
        names: (text: string) => text.includes('parent-id'),
      });
      const result = await withDeferredReadinessScope(
        { logicalId: 'Nested', unreadyUpstream: () => parent } as never,
        () => deploy(upstream, error)
      );
      expect([result.sent, parent.mock.calls.length], upstream).toEqual([2, 1]);
    }
  });

  it('waits once, even while the upstream still reads as not ready', async () => {
    const awaited = vi.fn(async () => undefined);
    const operation = vi.fn(async () => {
      throw WAITS['route']!();
    });
    await expect(
      withRetry(operation, DEPENDENT, { unreadyUpstream: () => awaited })
    ).rejects.toThrow();
    expect([operation.mock.calls.length, awaited.mock.calls.length]).toEqual([2, 1]);
  });

  it.each([
    ['a throttle', () => sdk('ThrottlingException', 'Rate exceeded'), 0, 0],
    ['a transient refusal', () => sdk('X', 'DependencyViolation: not yet'), 1, 1],
  ])('%s that uses up its schedule adds %i send(s)', async (_name, error, added, waits) => {
    const count = async (upstream: (() => Promise<void>) | undefined): Promise<number> => {
      const operation = vi.fn(async () => {
        throw error();
      });
      await expect(
        withRetry(operation, DEPENDENT, {
          sleep: async () => undefined,
          isRetryable: () => true,
          unreadyUpstream: () => upstream,
        })
      ).rejects.toThrow();
      return operation.mock.calls.length;
    };
    const awaited = vi.fn(async () => undefined);
    expect((await count(awaited)) - (await count(undefined))).toBe(added);
    expect(awaited).toHaveBeenCalledTimes(waits);
  });

  it('does not send again over a resource left behind, whatever the provider replays', async () => {
    const awaited = vi.fn(async () => undefined);
    await expect(
      withRetry(
        async () => {
          throw NEVER_WAITS['a resource left behind']!();
        },
        DEPENDENT,
        { unreadyUpstream: () => awaited, replayCreatedResource: true }
      )
    ).rejects.toThrow();
    expect(awaited).not.toHaveBeenCalled();
  });

  it('does not start the wait past the resource deadline, or after an interrupt', async () => {
    const awaited = vi.fn(async () => undefined);
    const refuse = async (): Promise<never> => {
      throw WAITS['route']!();
    };
    await expect(
      withResourceDeadline(
        () =>
          withRetry(
            async () => {
              await new Promise((resolve) => setTimeout(resolve, 30));
              return refuse();
            },
            DEPENDENT,
            { unreadyUpstream: () => awaited, stopAtResourceDeadline: true }
          ),
        {
          warnAfterMs: 5,
          timeoutMs: 10,
          onWarn: () => undefined,
          onTimeout: () => new Error('timed out'),
        }
      )
    ).rejects.toThrow('timed out');
    await new Promise((resolve) => setTimeout(resolve, 60));
    await expect(
      withRetry(refuse, DEPENDENT, { unreadyUpstream: () => awaited, isInterrupted: () => true })
    ).rejects.toThrow();
    expect(awaited).not.toHaveBeenCalled();
  });

  it("pauses the refused resource's own deadline while it waits", async () => {
    let sent = 0;
    await withResourceDeadline(
      () =>
        withRetry(
          async () => {
            if (++sent === 1) throw WAITS['route']!();
          },
          DEPENDENT,
          {
            unreadyUpstream: () => () => new Promise((resolve) => setTimeout(resolve, 120)),
            stopAtResourceDeadline: true,
          }
        ),
      {
        warnAfterMs: 30,
        timeoutMs: 60,
        onWarn: () => undefined,
        onTimeout: () => new Error('timed out'),
      }
    );
    expect(sent).toBe(2);
  });

  it('ends the wait when this stack stops, though the upstream never hears of it', async () => {
    let stopped = false;
    setTimeout(() => {
      stopped = true;
    }, 20);
    await expect(
      withRetry(
        async () => {
          throw WAITS['route']!();
        },
        DEPENDENT,
        {
          unreadyUpstream: () => () => new Promise(() => undefined),
          isInterrupted: () => stopped,
          onInterrupted: () => new Error('stopped'),
        }
      )
    ).rejects.toThrow('stopped');
  });

  it('says what AWS refused when the wait itself fails', async () => {
    const warn = vi.fn();
    await expect(
      withRetry(
        async () => {
          throw sdk('SomethingNew', 'the instance is not running');
        },
        DEPENDENT,
        {
          logger: { debug: () => undefined, warn },
          unreadyUpstream: () => async () => {
            throw new Error('the upstream failed');
          },
        }
      )
    ).rejects.toThrow('the upstream failed');
    expect(warn.mock.calls.flat().join()).toContain('the instance is not running');
  });

  it('stops instead of sending again when the deploy was interrupted during the wait', async () => {
    let interrupted = false;
    const operation = vi.fn(async () => {
      throw WAITS['route']!();
    });
    await expect(
      withRetry(operation, DEPENDENT, {
        unreadyUpstream: () => async () => {
          interrupted = true;
        },
        isInterrupted: () => interrupted,
        onInterrupted: () => new Error('stopped'),
      })
    ).rejects.toThrow('stopped');
    expect(operation).toHaveBeenCalledTimes(1);
  });
});
