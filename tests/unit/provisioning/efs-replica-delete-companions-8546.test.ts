import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { FileSystemInUse } from '@aws-sdk/client-efs';

/**
 * go-to-k/cdkd#8546: deleting an EFS file system that is a replication
 * SOURCE deletes the replication, then the file system, and leaves the
 * destination file system (another region, or a One Zone copy) billing.
 * CloudFormation leaves it too (measured), so cdkd keeps it, but names it:
 * read BEFORE the delete (`DescribeReplicationConfigurations`; the delete
 * erases the link), warned once the delete succeeded, or once when it failed
 * part-way, since no re-run can read the link again.
 */

const calls = vi.hoisted(() => [] as string[]);
const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockEfsSend = vi.hoisted(() => vi.fn());
const built = vi.hoisted(() => [] as string[]);
const warnSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/ambient-client-defaults.js', () => ({
  ambientClientDefaults: () => ({ credentials: async () => ({ accessKeyId: 'B', secretAccessKey: 'b' }) }),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: {
        region: () => Promise.resolve('us-east-1'),
        credentials: async () => ({ accessKeyId: 'A', secretAccessKey: 'a' }),
      },
    },
  }),
}));

vi.mock('@aws-sdk/client-efs', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  EFSClient: class {
    config: { region: () => Promise<string> };
    constructor(config: { region?: string }) {
      built.push(`efs@${config.region ?? 'ambient'}`);
      this.config = { region: () => Promise.resolve(config.region ?? 'us-east-1') };
    }
    send(cmd: unknown) {
      calls.push((cmd as { constructor: { name: string } }).constructor.name);
      return mockEfsSend(cmd);
    }
  },
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({ child: () => child, debug: vi.fn(), info: vi.fn(), warn: warnSpy, error: vi.fn() }),
  };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { EFSProvider } from '../../../src/provisioning/providers/efs-provider.js';
import { REPLICATION_TEARDOWN_WAIT } from '../../../src/provisioning/providers/efs/file-system.js';

const EFS = 'AWS::EFS::FileSystem';
const SOURCE = 'fs-0123456789abcdef0';
const DEST = 'fs-0fedcba9876543210';

function replication(destRegion = 'us-east-2', source = SOURCE, destId: string | null = DEST) {
  return {
    Replications: [
      {
        SourceFileSystemId: source,
        SourceFileSystemRegion: 'us-east-1',
        Destinations: [{ Status: 'ENABLED', Region: destRegion, ...(destId && { FileSystemId: destId }) }],
      },
    ],
  };
}

const notFound = (name: string) => Object.assign(new Error(name), { name });

/** Cloud Control: DeleteResource succeeds, or fails `failures` times first. */
function cc(failures = 0): void {
  let left = failures;
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    calls.push(name);
    if (name === 'DeleteResourceCommand') {
      if (left > 0) {
        left--;
        return Promise.reject(
          Object.assign(new Error('Handler timed out'), { name: 'HandlerInternalFailureException' })
        );
      }
      return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
    }
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Operation: 'DELETE' } });
    }
    return Promise.resolve({});
  });
}

const replicaWarnings = (): string[] =>
  warnSpy.mock.calls.map((c) => String(c[0])).filter((w) => w.includes(DEST) || w.includes('replication destination'));

describe('Cloud Control delete of an EFS replication source names the destination (#8546)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    calls.length = 0;
    built.length = 0;
    mockEfsSend.mockReset().mockResolvedValue(replication());
    provider = new CloudControlProvider();
    (provider as unknown as { sleep: () => Promise<void> }).sleep = () => Promise.resolve();
  });

  it('reads the replication before the delete and, after it, names the destination with its region and commands', async () => {
    cc();
    await provider.delete('Src', SOURCE, EFS, {
      ReplicationConfiguration: { Destinations: [{ Region: 'us-east-2' }] },
    });
    const read = calls.indexOf('DescribeReplicationConfigurationsCommand');
    expect(read).toBeGreaterThanOrEqual(0);
    expect(read).toBeLessThan(calls.indexOf('DeleteResourceCommand'));
    // The read is in the delete's own region.
    expect(built).toEqual(['efs@us-east-1']);
    const warned = replicaWarnings();
    expect(warned).toHaveLength(1);
    const text = warned[0]!;
    for (const expected of [
      `Deleted Src (${EFS})`,
      `EFS file system ${DEST} in us-east-2`,
      `aws efs delete-file-system --file-system-id ${DEST} --region us-east-2`,
      `aws efs describe-replication-configurations --file-system-id ${DEST} --region us-east-2`,
      'ReplicationNotFound',
      'FileSystemInUse',
      'keeps billing',
    ]) {
      expect(text).toContain(expected);
    }
    // Never the source's region for a destination elsewhere.
    expect(text).not.toContain(`--file-system-id ${DEST} --region us-east-1`);
  });

  it('names a One Zone replica in the source region', async () => {
    mockEfsSend.mockResolvedValue(replication('us-east-1'));
    cc();
    await provider.delete('Oz', SOURCE, EFS, {
      ReplicationConfiguration: { Destinations: [{ Region: 'us-east-1', AvailabilityZoneName: 'us-east-1a' }] },
    });
    expect(replicaWarnings().join('\n')).toContain(
      `aws efs delete-file-system --file-system-id ${DEST} --region us-east-1`
    );
  });

  it("names no destination the template declares by FileSystemId (the user's own file system)", async () => {
    cc();
    await provider.delete('Src', SOURCE, EFS, {
      ReplicationConfiguration: { Destinations: [{ FileSystemId: DEST, Region: 'us-east-2' }] },
    });
    // EFS allows one destination per replication: a declared id is the whole answer.
    expect(calls).not.toContain('DescribeReplicationConfigurationsCommand');
    expect(replicaWarnings()).toEqual([]);
  });

  it('still reads when a declared destination carries no FileSystemId', async () => {
    cc();
    await provider.delete('Src', SOURCE, EFS, {
      ReplicationConfiguration: { Destinations: [{ Region: 'us-east-2' }, { FileSystemId: 'fs-0aaaaaaaaaaaaaaaa' }] },
    });
    expect(calls).toContain('DescribeReplicationConfigurationsCommand');
    expect(replicaWarnings()).toHaveLength(1);
  });

  it('names nothing for a file system in no replication, or only a destination', async () => {
    mockEfsSend.mockRejectedValueOnce(notFound('ReplicationNotFound'));
    cc();
    await provider.delete('A', SOURCE, EFS, {});
    mockEfsSend.mockResolvedValueOnce(replication('us-east-2', 'fs-0aaaaaaaaaaaaaaaa'));
    await provider.delete('B', SOURCE, EFS, {});
    expect(replicaWarnings()).toEqual([]);
    expect(calls.filter((c) => c === 'DeleteResourceCommand')).toHaveLength(2);
  });

  it('a destination without an id yet is named as not identified, with how to find it', async () => {
    mockEfsSend.mockResolvedValue(replication('us-east-2', SOURCE, null));
    cc();
    await provider.delete('Src', SOURCE, EFS, {});
    const text = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain('not identified: the replication destination in us-east-2');
    expect(text).toContain('aws efs describe-file-systems --region us-east-2');
  });

  it('a failed attempt warns once, naming the destination; its successful retry points at that list', async () => {
    cc(1);
    await expect(provider.delete('Src', SOURCE, EFS, {})).rejects.toThrow();
    let warned = replicaWarnings();
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('An attempt to delete Src');
    expect(warned[0]).toContain(`aws efs delete-file-system --file-system-id ${DEST} --region us-east-2`);
    // The retry (the engine's withRetry) finds the replication gone: it reuses
    // the first read, and its success says the destination is left.
    mockEfsSend.mockRejectedValue(notFound('ReplicationNotFound'));
    await provider.delete('Src', SOURCE, EFS, {});
    // Named once: the success says the delete is done and points at the list.
    expect(replicaWarnings()).toHaveLength(1);
    const success = warnSpy.mock.calls.map((c) => String(c[0])).filter((w) => w.includes('on a retry'));
    expect(success).toHaveLength(1);
    expect(success[0]).toContain(`Deleted Src (${EFS}) on a retry`);
    expect(success[0]).toContain('as named in the warning of the failed attempt above');
    warned = replicaWarnings();
    expect(calls.filter((c) => c === 'DescribeReplicationConfigurationsCommand')).toHaveLength(1);
  });

  it('a failed attempt that printed nothing leaves the success to name the survivors in full', async () => {
    const { reportFailedDeleteCompanions } = await import(
      '../../../src/provisioning/cloud-control/delete-companions.js'
    );
    const logger = { debug: vi.fn(), warn: vi.fn() };
    const empty = {
      kind: 'identified' as const,
      region: 'us-east-1',
      captured: { survivors: () => Promise.reject(new Error('unreadable')), billing: 'x' },
    };
    await expect(reportFailedDeleteCompanions(empty, EFS, 'Src', logger, 'throttled')).resolves.toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();
    const named = {
      kind: 'identified' as const,
      region: 'us-east-1',
      captured: { survivors: () => Promise.resolve([{ what: 'w', commands: [] }]), billing: 'x' },
    };
    await expect(reportFailedDeleteCompanions(named, EFS, 'Src', logger, 'throttled')).resolves.toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('a delete failing twice still warns only once', async () => {
    cc(2);
    await expect(provider.delete('Src', SOURCE, EFS, {})).rejects.toThrow();
    await expect(provider.delete('Src', SOURCE, EFS, {})).rejects.toThrow();
    expect(replicaWarnings()).toHaveLength(1);
  });

  it("the delete's masker gates every command it prints (a refused value withholds the command)", async () => {
    cc();
    await provider.delete('Src', SOURCE, EFS, {}, {
      maskSecrets: (t: string) => t.split(DEST).join('***'),
    } as never);
    const text = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain('[command withheld');
    expect(text).not.toContain(`delete-file-system --file-system-id ${DEST}`);
  });

  it('a failed pre-delete read never blocks the delete and says how to find the destination', async () => {
    mockEfsSend.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
    cc();
    await provider.delete('Src', SOURCE, EFS, {});
    expect(calls).toContain('DeleteResourceCommand');
    const text = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain('cannot name what the delete leaves');
    expect(text).toContain('aws efs describe-file-systems --region us-east-1');
  });
});

describe('SDK delete of an EFS file system that deletes its replication names the destination (#8546)', () => {
  const saved = { ...REPLICATION_TEARDOWN_WAIT };
  const inReplication = (): FileSystemInUse =>
    new FileSystemInUse({
      $metadata: {},
      message: `You cannot delete file system '${SOURCE}' because it is in a replication. You must first delete the replication configuration for the file system before attempting to delete it.`,
      ErrorCode: 'FileSystemInUse',
    });

  beforeEach(() => {
    vi.clearAllMocks();
    calls.length = 0;
    REPLICATION_TEARDOWN_WAIT.intervalMs = 0;
    REPLICATION_TEARDOWN_WAIT.attempts = 2;
  });
  afterEach(() => {
    Object.assign(REPLICATION_TEARDOWN_WAIT, saved);
  });

  function efs(deleteRefusals: number): void {
    let left = deleteRefusals;
    mockEfsSend.mockReset().mockImplementation((cmd: { constructor: { name: string } }) => {
      switch (cmd.constructor.name) {
        case 'DeleteFileSystemCommand':
          if (left > 0) {
            left--;
            return Promise.reject(inReplication());
          }
          return Promise.resolve({});
        case 'DescribeReplicationConfigurationsCommand':
          return Promise.resolve(replication());
        default:
          return Promise.resolve({});
      }
    });
  }

  it('warns naming the destination once the file system is deleted', async () => {
    efs(1);
    await new EFSProvider().delete('Src', SOURCE, EFS, {});
    expect(calls).toContain('DeleteReplicationConfigurationCommand');
    const warned = replicaWarnings();
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('after deleting its replication configuration');
    expect(warned[0]).toContain(`aws efs delete-file-system --file-system-id ${DEST} --region us-east-2`);
    expect(warned[0]).toContain('ReplicationNotFound');
  });

  it('warns too when the teardown wait runs out, since the replication is already gone', async () => {
    efs(10);
    await expect(new EFSProvider().delete('Src', SOURCE, EFS, {})).rejects.toThrow();
    const warned = replicaWarnings();
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('did not finish');
    expect(warned[0]).toContain(DEST);
  });

  it('a Ctrl-C during the teardown wait still names the destination, since the replication is gone', async () => {
    efs(10);
    REPLICATION_TEARDOWN_WAIT.intervalMs = 5_000;
    const { InterruptedWaitError } = await import('../../../src/provisioning/interrupt-watch.js');
    const watch = await import('../../../src/provisioning/interrupt-watch.js');
    const spy = vi.spyOn(watch, 'startInterruptWatch').mockReturnValue({
      isInterrupted: () => true,
      onInterrupted: () => new InterruptedWaitError('EFS teardown'),
      dispose: () => {},
    } as never);
    try {
      await expect(new EFSProvider().delete('Src', SOURCE, EFS, {})).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    const warned = replicaWarnings();
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain(`aws efs delete-file-system --file-system-id ${DEST} --region us-east-2`);
  });

  it('never says EFS created a destination set up outside the template, and its gated commands too', async () => {
    efs(1);
    await new EFSProvider().delete('Src', SOURCE, EFS, {}, {
      maskSecrets: (t: string) => t.split(DEST).join('***'),
    } as never);
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('If EFS created it for this replication');
    expect(warned).toContain('[command withheld');
    expect(warned).not.toContain(`delete-file-system --file-system-id ${DEST}`);
  });

  it('a warning that cannot be built never fails a finished delete', async () => {
    efs(1);
    warnSpy.mockImplementationOnce(() => {
      throw new Error('the sink failed');
    });
    await expect(new EFSProvider().delete('Src', SOURCE, EFS, {})).resolves.toBeUndefined();
    expect(calls.filter((c) => c === 'DeleteFileSystemCommand')).toHaveLength(2);
  });

  it('says nothing for an ordinary delete with no replication', async () => {
    efs(0);
    await new EFSProvider().delete('Src', SOURCE, EFS, {});
    expect(calls).not.toContain('DescribeReplicationConfigurationsCommand');
    expect(replicaWarnings()).toEqual([]);
  });
});
