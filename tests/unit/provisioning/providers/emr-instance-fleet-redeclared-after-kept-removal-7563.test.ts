import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { ModifyInstanceFleetCommand } from '@aws-sdk/client-emr';

const mockSend = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-emr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-emr')>();
  return {
    ...actual,
    EMRClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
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

import { EMRInstanceFleetConfigProvider } from '../../../../src/provisioning/providers/emr-instance-fleet-config-provider.js';

/**
 * go-to-k/cdkd#7563: a property a template removed is kept live (CloudFormation
 * parity) and the state record then omits the key. A later deploy that declares
 * it again, even at AWS's default, must still send the write: a record without
 * the key says nothing about the live value.
 */
const CLUSTER_ID = 'j-1A2B3C4D5E6F7';
const FLEET_ID = 'if-ABCDEF123456';
const BASE = {
  ClusterId: CLUSTER_ID,
  InstanceFleetType: 'TASK',
  Name: 'task-fleet',
  InstanceTypeConfigs: [{ InstanceType: 'm5.xlarge', WeightedCapacity: 1 }],
};

describe('EMR InstanceFleetConfig capacity re-declared after a kept removal (#7563)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends the declared TargetSpotCapacity 0 although the record lacks it and the live target is 2', async () => {
    let modified = false;
    mockSend.mockImplementation((command: object) => {
      if (command instanceof ModifyInstanceFleetCommand) {
        modified = true;
        return Promise.resolve({});
      }
      if (command.constructor.name === 'ListInstanceFleetsCommand') {
        const spot = modified ? 0 : 2;
        return Promise.resolve({
          InstanceFleets: [
            {
              Id: FLEET_ID,
              InstanceFleetType: 'TASK',
              TargetOnDemandCapacity: 1,
              TargetSpotCapacity: spot,
              ProvisionedOnDemandCapacity: 1,
              ProvisionedSpotCapacity: spot,
              Status: { State: 'RUNNING' },
            },
          ],
        });
      }
      return Promise.resolve({});
    });

    await new EMRInstanceFleetConfigProvider({ pollIntervalMs: 0, maxWaitMs: 5000 }).update(
      'Fleet',
      FLEET_ID,
      'AWS::EMR::InstanceFleetConfig',
      { ...BASE, TargetOnDemandCapacity: 1, TargetSpotCapacity: 0 },
      { ...BASE, TargetOnDemandCapacity: 1 }
    );

    const modifies = mockSend.mock.calls
      .map((c) => c[0] as { input?: { InstanceFleet: Record<string, unknown> } })
      .filter((c) => c instanceof ModifyInstanceFleetCommand);
    expect(modifies).toHaveLength(1);
    expect(modifies[0]!.input!.InstanceFleet).toMatchObject({
      TargetOnDemandCapacity: 1,
      TargetSpotCapacity: 0,
    });
  });
});
