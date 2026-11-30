/**
 * go-to-k/cdkd#7357: `cdkd drift --revert` of a Cloud Control type that ships
 * no UPDATE handler (every property create-only, e.g.
 * `AWS::Lambda::LayerVersionPermission`). The revert cannot succeed in place
 * and would need a replacement, which a drift revert never runs, so it is
 * counted update-not-supported (a `⊘` line naming a stack destroy + redeploy,
 * the re-create that works for a resource already on Cloud Control),
 * not an AWS update failure telling the user the type is unsupported and to
 * file an issue.
 *
 * The rejection is built by the real `handleError` over the real AWS shape
 * (`name: UnsupportedActionException`, message `Resource type <T> does not
 * support UPDATE action`), so the test reads what production throws.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { applyRevertUpdate } from '../../../src/cli/commands/drift/revert-apply.js';
import type { ApplyRevertUpdateArgs } from '../../../src/cli/commands/drift/revert-outcome.js';
import { handleError } from '../../../src/provisioning/cloud-control/read.js';
import type { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { isUpdateUnsupportedError } from '../../../src/deployment/retryable-errors.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::Lambda::LayerVersionPermission';
const LOGICAL_ID = 'LayerAcct5F41C7BD';
const PHYSICAL_ID = 'arn:aws:lambda:us-east-1:123456789012:layer:my-layer:1#acct';

function awsError(name: string, message: string): Error {
  const raw = new Error(message);
  raw.name = name;
  return raw;
}

/** What `CloudControlProvider.handleError` throws for `raw` on `operation`. */
function wrapped(raw: Error, operation: string, logicalId = LOGICAL_ID): ProvisioningError {
  const self = { logger: { debug: vi.fn() } } as unknown as CloudControlProvider;
  try {
    handleError.call(self, raw, operation, TYPE, logicalId, PHYSICAL_ID);
  } catch (e) {
    return e as ProvisioningError;
  }
  throw new Error('handleError did not throw');
}

const noUpdateHandler = (): Error =>
  awsError('UnsupportedActionException', `Resource type ${TYPE} does not support UPDATE action`);

function harness(update: ResourceProvider["update"]) {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const tally = {
    totalFailed: 0,
    totalUnsupported: 0,
    totalSucceeded: 0,
    totalUnresolvable: 0,
    reverted: [],
  };
  const stateResource = {
    physicalId: PHYSICAL_ID,
    resourceType: TYPE,
    provisionedBy: 'cc-api',
    properties: { Action: 'lambda:GetLayerVersion', Principal: '123456789012' },
    attributes: {},
    dependencies: [],
  } as unknown as ResourceState;
  const provider = { create: vi.fn(), update: vi.fn(update), delete: vi.fn() };
  const args = {
    logger,
    tally,
    report: { stackName: 'MyStack', region: 'us-east-1', state: { resources: {} } },
    narrowedByLogicalId: new Map(),
    reRecordedByLogicalId: new Map(),
    settledByRevert: new Map(),
    outcome: {
      kind: 'drifted',
      logicalId: LOGICAL_ID,
      resourceType: TYPE,
      changes: [],
      awsProperties: { Action: 'lambda:GetLayerVersion', Principal: '*' },
      uncertifiedPaths: [],
    },
    stateResource,
    provider,
    secrets: new Map<string, string>(),
    revertBaseline: { Action: 'lambda:GetLayerVersion', Principal: '123456789012' },
    newProperties: { Action: 'lambda:GetLayerVersion', Principal: '123456789012' },
  } as unknown as ApplyRevertUpdateArgs;
  return { args, logger, tally, provider };
}

const lines = (fn: ReturnType<typeof vi.fn>): string[] => fn.mock.calls.map((c) => String(c[0]));

describe('applyRevertUpdate: a Cloud Control type with no UPDATE handler (#7357)', () => {
  it('is counted update-not-supported with a ⊘ line naming a re-create that works', async () => {
    const h = harness(() => Promise.reject(wrapped(noUpdateHandler(), 'UPDATE')));
    await applyRevertUpdate(h.args);

    expect(h.tally).toMatchObject({ totalUnsupported: 1, totalFailed: 0, totalSucceeded: 0 });
    expect(h.logger.error).not.toHaveBeenCalled();
    const warns = lines(h.logger.warn);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain(`⊘ MyStack/${LOGICAL_ID} (${TYPE}): could not revert — `);
    expect(warns[0]).toContain('has no in-place update in Cloud Control');
    expect(warns[0]).toContain('which a drift revert never does');
    expect(warns[0]).toContain('re-create it by destroying and re-deploying the stack');
    // Neither flag re-creates it: a no-diff deploy ignores --replace, and
    // --recreate-via-cc-api refuses a target already on Cloud Control.
    expect(warns[0]).not.toContain('--replace');
    expect(warns[0]).not.toContain('--recreate-via');
    expect(warns[0]).not.toContain('Please report this issue');
    expect(warns[0]).not.toContain('not supported by Cloud Control API');
    // No retry: the provider was asked once.
    expect(h.provider.update).toHaveBeenCalledTimes(1);
  });

  it('another resource\'s rejection down the chain is still an AWS update failure', async () => {
    // The classifier's logical-id anchor: a nested child's Cloud Control
    // rejection is not this resource's missing update handler.
    const child = wrapped(noUpdateHandler(), 'UPDATE', 'SomeChildResource');
    const parent = new ProvisioningError(
      `Failed to update resource ${LOGICAL_ID}`,
      TYPE,
      LOGICAL_ID,
      PHYSICAL_ID,
      child
    );
    expect(isUpdateUnsupportedError(parent, LOGICAL_ID)).toBe(false);
    const h = harness(() => Promise.reject(parent));
    await applyRevertUpdate(h.args);
    expect(h.tally).toMatchObject({ totalUnsupported: 0, totalFailed: 1 });
    expect(lines(h.logger.error)[0]).toContain('AWS update failed');
  });

  it('a TypeNotFoundException on UPDATE stays an AWS update failure', async () => {
    const h = harness(() =>
      Promise.reject(wrapped(awsError('TypeNotFoundException', `The type ${TYPE} is not found`), 'UPDATE'))
    );
    await applyRevertUpdate(h.args);
    expect(h.tally).toMatchObject({ totalUnsupported: 0, totalFailed: 1 });
    expect(lines(h.logger.error)[0]).toContain('AWS update failed');
  });
});

describe('handleError: UnsupportedActionException wording by operation (#7357)', () => {
  it('on UPDATE names the missing update handler, not an unsupported type', () => {
    const raw = noUpdateHandler();
    const error = wrapped(raw, 'UPDATE');
    expect(error).toBeInstanceOf(ProvisioningError);
    expect(error.message).toContain(`Resource type ${TYPE} has no update handler in Cloud Control API`);
    expect(error.message).toContain(`${LOGICAL_ID} cannot be updated in place`);
    expect(error.message).toContain(`Error: Resource type ${TYPE} does not support UPDATE action`);
    expect(error.message).not.toContain('not supported by Cloud Control API');
    expect(error.message).not.toContain('Please report this issue');
    // The structured signal the deploy engine's replacement fallback reads.
    expect(error.cause).toBe(raw);
    expect(error.logicalId).toBe(LOGICAL_ID);
    expect(isUpdateUnsupportedError(error, LOGICAL_ID)).toBe(true);
  });

  it.each(['CREATE', 'DELETE', 'READ'])(
    'on %s keeps the unsupported-type wording',
    (operation) => {
      const error = wrapped(
        awsError('UnsupportedActionException', `Resource type ${TYPE} does not support ${operation} action`),
        operation
      );
      expect(error.message).toContain(
        `Resource type ${TYPE} is not supported by Cloud Control API and no SDK provider is registered.`
      );
      expect(error.message).not.toContain('has no update handler');
    }
  );

  it('a TypeNotFoundException on UPDATE keeps the unsupported-type wording', () => {
    const error = wrapped(awsError('TypeNotFoundException', `The type ${TYPE} is not found`), 'UPDATE');
    expect(error.message).toContain('is not supported by Cloud Control API');
    expect(error.message).not.toContain('has no update handler');
  });
});
