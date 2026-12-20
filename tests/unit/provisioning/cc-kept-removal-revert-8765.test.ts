/**
 * #8765: a rollback revert of a removal cdkd never sent. The forward update
 * left an `omitRemoval` key out of its patch (AWS kept the value), so the
 * revert has nothing to restore: it restores the record only and sends no
 * `add` for the key. Measured: the RDS handler refused that re-add of a
 * restored instance's `DBClusterSnapshotIdentifier` ("Resource is
 * immutable"), stranding the rollback (rds-dbinstance-snapshot-restore).
 *
 * Generated over every `kept-cfn-parity` + `omitRemoval` row of
 * `CC_TOP_LEVEL_REMOVALS`, plus the provider wiring.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockCloudFormationSend = vi.fn();
const warn = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: vi.fn(async () => 'us-east-1') },
    },
    cloudFormation: { send: mockCloudFormationSend },
    dynamoDB: { send: vi.fn() },
    apiGateway: { send: vi.fn() },
    cloudFront: { send: vi.fn() },
    lambda: { send: vi.fn() },
    eventBridge: { send: vi.fn() },
    cloudWatchLogs: { send: vi.fn(async () => ({})) },
    ec2: { send: vi.fn(async () => ({})) },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
    error: vi.fn(),
    child: () => child,
  };
  return { getLogger: () => child };
});


import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';
import { ccUnsentRemovalReaddKeys } from '../../../src/provisioning/cc-kept-removal-revert.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

const SSM = 'AWS::SSM::Association';
const NG = 'AWS::EKS::Nodegroup';
type PatchOp = { op: string; path: string; value?: unknown };

function sent(name: string): Array<{ input: Record<string, string> }> {
  return mockCloudControlSend.mock.calls
    .map((c) => c[0] as { constructor: { name: string }; input: Record<string, string> })
    .filter((cmd) => cmd.constructor.name === name);
}

function patchSent(): PatchOp[] {
  const updates = sent('UpdateResourceCommand');
  expect(updates).toHaveLength(1);
  return JSON.parse(updates[0]!.input['PatchDocument']!) as PatchOp[];
}

function wireCloudControl(identifier: string, model: Record<string, unknown>): void {
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    switch (cmd.constructor.name) {
      case 'UpdateResourceCommand':
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      case 'GetResourceRequestStatusCommand':
        return Promise.resolve({
          ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: identifier },
        });
      case 'GetResourceCommand':
        return Promise.resolve({
          ResourceDescription: { Identifier: identifier, Properties: JSON.stringify(model) },
        });
      default:
        return Promise.resolve({});
    }
  });
}

const ASSOC = { Name: 'AWS-UpdateSSMAgent', AssociationName: 'a', MaxErrors: '1' };
let provider: CloudControlProvider;

beforeEach(() => {
  vi.clearAllMocks();
  clearWriteOnlyPropertiesCache();
  clearCreateOnlyPropertiesCache();
  mockCloudFormationSend.mockResolvedValue({
    Schema: JSON.stringify({ properties: {}, writeOnlyProperties: [], readOnlyProperties: [] }),
  });
  wireCloudControl('assoc-1', { ...ASSOC, AssociationId: 'assoc-1' });
  provider = new CloudControlProvider();
});


const REPLAY = { replayingState: true } as const;
const omissionRows = [...CC_TOP_LEVEL_REMOVALS].flatMap(([type, rows]) =>
  Object.entries(rows)
    .filter(([, row]) => row.verdict === 'kept-cfn-parity' && row.omitRemoval !== undefined)
    .map(([property, row]) => ({ type, property, row }))
);

describe('a revert never re-adds a removal the forward update left unsent (#8765)', () => {
  it('covers every omitRemoval row, the RDS restore input and the batch 11 rows among them', () => {
    const labels = omissionRows.map(({ type, property }) => `${type}.${property}`);
    expect(labels.length).toBeGreaterThanOrEqual(15);
    expect(labels).toEqual(
      expect.arrayContaining([
        'AWS::RDS::DBInstance.DBClusterSnapshotIdentifier',
        'AWS::RDS::DBInstance.MasterUserSecret',
        'AWS::RDS::DBCluster.MasterUserSecret',
        'AWS::DataSync::LocationObjectStorage.Subdirectory',
      ])
    );
  });

  for (const { type, property, row } of omissionRows) {
    describe(`${type}.${property}`, () => {
      const restored = { [property]: 'kept-value', Other: 'x' };
      const failed = { Other: 'x' };

      it('a revert leaves the key out', () => {
        expect([...ccUnsentRemovalReaddKeys(type, restored, failed, REPLAY)]).toEqual([property]);
      });

      it('a forward update (no replay) still sends the key', () => {
        expect([...ccUnsentRemovalReaddKeys(type, restored, failed, undefined)]).toEqual([]);
        expect([...ccUnsentRemovalReaddKeys(type, restored, failed, {})]).toEqual([]);
      });

      it('a revert re-sends a key the failed side still declares', () => {
        expect([...ccUnsentRemovalReaddKeys(type, restored, restored, REPLAY)]).toEqual([]);
      });

      for (const sibling of row.onlyWhileUndeclared ?? []) {
        it(`a revert re-sends the key when the failed side declared ${sibling} (the removal was sent)`, () => {
          const sent = { ...failed, [sibling]: 's' };
          expect([...ccUnsentRemovalReaddKeys(type, { ...restored, [sibling]: 's' }, sent, REPLAY)]).toEqual([]);
        });
      }
    });
  }
});

describe('CloudControlProvider.update wiring (#8765)', () => {
  const { Name: _name, ...failed } = ASSOC;

  it('a revert of the unsent Name removal sends no update', async () => {
    const result = await provider.update('A', 'assoc-1', SSM, ASSOC, failed, REPLAY);
    expect(sent('UpdateResourceCommand')).toEqual([]);
    expect(result.sentNothing).toBe(true);
  });

  it('a revert beside a real change patches the change only', async () => {
    await provider.update('A', 'assoc-1', SSM, ASSOC, { ...failed, MaxErrors: '2' }, REPLAY);
    expect(patchSent()).toEqual([{ op: 'add', path: '/MaxErrors', value: '1' }]);
  });

  it('a forward update adding Name still sends it', async () => {
    await provider.update('A', 'assoc-1', SSM, ASSOC, failed);
    expect(patchSent()).toEqual([{ op: 'add', path: '/Name', value: 'AWS-UpdateSSMAgent' }]);
  });
});
