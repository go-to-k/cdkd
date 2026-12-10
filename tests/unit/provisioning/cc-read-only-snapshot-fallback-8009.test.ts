import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#8009: when `cloudformation:DescribeType` fails (a missing grant,
// a throttle that outlasts its retries), the read-only lookup answered
// `undefined` and the Cloud Control update read it as "no read-only path"
// (`?? []`). A whole-object op then dropped a nested read-only member AWS holds
// (#6553, #6561: an Athena workgroup's `EngineVersion.EffectiveEngineVersion`),
// and Cloud Control refused the update a live lookup lets through. A failed
// lookup now answers from the committed every-type snapshot.

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockCloudFormationSend = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { describeTypeRetryDelays } from '../../../src/provisioning/describe-type.js';

const ENGINE = { SelectedEngineVersion: 'AUTO', EffectiveEngineVersion: 'Athena engine version 3' };

const accessDenied = (): Error =>
  Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
    name: 'AccessDeniedException',
    $metadata: { httpStatusCode: 403 },
  });
const throttled = (): Error => Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });

describe('CloudControlProvider update under a failed DescribeType lookup (go-to-k/cdkd#8009)', () => {
  let provider: CloudControlProvider;
  let liveModel: Record<string, unknown>;

  function configurationOps(path: string): unknown[] {
    return mockCloudControlSend.mock.calls
      .map((c) => c[0] as { constructor: { name: string }; input: { PatchDocument?: string } })
      .filter((cmd) => cmd.constructor.name === 'UpdateResourceCommand')
      .flatMap((cmd) => JSON.parse(cmd.input.PatchDocument!) as Array<{ path: string }>)
      .filter((patchOp) => patchOp.path === path);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearReadOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    describeTypeRetryDelays.sleep = async () => {};
    liveModel = {
      Name: 'wg',
      CreationTime: '2026-11-18T00:00:00Z',
      WorkGroupConfiguration: {
        EnforceWorkGroupConfiguration: true,
        BytesScannedCutoffPerQuery: 10000000,
        ResultConfiguration: { OutputLocation: 's3://b/results/' },
        EngineVersion: ENGINE,
      },
    };
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'UpdateResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'wg' } });
      }
      if (name === 'GetResourceCommand') {
        return Promise.resolve({
          ResourceDescription: { Identifier: 'wg', Properties: JSON.stringify(liveModel) },
        });
      }
      return Promise.resolve({});
    });
    provider = new CloudControlProvider();
  });

  afterEach(() => {
    delete describeTypeRetryDelays.sleep;
  });

  const PREVIOUS = {
    Name: 'wg',
    WorkGroupConfiguration: {
      EnforceWorkGroupConfiguration: true,
      BytesScannedCutoffPerQuery: 10000000,
      ResultConfiguration: { OutputLocation: 's3://b/results/' },
    },
  };
  const DESIRED_CONFIGURATION = {
    EnforceWorkGroupConfiguration: false,
    BytesScannedCutoffPerQuery: 20000000,
    ResultConfiguration: { OutputLocation: 's3://b/results-v2/' },
  };

  it.each([
    ['a missing grant', accessDenied],
    ['an exhausted throttle', throttled],
  ])('carries the live nested read-only member from the snapshot on %s', async (_label, error) => {
    mockCloudFormationSend.mockRejectedValue(error());

    await provider.update(
      'Wg',
      'wg',
      'AWS::Athena::WorkGroup',
      { ...PREVIOUS, WorkGroupConfiguration: DESIRED_CONFIGURATION },
      PREVIOUS
    );

    const ops = configurationOps('/WorkGroupConfiguration') as Array<{ value: unknown }>;
    expect(ops).toHaveLength(1);
    expect(ops[0]!.value).toEqual({ ...DESIRED_CONFIGURATION, EngineVersion: ENGINE });
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('Could not resolve the read-only properties')
    );
  });

  it('warns, naming the cause, when the snapshot lacks the type too', async () => {
    // The read-only lookup (started first, by the attribute narrowing) is
    // refused; the write-only one, a separate call, succeeds — else the
    // update would be refused before the carry (#7253).
    mockCloudFormationSend.mockRejectedValueOnce(accessDenied());
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({ readOnlyProperties: ['/properties/Config/Id'] }),
    });

    await provider.update(
      'Thing',
      'wg',
      'AWS::NotInTheRegistry::Thing',
      { Config: { A: 2 } },
      { Config: { A: 1 } }
    );

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Could not resolve the read-only properties of AWS::NotInTheRegistry::Thing'
      )
    );
  });
});
