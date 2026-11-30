/**
 * go-to-k/cdkd#7362: a `ResourceUpdateNotSupportedError` that is NOT a
 * `revertReplacementRefusal` (the class default, a provider's create-only
 * refusal) words a DEPLOY-path remedy (`cdkd deploy --replace`, a new resource
 * version). After a drift the template still matches state, so a deploy plans
 * no change for the resource and that remedy changes nothing: the revert's
 * `⊘` line names the re-create instead, and the provider's text goes to debug.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { applyRevertUpdate } from '../../../src/cli/commands/drift/revert-apply.js';
import type { ApplyRevertUpdateArgs } from '../../../src/cli/commands/drift/revert-outcome.js';
import {
  REVERT_RECREATE_REMEDY,
  isRevertOwnedRefusal,
  revertReplacementRefusal,
} from '../../../src/provisioning/revert-no-replace.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';
import {
  refuseCcGroupRevertChangingRules,
  refuseRevertRevokingSiblingRules,
} from '../../../src/provisioning/providers/ec2/sg-revert-guard.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::EFS::AccessPoint';
const LOGICAL_ID = 'Ap';

function harness(update: ResourceProvider['update']) {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const tally = {
    totalFailed: 0,
    totalUnsupported: 0,
    totalSucceeded: 0,
    totalUnresolvable: 0,
    reverted: [],
  };
  const stateResource = {
    physicalId: 'fsap-1',
    resourceType: TYPE,
    provisionedBy: 'sdk',
    properties: { FileSystemId: 'fs-1' },
    attributes: {},
    dependencies: [],
  } as unknown as ResourceState;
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
      awsProperties: { FileSystemId: 'fs-2' },
      uncertifiedPaths: [],
    },
    stateResource,
    provider: { create: vi.fn(), update: vi.fn(update), delete: vi.fn() },
    secrets: new Map<string, string>(),
    revertBaseline: { FileSystemId: 'fs-1' },
    newProperties: { FileSystemId: 'fs-1' },
  } as unknown as ApplyRevertUpdateArgs;
  return { args, logger, tally };
}

const lines = (fn: ReturnType<typeof vi.fn>): string[] => fn.mock.calls.map((c) => String(c[0]));

describe('applyRevertUpdate: a deploy-worded ResourceUpdateNotSupportedError (#7362)', () => {
  it.each([
    ['the class default', new ResourceUpdateNotSupportedError(TYPE, LOGICAL_ID)],
    [
      "a provider's create-only refusal",
      new ResourceUpdateNotSupportedError(
        TYPE,
        LOGICAL_ID,
        'FileSystemId is create-only; re-deploy with cdkd deploy --replace to replace it'
      ),
    ],
  ])('%s: names the re-create, never --replace', async (_label, refusal) => {
    const h = harness(() => Promise.reject(refusal));
    await applyRevertUpdate(h.args);

    expect(h.tally).toMatchObject({ totalUnsupported: 1, totalFailed: 0 });
    const warns = lines(h.logger.warn);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain(`⊘ MyStack/${LOGICAL_ID} (${TYPE}): could not revert — `);
    expect(warns[0]).toContain('a drift revert never replaces a resource');
    expect(warns[0]).toContain(REVERT_RECREATE_REMEDY);
    expect(warns[0]).not.toContain('--replace');
    expect(warns[0]).not.toContain('new version');
    // The provider's own text is kept, at debug.
    expect(lines(h.logger.debug).some((l) => l.includes(refusal.message))).toBe(true);
  });

  it('keeps a revertReplacementRefusal message as written', async () => {
    const refusal = revertReplacementRefusal(TYPE, LOGICAL_ID, 'FileSystemId changed');
    const h = harness(() => Promise.reject(refusal));
    await applyRevertUpdate(h.args);

    const warns = lines(h.logger.warn);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain(`could not revert — ${refusal.message}`);
    expect(warns[0]).toContain('FileSystemId changed');
  });

  it('marks only the errors revertReplacementRefusal built', () => {
    expect(isRevertOwnedRefusal(revertReplacementRefusal(TYPE, LOGICAL_ID, 'x'))).toBe(true);
    expect(isRevertOwnedRefusal(new ResourceUpdateNotSupportedError(TYPE, LOGICAL_ID))).toBe(
      false
    );
    expect(isRevertOwnedRefusal('not an error')).toBe(false);
  });
});

describe('revert-owned refusals keep their own text on the revert line (#7362)', () => {
  const SG = 'AWS::EC2::SecurityGroup';
  const rule = (port: number) => ({ IpProtocol: 'tcp', FromPort: port, ToPort: port, CidrIp: '10.0.0.0/8' });
  const caught = async (fn: () => unknown): Promise<unknown> => {
    try {
      await fn();
    } catch (e) {
      return e;
    }
    throw new Error('did not throw');
  };

  it('the security-group guard that cannot read the rules', async () => {
    const err = await caught(() =>
      refuseRevertRevokingSiblingRules(
        async () => undefined,
        'Sg',
        'sg-1',
        SG,
        { SecurityGroupIngress: [] },
        { SecurityGroupIngress: [rule(22)] },
        new Set(['sgr-1'])
      )
    );
    expect(err).toBeInstanceOf(ResourceUpdateNotSupportedError);
    expect(isRevertOwnedRefusal(err)).toBe(true);
  });

  it('the Cloud Control security-group guard, worded with the re-create', async () => {
    const err = await caught(() =>
      refuseCcGroupRevertChangingRules(
        'Sg',
        'sg-1',
        SG,
        { SecurityGroupIngress: [rule(22)] },
        { SecurityGroupIngress: [rule(22), rule(3306)] },
        [['Rule', { resourceType: 'AWS::EC2::SecurityGroupIngress', properties: { GroupId: 'sg-1' } }]]
      )
    );
    expect(isRevertOwnedRefusal(err)).toBe(true);
    expect((err as Error).message).toContain(REVERT_RECREATE_REMEDY);
    expect((err as Error).message).not.toContain('revert it by redeploying the stack');

    const h = harness(() => Promise.reject(err));
    await applyRevertUpdate(h.args);
    const warns = lines(h.logger.warn);
    expect(warns[0]).toContain('a security group provisioned through Cloud Control replaces the whole list');
  });
});
