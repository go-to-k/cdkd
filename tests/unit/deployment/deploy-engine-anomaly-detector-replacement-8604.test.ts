/**
 * go-to-k/cdkd#8604, through the real `DeployEngine` / `DiffCalculator` /
 * resolver and the real AnomalyDetector provider: a detector REPLACED (its
 * createOnly `MetricName` changed) records the new detector's AWS id from the
 * Put, and a reader of its `Ref` / `Fn::GetAtt Id` receives that id, as do the
 * outputs.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  DeleteAnomalyDetectorCommand,
  PutAnomalyDetectorCommand,
} from '@aws-sdk/client-cloudwatch';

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
const cw = vi.hoisted(() => ({ send: undefined as unknown as (cmd: unknown) => Promise<unknown> }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    cloudWatch: {
      send: (cmd: unknown) => cw.send(cmd),
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: () => Promise.reject(new Error('DescribeType unavailable in this test')),
    })),
  };
});
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { CloudWatchAnomalyDetectorProvider } from '../../../src/provisioning/providers/cloudwatch-anomaly-detector-provider.js';
import type { StackState } from '../../../src/types/state.js';

const OLD_ID = '9C90AC0926DCC4E8BB682BDDBDC45DDC-Average-60-None';
const NEW_ID = '1111AC0926DCC4E8BB682BDDBDC45DDC-Average-60-None';

describe('replacing an AnomalyDetector (#8604)', () => {
  it('records the new AWS id and every reader receives it', async () => {
    const commands: string[] = [];
    cw.send = async (cmd: unknown) => {
      commands.push((cmd as object).constructor.name);
      if (cmd instanceof PutAnomalyDetectorCommand) return { AnomalyDetectorId: NEW_ID };
      if (cmd instanceof DeleteAnomalyDetectorCommand) return {};
      return { AnomalyDetectors: [] };
    };
    const state = {
      version: 18,
      stackName: 's',
      region: 'us-east-1',
      resources: {
        Detector: {
          physicalId: 'NS:m1:Average',
          resourceType: 'AWS::CloudWatch::AnomalyDetector',
          properties: { Namespace: 'NS', MetricName: 'm1', Stat: 'Average' },
          attributes: { AnomalyDetectorId: OLD_ID, Id: OLD_ID },
          dependencies: [],
          provisionedBy: 'sdk',
        },
        Reader: {
          physicalId: '/p/reader',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Name: '/p/reader', Type: 'String', Value: OLD_ID, Description: OLD_ID },
          attributes: {},
          dependencies: ['Detector'],
          provisionedBy: 'sdk',
        },
      },
      outputs: { DetectorRef: OLD_ID },
      lastModified: 0,
    } as unknown as StackState;
    const sent: Record<string, unknown>[] = [];
    const ssm = {
      create: vi.fn(),
      update: vi.fn(async (_id: string, _pid: string, _t: string, props: Record<string, unknown>) => {
        sent.push(props);
        return { physicalId: '/p/reader', attributes: {} };
      }),
      delete: vi.fn(),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn().mockResolvedValue(undefined),
    };
    const detectorProvider = new CloudWatchAnomalyDetectorProvider();
    const pick = (type: string) =>
      type === 'AWS::CloudWatch::AnomalyDetector' ? detectorProvider : ssm;
    const saveState = vi.fn().mockResolvedValue('etag');
    const engine = new DeployEngine(
      {
        getState: vi.fn().mockResolvedValue({ state, etag: 'e0' }),
        saveState,
        loadRollbackJournal: vi.fn().mockResolvedValue(null),
        purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
        rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
        warmConnections: vi.fn().mockResolvedValue(undefined),
        appendRollbackJournalSegment: vi.fn(),
        popRollbackJournalSegment: vi.fn(),
        deleteRollbackJournal: vi.fn(),
        listStacks: vi.fn().mockResolvedValue([]),
      } as never,
      { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn(), listRetiringExports: vi.fn().mockResolvedValue(undefined) } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([['Detector'], ['Reader']]),
        getDirectDependencies: vi.fn((_g: unknown, id: string) =>
          id === 'Reader' ? ['Detector'] : []
        ),
      } as never,
      new DiffCalculator(),
      {
        getProvider: vi.fn((type: string) => pick(type)),
        getProviderFor: vi.fn((input: { resourceType: string }) => ({
          provider: pick(input.resourceType),
          provisionedBy: 'sdk',
        })),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      { dryRun: false, forceStatefulRecreation: true },
      'us-east-1'
    );
    await engine.deploy('s', {
      Resources: {
        Detector: {
          Type: 'AWS::CloudWatch::AnomalyDetector',
          Properties: { Namespace: 'NS', MetricName: 'm2', Stat: 'Average' },
        },
        Reader: {
          Type: 'AWS::SSM::Parameter',
          Properties: {
            Name: '/p/reader',
            Type: 'String',
            Value: { Ref: 'Detector' },
            Description: { 'Fn::GetAtt': ['Detector', 'Id'] },
          },
        },
      },
      Outputs: { DetectorRef: { Value: { Ref: 'Detector' } } },
    });

    expect(commands).toContain('PutAnomalyDetectorCommand');
    const last = saveState.mock.calls.at(-1)![2] as StackState;
    expect(last.resources['Detector']!.physicalId).toBe('NS:m2:Average');
    expect(last.resources['Detector']!.attributes).toEqual({
      AnomalyDetectorId: NEW_ID,
      Id: NEW_ID,
    });
    expect(sent.at(-1)).toMatchObject({ Value: NEW_ID, Description: NEW_ID });
    expect(last.outputs['DetectorRef']).toBe(NEW_ID);
  });
});
