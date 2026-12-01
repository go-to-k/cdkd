/**
 * go-to-k/cdkd#7514 -- a Cloud Control-routed `AWS::Athena::WorkGroup` whose
 * record declares `RecursiveDeleteOption: true` is deleted with Athena
 * `DeleteWorkGroup` carrying that option: Cloud Control `DeleteResource`
 * sends the identifier alone, so the handler deleted non-recursively and a
 * used workgroup failed `WorkGroup ... is not empty`.
 *
 * Every case asserts the ROUTE (which client got which call) as well as the
 * outcome; the negative controls keep a record without the option on Cloud
 * Control with no Athena call at all.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockAthenaSend = vi.fn();
const athenaClientConfigs: Array<Record<string, unknown>> = [];
const athenaClientDestroys: Array<ReturnType<typeof vi.fn>> = [];
let ccRegion: string | (() => Promise<string>) = 'us-east-1';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: {
        region: () => (typeof ccRegion === 'function' ? ccRegion() : Promise.resolve(ccRegion)),
      },
    },
  }),
}));

vi.mock('@aws-sdk/client-athena', () => ({
  AthenaClient: class {
    constructor(config: Record<string, unknown>) {
      athenaClientConfigs.push(config);
      athenaClientDestroys.push(this.destroy);
    }
    send = mockAthenaSend;
    destroy = vi.fn();
  },
  DeleteWorkGroupCommand: class DeleteWorkGroupCommand {
    constructor(readonly input: unknown) {}
  },
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

const WG = 'MyStackWgRec';
const TYPE = 'AWS::Athena::WorkGroup';

const callsOf = (send: ReturnType<typeof vi.fn>, cmdName: string) =>
  send.mock.calls.filter((c) => c[0]?.constructor?.name === cmdName);

function awsError(name: string, message: string): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}

describe('CloudControlProvider.delete: Athena WorkGroup RecursiveDeleteOption (#7514)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    athenaClientConfigs.length = 0;
    athenaClientDestroys.length = 0;
    ccRegion = 'us-east-1';
    mockAthenaSend.mockResolvedValue({});
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'DeleteResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-1' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS' } });
      }
      return Promise.resolve({});
    });
    provider = new CloudControlProvider();
    (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = vi.fn(() =>
      Promise.resolve()
    );
  });

  it.each([
    ['boolean true', true],
    ['string "true" (a template parameter)', 'true'],
    ['string "TRUE"', 'TRUE'],
  ])(
    'a record declaring %s sends DeleteWorkGroup with RecursiveDeleteOption, never DeleteResource',
    async (_label, value) => {
      const result = await provider.delete(
        'WgRec',
        WG,
        TYPE,
        { Name: WG, RecursiveDeleteOption: value },
        { expectedRegion: 'us-east-1' }
      );

      expect(result).toBeUndefined();
      const deletes = callsOf(mockAthenaSend, 'DeleteWorkGroupCommand');
      expect(deletes).toHaveLength(1);
      expect(deletes[0]![0].input).toEqual({ WorkGroup: WG, RecursiveDeleteOption: true });
      expect(athenaClientDestroys[0]).toHaveBeenCalledTimes(1);
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
    }
  );

  it('pins the Athena client to the Cloud Control client region', async () => {
    ccRegion = 'eu-west-1';
    await provider.delete(
      'WgRec',
      WG,
      TYPE,
      { Name: WG, RecursiveDeleteOption: true },
      { expectedRegion: 'eu-west-1' }
    );
    expect(athenaClientConfigs).toHaveLength(1);
    expect(athenaClientConfigs[0]!['region']).toBe('eu-west-1');
  });

  it.each([
    ['absent', { Name: WG }],
    ['false', { Name: WG, RecursiveDeleteOption: false }],
    ['"false"', { Name: WG, RecursiveDeleteOption: 'false' }],
    ['no properties at all', undefined],
  ])('a record with the option %s keeps the Cloud Control delete and makes no Athena call', async (_l, props) => {
    await provider.delete('WgKeep', WG, TYPE, props, { expectedRegion: 'us-east-1' });
    expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(1);
    expect(mockAthenaSend).not.toHaveBeenCalled();
    expect(athenaClientConfigs).toHaveLength(0);
  });

  it('an Athena refusal fails the delete (the record is kept), wrapped as a ProvisioningError', async () => {
    mockAthenaSend.mockRejectedValue(
      awsError('AccessDeniedException', 'User is not authorized to perform: athena:DeleteWorkGroup')
    );
    await expect(
      provider.delete(
        'WgRec',
        WG,
        TYPE,
        { Name: WG, RecursiveDeleteOption: true },
        { expectedRegion: 'us-east-1' }
      )
    ).rejects.toBeInstanceOf(ProvisioningError);
    expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
    // The one-shot client is released on the failure path too.
    expect(athenaClientDestroys).toHaveLength(1);
    expect(athenaClientDestroys[0]).toHaveBeenCalledTimes(1);
  });

  it('a region mismatch is refused before any Athena call', async () => {
    ccRegion = 'us-west-2';
    await expect(
      provider.delete(
        'WgRec',
        WG,
        TYPE,
        { Name: WG, RecursiveDeleteOption: true },
        { expectedRegion: 'us-east-1' }
      )
    ).rejects.toThrow();
    expect(mockAthenaSend).not.toHaveBeenCalled();
  });

  it('an unresolvable Cloud Control region is refused, non-retryable, before any Athena call', async () => {
    ccRegion = () => Promise.reject(new Error('Region is missing'));
    let caught: unknown;
    try {
      // No expectedRegion: the pre-flight is a no-op, so the direct delete's
      // own region resolution is what refuses.
      await provider.delete('WgRec', WG, TYPE, { Name: WG, RecursiveDeleteOption: true });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProvisioningError);
    expect(isMarkedNonRetryable(caught)).toBe(true);
    expect(mockAthenaSend).not.toHaveBeenCalled();
  });
});
