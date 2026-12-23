/**
 * DeployEngine DELETE-branch `DeletionPolicy: Snapshot` gating (issue #1352).
 *
 * The engine's DELETE branch fires for `cdkd deploy` template removals (a
 * resource dropped from the synth template). Under `DeletionPolicy: Snapshot`
 * it must — before any provider.delete:
 *   - Tier A (atomic-final-snapshot types, e.g. RDS DBInstance): thread a
 *     generated `finalSnapshotIdentifier` into the DeleteContext.
 *   - `AWS::EC2::Volume`: run the pre-delete EBS `CreateSnapshot`+wait.
 *   - Anything else Snapshot-tagged: refuse (`FINAL_SNAPSHOT_UNSUPPORTED`).
 * `skipFinalSnapshot: true` (the `--skip-final-snapshot` opt-out) restores
 * plain deletes for all three shapes — both polarities pinned below.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { provisionResource } from '../../../src/deployment/deploy-engine/provision.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  withResourceDeadline: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));

const mockCreatePreDeleteFinalSnapshot = vi.hoisted(() => vi.fn());

vi.mock('../../../src/provisioning/final-snapshot.js', async () => {
  const actual = await vi.importActual('../../../src/provisioning/final-snapshot.js');
  return {
    ...actual,
    createPreDeleteFinalSnapshot: mockCreatePreDeleteFinalSnapshot,
  };
});
// go-to-k/cdkd#6047: the live read-replica read, stubbed so no case reaches a
// real RDS client (it answers a standalone instance).
vi.mock('../../../src/provisioning/providers/rds/read-replica.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/provisioning/providers/rds/read-replica.js')
  >('../../../src/provisioning/providers/rds/read-replica.js');
  return { ...actual, describeDBInstanceInRegion: vi.fn(async () => ({})) };
});

const mockEc2Client = { send: vi.fn() };
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ ec2: mockEc2Client }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

describe('DeployEngine DELETE branch — DeletionPolicy: Snapshot (#1352)', () => {
  let deleteProvider: ResourceProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCreatePreDeleteFinalSnapshot.mockResolvedValue('snap-unit');
    deleteProvider = {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
    };
  });

  function makeEngine(options: Record<string, unknown> = {}): InstanceType<typeof DeployEngine> {
    const mockStateBackend = {
      getState: vi.fn(),
      saveState: vi.fn().mockResolvedValue('etag'),
    };
    const mockLockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
    const mockDagBuilder = {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    };
    const mockDiffCalculator = {
      calculateDiff: vi.fn().mockResolvedValue(new Map()),
      hasChanges: vi.fn().mockReturnValue(false),
      filterByType: vi.fn().mockReturnValue([]),
    };
    const mockProviderRegistry = {
      getProvider: vi.fn().mockReturnValue(deleteProvider),
      getProviderFor: vi.fn().mockReturnValue({ provider: deleteProvider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    return new DeployEngine(
      mockStateBackend as unknown as never,
      mockLockManager as unknown as never,
      mockDagBuilder as unknown as never,
      mockDiffCalculator as unknown as never,
      mockProviderRegistry as unknown as never,
      options,
      'us-east-1'
    );
  }

  async function invokeDelete(
    engine: InstanceType<typeof DeployEngine>,
    resourceType: string,
    stateExtra: Record<string, unknown> = {},
    template: CloudFormationTemplate = { Resources: {} }
  ): Promise<Record<string, unknown>> {
    const change: ResourceChange = {
      logicalId: 'Target',
      changeType: 'DELETE',
      resourceType,
      currentProperties: {},
    };
    const stateResources: Record<string, unknown> = {
      Target: {
        physicalId: 'phys-target',
        resourceType,
        properties: {},
        attributes: {},
        dependencies: [],
        ...stateExtra,
      },
    };
    await provisionResource(
      engine,
      'Target',
      change,
      stateResources as Record<string, ResourceState>,
      'MyStack',
      template
    );
    return stateResources;
  }

  function deleteContextArg(): Record<string, unknown> {
    const deleteMock = deleteProvider.delete as ReturnType<typeof vi.fn>;
    expect(deleteMock).toHaveBeenCalledTimes(1);
    return deleteMock.mock.calls[0][4] as Record<string, unknown>;
  }

  it('a template removal checks even a protection setting only in observed state (#8310)', async () => {
    await expect(invokeDelete(makeEngine(), 'AWS::NetworkFirewall::Firewall', {
      properties: { DeleteProtection: false },
      observedProperties: { DeleteProtection: true },
    })).rejects.toMatchObject({
      code: 'PROVISIONING_ERROR',
      cause: expect.objectContaining({
        code: 'UNMEASURED_PROTECTION',
        message: expect.stringContaining('DeleteProtection'),
      }),
    });
    expect(deleteProvider.delete).not.toHaveBeenCalled();
  });

  describe('DeletionPolicy: Retain on a template DELETE (#4305)', () => {
    // The DELETE arm's FIRST decision. Retain must leave the live resource
    // alone: no provider delete, no snapshot, the record dropped from state,
    // and nothing counted as deleted.
    async function deleteWithCounts(
      stateExtra: Record<string, unknown>,
      template: CloudFormationTemplate
    ): Promise<{ stateResources: Record<string, unknown>; counts: Record<string, number> }> {
      const engine = makeEngine();
      const change: ResourceChange = {
        logicalId: 'Target',
        changeType: 'DELETE',
        resourceType: 'AWS::RDS::DBInstance',
        currentProperties: {},
      };
      const stateResources: Record<string, unknown> = {
        Target: {
          physicalId: 'phys-target',
          resourceType: 'AWS::RDS::DBInstance',
          properties: {},
          attributes: {},
          dependencies: [],
          ...stateExtra,
        },
      };
      const counts = {
        created: 0,
        updated: 0,
        deleted: 0,
        skipped: 0,
        deleteSkipped: 0,
        updatePartial: 0,
        nestedUpdatePartial: 0,
      };
      await provisionResource(
        engine,
        'Target',
        change,
        stateResources as Record<string, ResourceState>,
        'MyStack',
        template,
        undefined,
        undefined,
        counts
      );
      return { stateResources, counts };
    }

    it('a recorded Retain leaves the resource alive and drops only the record', async () => {
      const { stateResources, counts } = await deleteWithCounts(
        { deletionPolicy: 'Retain' },
        { Resources: {} }
      );
      expect(deleteProvider.delete).not.toHaveBeenCalled();
      expect(mockCreatePreDeleteFinalSnapshot).not.toHaveBeenCalled();
      expect(stateResources).not.toHaveProperty('Target');
      expect(counts['deleted']).toBe(0);
    });

    it('pre-v5 state: a Retain only the template declares is honoured the same way', async () => {
      const { stateResources, counts } = await deleteWithCounts({}, {
        Resources: { Target: { Type: 'AWS::RDS::DBInstance', DeletionPolicy: 'Retain' } },
      } as unknown as CloudFormationTemplate);
      expect(deleteProvider.delete).not.toHaveBeenCalled();
      expect(stateResources).not.toHaveProperty('Target');
      expect(counts['deleted']).toBe(0);
    });

    it('control: with no Retain the same record IS deleted and counted', async () => {
      const { stateResources, counts } = await deleteWithCounts({}, { Resources: {} });
      expect(deleteProvider.delete).toHaveBeenCalledTimes(1);
      expect(stateResources).not.toHaveProperty('Target');
      expect(counts['deleted']).toBe(1);
    });
  });

  it('Tier A type (RDS DBInstance): threads a generated finalSnapshotIdentifier into DeleteContext', async () => {
    await invokeDelete(makeEngine(), 'AWS::RDS::DBInstance', { deletionPolicy: 'Snapshot' });
    const ctx = deleteContextArg();
    expect(ctx['finalSnapshotIdentifier']).toMatch(/^phys-target-final-\d{8}-\d{6}$/);
  });

  it('Tier A type with skipFinalSnapshot: true — plain delete, no identifier (opt-out polarity)', async () => {
    await invokeDelete(makeEngine({ skipFinalSnapshot: true }), 'AWS::RDS::DBInstance', {
      deletionPolicy: 'Snapshot',
    });
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
  });

  it.each(['AWS::IAM::Role', 'AWS::IAM::Group'])(
    'a template removal of an %s never tells it the stack still holds it (go-to-k/cdkd#6770)',
    async (resourceType) => {
      // Absent, the role / group delete refuses an out-of-stack holder
      // instead of stripping it; only a same-name delete-first sets it.
      await invokeDelete(makeEngine(), resourceType);
      expect(deleteContextArg()).not.toHaveProperty('stackHoldersStillAttached');
      expect(deleteContextArg()).not.toHaveProperty('stackDestroy');
    }
  );

  it('policy Delete / absent — no identifier (default polarity unchanged)', async () => {
    await invokeDelete(makeEngine(), 'AWS::RDS::DBInstance', { deletionPolicy: 'Delete' });
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
    expect(mockCreatePreDeleteFinalSnapshot).not.toHaveBeenCalled();
  });

  it('AWS::EC2::Volume: runs the pre-delete snapshot dispatcher, then a plain delete', async () => {
    const testStart = Date.now();
    await invokeDelete(makeEngine(), 'AWS::EC2::Volume', { deletionPolicy: 'Snapshot' });
    expect(mockCreatePreDeleteFinalSnapshot).toHaveBeenCalledWith(
      'AWS::EC2::Volume',
      'phys-target',
      'Target',
      expect.anything(),
      expect.anything(),
      { attemptStartedAt: expect.any(Number), recorded: { recordedAttributes: {} } }
    );
    // go-to-k/cdkd#6473: the attempt start this delete began at.
    const attempt = (mockCreatePreDeleteFinalSnapshot.mock.calls[0]![5] as { attemptStartedAt: number })
      .attemptStartedAt;
    expect(attempt).toBeGreaterThanOrEqual(testStart);
    expect(attempt).toBeLessThanOrEqual(Date.now());
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
  });

  it('AWS::Redshift::Cluster: routed through the pre-delete snapshot dispatcher (#1353)', async () => {
    await invokeDelete(makeEngine(), 'AWS::Redshift::Cluster', {
      deletionPolicy: 'Snapshot',
      attributes: { ClusterNamespaceArn: 'ns-1' },
    });
    expect(mockCreatePreDeleteFinalSnapshot).toHaveBeenCalledWith(
      'AWS::Redshift::Cluster',
      'phys-target',
      'Target',
      expect.anything(),
      expect.anything(),
      { attemptStartedAt: expect.any(Number), recorded: { recordedAttributes: { ClusterNamespaceArn: 'ns-1' } } }
    );
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
  });

  it('AWS::EC2::Volume with skipFinalSnapshot: true — no pre-delete snapshot', async () => {
    await invokeDelete(makeEngine({ skipFinalSnapshot: true }), 'AWS::EC2::Volume', {
      deletionPolicy: 'Snapshot',
    });
    expect(mockCreatePreDeleteFinalSnapshot).not.toHaveBeenCalled();
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
  });

  it('Snapshot-tagged type CFn itself would refuse (S3): refuses BEFORE any delete', async () => {
    // provisionResource wraps every failure as ProvisioningError; the
    // refusal (and its --skip-final-snapshot guidance) survives as the
    // cause, which formatError renders to the user via `Caused by:`.
    await expect(
      invokeDelete(makeEngine(), 'AWS::S3::Bucket', { deletionPolicy: 'Snapshot' })
    ).rejects.toMatchObject({
      code: 'PROVISIONING_ERROR',
      cause: expect.objectContaining({
        code: 'FINAL_SNAPSHOT_UNSUPPORTED',
        message: expect.stringContaining('--skip-final-snapshot'),
      }),
    });
    expect(deleteProvider.delete).not.toHaveBeenCalled();
  });

  it('unsupported type with skipFinalSnapshot: true — deletes plainly (explicit opt-out)', async () => {
    await invokeDelete(makeEngine({ skipFinalSnapshot: true }), 'AWS::S3::Bucket', {
      deletionPolicy: 'Snapshot',
    });
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
  });

  it('go-to-k/cdkd#8543: cc-api-routed DocDB cluster: the identifier reaches the Cloud Control provider', async () => {
    await invokeDelete(makeEngine(), 'AWS::DocDB::DBCluster', {
      deletionPolicy: 'Snapshot',
      provisionedBy: 'cc-api',
    });
    expect(deleteContextArg()['finalSnapshotIdentifier']).toMatch(/^phys-target-final-/);
  });

  it('go-to-k/cdkd#7906: cc-api-routed RDS instance: the identifier reaches the Cloud Control provider', async () => {
    await invokeDelete(makeEngine(), 'AWS::RDS::DBInstance', {
      deletionPolicy: 'Snapshot',
      provisionedBy: 'cc-api',
    });
    expect(deleteContextArg()['finalSnapshotIdentifier']).toMatch(/^phys-target-final-/);
  });

  // go-to-k/cdkd#8543: no snapshot-capable type lacks a hand-off any more (DocDB
  // gained one), so the refusal is the record-dependent one.
  it('cc-api-routed atomic record with no SDK hand-off (a Neptune cluster in a global cluster): refuses BEFORE any delete', async () => {
    await expect(
      invokeDelete(makeEngine(), 'AWS::Neptune::DBCluster', {
        deletionPolicy: 'Snapshot',
        provisionedBy: 'cc-api',
        properties: { GlobalClusterIdentifier: 'g1' },
      })
    ).rejects.toMatchObject({
      code: 'PROVISIONING_ERROR',
      cause: expect.objectContaining({
        code: 'FINAL_SNAPSHOT_UNSUPPORTED',
        message: expect.stringContaining('cc-api'),
      }),
    });
    expect(deleteProvider.delete).not.toHaveBeenCalled();
  });

  it('cc-api-routed atomic type with skipFinalSnapshot: true — deletes plainly (explicit opt-out)', async () => {
    await invokeDelete(makeEngine({ skipFinalSnapshot: true }), 'AWS::RDS::DBInstance', {
      deletionPolicy: 'Snapshot',
      provisionedBy: 'cc-api',
    });
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
  });

  it('prefers the region-pinned finalSnapshotClients over the global for the pre-delete snapshot', async () => {
    const pinned = { ec2: { send: vi.fn() }, redshift: {}, elastiCache: {} };
    await invokeDelete(makeEngine({ finalSnapshotClients: pinned }), 'AWS::EC2::Volume', {
      deletionPolicy: 'Snapshot',
    });
    expect(mockCreatePreDeleteFinalSnapshot).toHaveBeenCalledWith(
      'AWS::EC2::Volume',
      'phys-target',
      'Target',
      pinned,
      expect.anything(),
      { attemptStartedAt: expect.any(Number), recorded: { recordedAttributes: {} } }
    );
  });

  it('issue #3993: threads the recorded DeletionPolicy into the DeleteContext', async () => {
    await invokeDelete(makeEngine(), 'AWS::RDS::DBCluster', { deletionPolicy: 'Delete' });
    expect(deleteContextArg()['deletionPolicy']).toBe('Delete');
  });

  it('issue #3993: pre-v5 state threads the template DeletionPolicy; none stays absent', async () => {
    await invokeDelete(
      makeEngine(),
      'AWS::RDS::DBCluster',
      {},
      {
        Resources: {
          Target: { Type: 'AWS::RDS::DBCluster', Properties: {}, DeletionPolicy: 'Delete' },
        },
      } as unknown as CloudFormationTemplate
    );
    expect(deleteContextArg()['deletionPolicy']).toBe('Delete');
  });

  it('issue #4030: no recorded or template policy on a DBCluster takes the CFn default Snapshot', async () => {
    await invokeDelete(makeEngine(), 'AWS::RDS::DBCluster', {});
    expect(deleteContextArg()['finalSnapshotIdentifier']).toMatch(/^phys-target-final-/);
  });

  it('issue #4030: no policy on a cluster-member DBInstance keeps the plain delete', async () => {
    await invokeDelete(makeEngine(), 'AWS::RDS::DBInstance', {
      properties: { DBClusterIdentifier: 'c1' },
    });
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
  });

  it('issue #4030 / go-to-k/cdkd#7906: no policy on a cc-api-routed DBCluster takes the final snapshot', async () => {
    await invokeDelete(makeEngine(), 'AWS::RDS::DBCluster', { provisionedBy: 'cc-api' });
    expect(deleteContextArg()['finalSnapshotIdentifier']).toMatch(/^phys-target-final-/);
    expect(deleteContextArg()['deletionPolicy']).toBe('Snapshot');
  });

  it('issue #4029: --skip-final-snapshot reaches the provider as skipFinalSnapshot', async () => {
    await invokeDelete(makeEngine({ skipFinalSnapshot: true }), 'AWS::RDS::DBCluster', {});
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
    expect(deleteContextArg()['skipFinalSnapshot']).toBe(true);
  });

  it('issue #4029: no recorded or template policy passes the effective default', async () => {
    await invokeDelete(makeEngine(), 'AWS::RDS::DBCluster', {});
    expect(deleteContextArg()['deletionPolicy']).toBe('Snapshot');
  });

  it('issue #4029: no policy on a Neptune cluster passes CloudFormation\'s Delete', async () => {
    await invokeDelete(makeEngine(), 'AWS::Neptune::DBCluster', {});
    expect(deleteContextArg()['deletionPolicy']).toBe('Delete');
  });

  it('falls back to the template DeletionPolicy for pre-v5 state with no recorded policy', async () => {
    await invokeDelete(
      makeEngine(),
      'AWS::RDS::DBInstance',
      {},
      {
        Resources: {
          Target: { Type: 'AWS::RDS::DBInstance', Properties: {}, DeletionPolicy: 'Snapshot' },
        },
      } as unknown as CloudFormationTemplate
    );
    expect(deleteContextArg()['finalSnapshotIdentifier']).toMatch(/^phys-target-final-/);
  });

describe('UpdateReplacePolicy: Snapshot on the create-first cleanup delete (#1354)', () => {
  // The DEFAULT replacement path (no --replace needed): create-first, then
  // delete the old resource. The snapshot gate runs BEFORE that delete and
  // its two failure classes are handled differently (refusal propagates,
  // transient failure skips the delete rather than deleting un-snapshotted).
  async function invokeReplacement(
    resourceType: string,
    updateReplacePolicy: string | undefined,
    engineOptions: Record<string, unknown> = {},
    recordExtra: Record<string, unknown> = {}
  ): Promise<void> {
    const engine = makeEngine(engineOptions);
    (deleteProvider.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      physicalId: 'phys-new',
      attributes: {},
    });
    const change: ResourceChange = {
      logicalId: 'Target',
      changeType: 'UPDATE',
      resourceType,
      currentProperties: { Immutable: 'a' },
      desiredProperties: { Immutable: 'b' },
      propertyChanges: [
        { path: 'Immutable', oldValue: 'a', newValue: 'b', requiresReplacement: true },
      ],
    };
    const stateResources: Record<string, unknown> = {
      Target: {
        physicalId: 'phys-target',
        resourceType,
        properties: { Immutable: 'a' },
        attributes: {},
        dependencies: [],
        ...recordExtra,
      },
    };
    const template = {
      Resources: {
        Target: {
          Type: resourceType,
          Properties: { Immutable: 'b' },
          ...(updateReplacePolicy !== undefined && { UpdateReplacePolicy: updateReplacePolicy }),
        },
      },
    } as unknown as CloudFormationTemplate;
    await provisionResource(
      engine,
      'Target',
      change,
      stateResources as Record<string, ResourceState>,
      'MyStack',
      template
    );
  }

  it('go-to-k/cdkd#7906: a cc-api RDS instance replaced under Snapshot hands the identifier to the cleanup delete', async () => {
    await invokeReplacement(
      'AWS::RDS::DBInstance',
      'Snapshot',
      { forceStatefulRecreation: true },
      { provisionedBy: 'cc-api' }
    );
    // The delete's provider is the Cloud Control one for a cc-api record; its
    // hand-off to RDSProvider is pinned in cc-routed-final-snapshot-7906.test.ts.
    expect(deleteContextArg()['finalSnapshotIdentifier']).toMatch(
      /^phys-target-final-\d{8}-\d{6}$/
    );
  });

  it('threads a generated identifier into the cleanup delete', async () => {
    await invokeReplacement('AWS::RDS::DBInstance', 'Snapshot', {
      forceStatefulRecreation: true,
    });
    expect(deleteContextArg()['finalSnapshotIdentifier']).toMatch(
      /^phys-target-final-\d{8}-\d{6}$/
    );
  });

  it('policy absent — plain cleanup delete (default polarity unchanged)', async () => {
    await invokeReplacement('AWS::RDS::DBInstance', undefined, {
      forceStatefulRecreation: true,
    });
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
    // Issue #4029: CloudFormation's UpdateReplacePolicy default, Delete.
    expect(deleteContextArg()['deletionPolicy']).toBe('Delete');
    expect(deleteContextArg()).not.toHaveProperty('skipFinalSnapshot');
  });

  it('issue #4029: the governing UpdateReplacePolicy and the opt-out reach the cleanup delete', async () => {
    await invokeReplacement('AWS::RDS::DBInstance', 'Snapshot', {
      forceStatefulRecreation: true,
      skipFinalSnapshot: true,
    });
    expect(deleteContextArg()['deletionPolicy']).toBe('Snapshot');
    expect(deleteContextArg()['skipFinalSnapshot']).toBe(true);
  });

  it('a TRANSIENT snapshot failure SKIPS the delete — the old resource is never deleted un-snapshotted', async () => {
    const { CdkdError } = await import('../../../src/utils/error-handler.js');
    mockCreatePreDeleteFinalSnapshot.mockRejectedValueOnce(
      new CdkdError('snapshot timed out', 'FINAL_SNAPSHOT_TIMEOUT')
    );
    // EC2 Volume takes the pre-delete path, so the mocked creator is the
    // gate. The deploy continues (warn-and-continue) but must NOT delete.
    // `forceStatefulRecreation` is required since #1356 put EC2 Volume in
    // STATEFUL_TYPES — without it the stateful guard would fire FIRST and
    // this test would never reach the snapshot gate it exists to exercise.
    await invokeReplacement('AWS::EC2::Volume', 'Snapshot', {
      forceStatefulRecreation: true,
    });
    expect(deleteProvider.delete).not.toHaveBeenCalled();
  });

  it('EC2 Volume replacement WITHOUT --force-stateful-recreation is blocked before any snapshot or delete (#1356)', async () => {
    // The opposite polarity of the flag threaded above: a volume is stateful
    // since #1356, so the guard must fire BEFORE the snapshot gate — a
    // Snapshot policy is deliberately NOT an exemption (a snapshot is a
    // point-in-time copy, not a surviving resource).
    await expect(invokeReplacement('AWS::EC2::Volume', 'Snapshot')).rejects.toMatchObject({
      cause: expect.objectContaining({ code: 'STATEFUL_REPLACE_BLOCKED' }),
    });
    expect(mockCreatePreDeleteFinalSnapshot).not.toHaveBeenCalled();
    expect(deleteProvider.delete).not.toHaveBeenCalled();
  });

  it('a REFUSAL propagates and fails the resource (CFn parity: the update fails)', async () => {
    // Consent to replacing the unreviewed topic so the snapshot guard runs.
    await expect(invokeReplacement('AWS::SNS::Topic', 'Snapshot', {
      forceStatefulRecreation: true,
    })).rejects.toMatchObject({
      code: 'PROVISIONING_ERROR',
      cause: expect.objectContaining({ code: 'FINAL_SNAPSHOT_UNSUPPORTED' }),
    });
    expect(deleteProvider.delete).not.toHaveBeenCalled();
  });
});

describe('UpdateReplacePolicy: Snapshot on the --replace delete-first (#4292)', () => {
  // `--replace` turns a create-first that could not take the name into
  // delete-OLD-first, then re-create. That delete is the old resource's last
  // moment, so a Snapshot policy must reach it exactly as it reaches the
  // create-first cleanup delete above. Driven through the name-idempotent
  // arm: the create-first returns the OLD physical id, which is the
  // provider saying the name is held by the resource we are replacing.
  async function invokeDeleteFirst(
    updateReplacePolicy: string | undefined,
    stateExtra: Record<string, unknown> = {}
  ): Promise<void> {
    const engine = makeEngine({ replace: true, forceStatefulRecreation: true });
    (deleteProvider.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      physicalId: 'phys-target',
      attributes: {},
    });
    const change: ResourceChange = {
      logicalId: 'Target',
      changeType: 'UPDATE',
      resourceType: 'AWS::RDS::DBInstance',
      currentProperties: { Immutable: 'a' },
      desiredProperties: { Immutable: 'b' },
      propertyChanges: [
        { path: 'Immutable', oldValue: 'a', newValue: 'b', requiresReplacement: true },
      ],
    };
    const stateResources: Record<string, unknown> = {
      Target: {
        physicalId: 'phys-target',
        resourceType: 'AWS::RDS::DBInstance',
        properties: { Immutable: 'a' },
        attributes: {},
        dependencies: [],
        ...stateExtra,
      },
    };
    const template = {
      Resources: {
        Target: {
          Type: 'AWS::RDS::DBInstance',
          Properties: { Immutable: 'b' },
          ...(updateReplacePolicy !== undefined && { UpdateReplacePolicy: updateReplacePolicy }),
        },
      },
    } as unknown as CloudFormationTemplate;
    await provisionResource(
      engine,
      'Target',
      change,
      stateResources as Record<string, ResourceState>,
      'MyStack',
      template
    );
  }

  it('threads a generated identifier into the delete-first of the old resource', async () => {
    await invokeDeleteFirst('Snapshot');
    // Delete-first ran: the old id was deleted BEFORE the re-create.
    expect(deleteProvider.create).toHaveBeenCalledTimes(2);
    const createOrder = (deleteProvider.create as ReturnType<typeof vi.fn>).mock.invocationCallOrder;
    const deleteOrder = (deleteProvider.delete as ReturnType<typeof vi.fn>).mock.invocationCallOrder;
    expect(deleteOrder[0]).toBeLessThan(createOrder[1]!);
    expect(deleteContextArg()['finalSnapshotIdentifier']).toMatch(
      /^phys-target-final-\d{8}-\d{6}$/
    );
    expect(deleteContextArg()['deletionPolicy']).toBe('Snapshot');
  });

  it("go-to-k/cdkd#4043: threads the old record's noEchoLeaves into the delete-first", async () => {
    await invokeDeleteFirst(undefined, {
      noEchoLeaves: [['Immutable']],
      typedPayloadLeaves: [['Count']],
    });
    expect(deleteProvider.create).toHaveBeenCalledTimes(2);
    expect(deleteContextArg()['recordedNoEchoLeaves']).toEqual([['Immutable']]);
    // go-to-k/cdkd#6309: threaded beside it.
    expect(deleteContextArg()['recordedTypedPayloadLeaves']).toEqual([['Count']]);
  });

  it('policy absent — the delete-first carries no identifier', async () => {
    await invokeDeleteFirst(undefined);
    expect(deleteProvider.create).toHaveBeenCalledTimes(2);
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
    // CloudFormation's UpdateReplacePolicy default, as on the #1354 sibling.
    expect(deleteContextArg()['deletionPolicy']).toBe('Delete');
  });
});

describe('UpdateReplacePolicy: Snapshot on the update-not-supported replacement fallback (#1354)', () => {
  async function invokeUpdateFallback(
    engineOptions: Record<string, unknown>,
    stateExtra: Record<string, unknown>
  ): Promise<void> {
    const engine = makeEngine({
      replace: true,
      forceStatefulRecreation: true,
      ...engineOptions,
    });
    const { ResourceUpdateNotSupportedError } = await import(
      '../../../src/utils/error-handler.js'
    );
    (deleteProvider.update as ReturnType<typeof vi.fn>).mockRejectedValue(
      new ResourceUpdateNotSupportedError('AWS::RDS::DBInstance', 'Target', 'immutable property changed')
    );
    (deleteProvider.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      physicalId: 'phys-new',
      attributes: {},
    });
    const change: ResourceChange = {
      logicalId: 'Target',
      changeType: 'UPDATE',
      resourceType: 'AWS::RDS::DBInstance',
      currentProperties: { AllocatedStorage: '10' },
      desiredProperties: { AllocatedStorage: '20' },
      propertyChanges: [
        {
          path: 'AllocatedStorage',
          oldValue: '10',
          newValue: '20',
          requiresReplacement: false,
        },
      ],
    };
    const stateResources: Record<string, unknown> = {
      Target: {
        physicalId: 'phys-target',
        resourceType: 'AWS::RDS::DBInstance',
        properties: { AllocatedStorage: '10' },
        attributes: {},
        dependencies: [],
        ...stateExtra,
      },
    };
    await provisionResource(
      engine,
      'Target',
      change,
      stateResources as Record<string, ResourceState>,
      'MyStack',
      {
        Resources: {
          Target: { Type: 'AWS::RDS::DBInstance', Properties: { AllocatedStorage: '20' } },
        },
      } as unknown as CloudFormationTemplate
    );
  }

  it('threads a generated identifier into the fallback replacement delete', async () => {
    await invokeUpdateFallback({}, { updateReplacePolicy: 'Snapshot' });
    const ctx = deleteContextArg();
    expect(ctx['finalSnapshotIdentifier']).toMatch(/^phys-target-final-\d{8}-\d{6}$/);
  });

  it("go-to-k/cdkd#4043: threads the old record's noEchoLeaves into the fallback replacement delete", async () => {
    await invokeUpdateFallback({}, {
      noEchoLeaves: [['AllocatedStorage']],
      typedPayloadLeaves: [['Count']],
    });
    expect(deleteContextArg()['recordedNoEchoLeaves']).toEqual([['AllocatedStorage']]);
    // go-to-k/cdkd#6309: threaded beside it.
    expect(deleteContextArg()['recordedTypedPayloadLeaves']).toEqual([['Count']]);
  });

  it('skipFinalSnapshot: true — plain replacement delete (opt-out polarity)', async () => {
    await invokeUpdateFallback({ skipFinalSnapshot: true }, { updateReplacePolicy: 'Snapshot' });
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
    // Issue #4029: the opt-out and the governing policy reach the provider.
    expect(deleteContextArg()['skipFinalSnapshot']).toBe(true);
    expect(deleteContextArg()['deletionPolicy']).toBe('Snapshot');
  });

  it('policy absent — plain replacement delete (default polarity unchanged)', async () => {
    await invokeUpdateFallback({}, {});
    expect(deleteContextArg()['finalSnapshotIdentifier']).toBeUndefined();
    expect(deleteContextArg()['deletionPolicy']).toBe('Delete');
  });
});
});
