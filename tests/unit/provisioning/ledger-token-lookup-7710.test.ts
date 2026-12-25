/**
 * go-to-k/cdkd#7710: the providers' lookups of a resource by the create token
 * the stack's ledger recorded. `cdkd destroy` deletes what they find, and
 * keeps the record when one throws, so a failure must throw, never answer
 * "none".
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  GetCloudFrontOriginAccessIdentityConfigCommand,
  ListCloudFrontOriginAccessIdentitiesCommand,
  NoSuchCloudFrontOriginAccessIdentity,
} from '@aws-sdk/client-cloudfront';
import { DescribeFileSystemsCommand } from '@aws-sdk/client-efs';
import { DescribeFileSystemsCommand as DescribeFsxCommand, FileSystemNotFound } from '@aws-sdk/client-fsx';
import { recordServerClockForTests } from '../../../src/provisioning/providers/server-clock.js';

const cfSend = vi.hoisted(() => vi.fn());
const efsSend = vi.hoisted(() => vi.fn());
const fsxSend = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudFront: { send: cfSend } }),
}));
vi.mock('@aws-sdk/client-efs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-efs')>()),
  EFSClient: vi.fn(() => ({ send: efsSend })),
}));

vi.mock('@aws-sdk/client-fsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-fsx')>()),
  FSxClient: vi.fn(() => ({ send: fsxSend })),
}));

import { CloudFrontOAIProvider } from '../../../src/provisioning/providers/cloudfront-oai-provider.js';
import { EFSProvider } from '../../../src/provisioning/providers/efs-provider.js';
import { FSxFileSystemProvider } from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import {
  CreateTokenLedger,
  LEDGER_TOKEN_RESOURCE_TYPES,
  withCreateTokenLedger,
} from '../../../src/provisioning/providers/create-token-ledger.js';
import { withStackScope } from '../../../src/provisioning/resource-name.js';
import type { CreateTokenLedgerDoc } from '../../../src/state/create-token-ledger.js';

const OAI = 'AWS::CloudFront::CloudFrontOriginAccessIdentity';
const EFS = 'AWS::EFS::FileSystem';
const FSX = 'AWS::FSx::FileSystem';

describe('CloudFrontOAIProvider.findByCreateToken', () => {
  /** Two pages; each identity's config holds `ref-<id>`. */
  function account(): void {
    cfSend.mockImplementation(async (command: unknown) => {
      if (command instanceof ListCloudFrontOriginAccessIdentitiesCommand) {
        return command.input.Marker === undefined
          ? {
              CloudFrontOriginAccessIdentityList: {
                Items: [{ Id: 'E1' }, { Id: 'E2' }],
                IsTruncated: true,
                NextMarker: 'm2',
              },
            }
          : { CloudFrontOriginAccessIdentityList: { Items: [{ Id: 'E3' }], IsTruncated: false } };
      }
      if (command instanceof GetCloudFrontOriginAccessIdentityConfigCommand) {
        return {
          CloudFrontOriginAccessIdentityConfig: { CallerReference: `ref-${command.input.Id}` },
        };
      }
      throw new Error('unexpected command');
    });
  }

  it('pages the listing and matches each config CallerReference', async () => {
    account();
    expect(await new CloudFrontOAIProvider().findByCreateToken(OAI, 'ref-E3')).toEqual(['E3']);
    expect(await new CloudFrontOAIProvider().findByCreateToken(OAI, 'ref-none')).toEqual([]);
  });

  it('skips an identity deleted between the listing and its config read', async () => {
    account();
    const listed = cfSend.getMockImplementation()!;
    cfSend.mockImplementation(async (command: unknown) => {
      if (
        command instanceof GetCloudFrontOriginAccessIdentityConfigCommand &&
        command.input.Id === 'E1'
      ) {
        throw new NoSuchCloudFrontOriginAccessIdentity({ message: 'gone', $metadata: {} });
      }
      return listed(command);
    });
    expect(await new CloudFrontOAIProvider().findByCreateToken(OAI, 'ref-E2')).toEqual(['E2']);
  });

  it('throws when a page or a config read fails', async () => {
    cfSend.mockImplementation(async () => {
      throw new Error('AccessDenied');
    });
    await expect(new CloudFrontOAIProvider().findByCreateToken(OAI, 'ref-E1')).rejects.toThrow(
      'AccessDenied'
    );
  });
});

describe('EFSProvider.findByCreateToken', () => {
  it('names the holder of the CreationToken, skipping one on its way out', async () => {
    efsSend.mockImplementation(async (command: unknown) => {
      expect(command).toBeInstanceOf(DescribeFileSystemsCommand);
      expect((command as DescribeFileSystemsCommand).input).toEqual({ CreationToken: 'tok' });
      return {
        FileSystems: [
          { FileSystemId: 'fs-old', LifeCycleState: 'deleting' },
          { FileSystemId: 'fs-1', LifeCycleState: 'creating' },
        ],
      };
    });
    expect(await new EFSProvider().findByCreateToken(EFS, 'tok')).toEqual(['fs-1']);
  });

  it('throws when the lookup fails, and for a type that takes no token', async () => {
    efsSend.mockImplementation(async () => {
      throw new Error('Throttling');
    });
    await expect(new EFSProvider().findByCreateToken(EFS, 'tok')).rejects.toThrow('Throttling');
    await expect(
      new EFSProvider().findByCreateToken('AWS::EFS::MountTarget', 'tok')
    ).rejects.toThrow('takes no create token');
  });
});

describe('FSxFileSystemProvider.findCreatedSince', () => {
  const SENT_AT = Date.parse('2026-01-01T12:00:00Z');
  const at = (minutes: number) => new Date(SENT_AT + minutes * 60_000);

  it('pages, and names every live file system the create may have made', async () => {
    fsxSend.mockImplementation(async (command: DescribeFsxCommand) => {
      expect(command).toBeInstanceOf(DescribeFsxCommand);
      return command.input.NextToken === undefined
        ? {
            FileSystems: [
              { FileSystemId: 'fs-old', Lifecycle: 'AVAILABLE', CreationTime: at(-24 * 60 - 10) },
              { FileSystemId: 'fs-before', Lifecycle: 'AVAILABLE', CreationTime: at(-24 * 60 + 10) },
              { FileSystemId: 'fs-skew', Lifecycle: 'AVAILABLE', CreationTime: at(-4) },
              { FileSystemId: 'fs-going', Lifecycle: 'DELETING', CreationTime: at(1) },
            ],
            NextToken: 'p2',
          }
        : {
            FileSystems: [
              { FileSystemId: 'fs-new', Lifecycle: 'CREATING', CreationTime: at(1) },
              { FileSystemId: 'fs-undated', Lifecycle: 'AVAILABLE' },
            ],
          };
    });
    expect(await new FSxFileSystemProvider().findCreatedSince(FSX, SENT_AT)).toEqual([
      { id: 'fs-before', afterSend: false },
      { id: 'fs-skew', afterSend: true },
      { id: 'fs-new', afterSend: true },
      { id: 'fs-undated', afterSend: false },
    ]);
  });

  it.each([
    // AWS's clock runs ahead of this machine's: the create's own reading moves later.
    [60, 30, false],
    [60, 61, true],
    // It runs behind: the reading moves earlier, and so does the bound of the proof.
    [-60, -59, true],
    [-60, -61, false],
  ])('judges its own create on AWS\'s clock: skew %i min, created at %i min', async (skew, created, own) => {
    fsxSend.mockImplementation(async (command: DescribeFsxCommand) => {
      const now = Date.now();
      recordServerClockForTests(command, {
        sentAtMs: now,
        receivedAtMs: now,
        serverDateMs: now + skew * 60_000,
      });
      return {
        FileSystems: [
          { FileSystemId: 'fs-1', Lifecycle: 'AVAILABLE', CreationTime: at(created) },
          { FileSystemId: 'fs-edge', Lifecycle: 'AVAILABLE', CreationTime: at(Math.min(skew, 0) - 24 * 60 + 1) },
          { FileSystemId: 'fs-out', Lifecycle: 'AVAILABLE', CreationTime: at(Math.min(skew, 0) - 24 * 60 - 10) },
        ],
      };
    });
    expect(await new FSxFileSystemProvider().findCreatedSince(FSX, SENT_AT)).toEqual([
      { id: 'fs-1', afterSend: own },
      { id: 'fs-edge', afterSend: false },
    ]);
  });

  it('a file system this stack made exists until FSx is deleting it', async () => {
    const provider = new FSxFileSystemProvider();
    for (const [lifecycle, exists] of [
      ['AVAILABLE', true],
      ['FAILED', true],
      ['DELETING', false],
    ] as const) {
      fsxSend.mockResolvedValue({ FileSystems: [{ FileSystemId: 'fs-1', Lifecycle: lifecycle }] });
      expect(await provider.createdResourceExists(FSX, 'fs-1')).toBe(exists);
    }
    fsxSend.mockRejectedValue(new FileSystemNotFound({ message: 'gone', $metadata: {} }));
    expect(await provider.createdResourceExists(FSX, 'fs-1')).toBe(false);
    fsxSend.mockRejectedValue(new Error('Throttling'));
    await expect(provider.createdResourceExists(FSX, 'fs-1')).rejects.toThrow('Throttling');
  });

  it('throws when the listing fails, and for a type that takes no token', async () => {
    fsxSend.mockRejectedValue(new Error('Throttling'));
    await expect(new FSxFileSystemProvider().findCreatedSince(FSX, SENT_AT)).rejects.toThrow(
      'Throttling'
    );
    await expect(
      new FSxFileSystemProvider().findCreatedSince('AWS::FSx::Volume', SENT_AT)
    ).rejects.toThrow('takes no create token');
  });
});

describe('every token type records its resource type before its create is sent', () => {
  const creates: Record<string, () => Promise<unknown>> = {
    [EFS]: () => new EFSProvider().create('Res', EFS, {}),
    [OAI]: () =>
      new CloudFrontOAIProvider().create('Res', OAI, {
        CloudFrontOriginAccessIdentityConfig: { Comment: 'c' },
      }),
    [FSX]: () =>
      new FSxFileSystemProvider().create('Res', FSX, {
        FileSystemType: 'LUSTRE',
        SubnetIds: ['subnet-1'],
      }),
  };

  it.each([...LEDGER_TOKEN_RESOURCE_TYPES])('%s', async (type) => {
    let doc: CreateTokenLedgerDoc | undefined;
    const ledger = new CreateTokenLedger({
      load: async () => null,
      save: async (next) => {
        doc = structuredClone(next);
      },
    });
    for (const send of [efsSend, cfSend, fsxSend]) {
      send.mockRejectedValue(Object.assign(new Error('refused'), { name: 'AccessDenied' }));
    }
    const scope = { stackName: 'S', stackInstanceId: undefined, nameGenerations: new Map() };
    await expect(
      withStackScope(scope, () => withCreateTokenLedger(ledger, () => creates[type]!()))
    ).rejects.toThrow();
    expect(doc?.sent['Res']?.resourceType).toBe(type);
  });

  const scope = { stackName: 'S', stackInstanceId: undefined, nameGenerations: new Map() };
  const awsError = (name: string, httpStatusCode: number | undefined, attempts = 1): Error =>
    Object.assign(new Error(name), {
      name,
      $metadata: { ...(httpStatusCode !== undefined && { httpStatusCode }), attempts },
    });
  /** Sends once per error, in runs: each inner list is one run of the ledger. */
  const runs = async (type: string, errors: Error[][]): Promise<CreateTokenLedgerDoc | null> => {
    let doc: CreateTokenLedgerDoc | null = null;
    for (const run of errors) {
      const ledger = new CreateTokenLedger({
        load: async () => structuredClone(doc),
        save: async (next) => {
          doc = structuredClone(next);
        },
      });
      for (const error of run) {
        for (const send of [efsSend, cfSend, fsxSend]) {
          send.mockImplementation(async (command: { constructor: { name: string } }) => {
            if (command.constructor.name.startsWith('Create')) throw error;
            return { FileSystems: [] };
          });
        }
        await expect(
          withStackScope(scope, () => withCreateTokenLedger(ledger, () => creates[type]!()))
        ).rejects.toThrow();
      }
      await ledger.saveOutcomes();
    }
    return doc;
  };
  const refusal = awsError('BadRequest', 400);
  const lost = awsError('InternalServerError', 500);

  describe.each([...LEDGER_TOKEN_RESOURCE_TYPES])('a create of %s that AWS refused', (type) => {
    it.each([
      ['refused', [[refusal]], false],
      ['refused twice', [[refusal, refusal]], false],
      ['denied', [[awsError('AccessDeniedException', 403)]], false],
      ['refused in each of two runs', [[refusal], [refusal]], false],
      ['its outcome lost', [[lost]], true],
      ['the outcome of an earlier send lost', [[lost, refusal]], true],
      ['the outcome of an earlier run lost', [[lost], [refusal]], true],
      ['refused, then its outcome lost', [[refusal, lost]], true],
      ['refused after a retry inside the SDK', [[awsError('BadRequest', 400, 2)]], true],
      ['throttled', [[awsError('ThrottlingException', 429)]], true],
      ['throttled as a 400', [[awsError('ThrottlingException', 400)]], true],
      ['a request timeout of no known kind', [[awsError('Odd', 408)]], true],
      ['too many requests of no known kind', [[awsError('Odd', 429)]], true],
      ['a server error of no known kind', [[awsError('NotImplemented', 501)]], true],
      ['no answer', [[awsError('TimeoutError', undefined)]], true],
      ['the token already used with other values', [[awsError('IncompatibleParameterError', 400)]], true],
      ['the token already used by an identity', [[awsError('CloudFrontOriginAccessIdentityAlreadyExists', 409)]], true],
    ] as Array<[string, Error[][], boolean]>)('%s', async (_name, errors, kept) => {
      const doc = await runs(type, errors);
      expect(doc?.sent['Res'] !== undefined).toBe(kept);
    });
  });

  it('a refused create from an FSx backup leaves none either', async () => {
    fsxSend.mockRejectedValue(refusal);
    const ledger = new CreateTokenLedger({ load: async () => null, save: async () => undefined });
    await expect(
      withStackScope(scope, () =>
        withCreateTokenLedger(ledger, () =>
          new FSxFileSystemProvider().create('Res', FSX, { BackupId: 'backup-1', SubnetIds: ['s'] })
        )
      )
    ).rejects.toThrow();
    expect(Object.keys(await ledger.sentEntries())).toEqual(['Res']);
    await ledger.saveOutcomes();
    expect(await ledger.sentEntries()).toEqual({});
  });

  it.each([...LEDGER_TOKEN_RESOURCE_TYPES])('and what the create of %s returned, though it then fails', async (type) => {
    const ledger = new CreateTokenLedger({ load: async () => null, save: async () => undefined });
    let created = false;
    for (const send of [efsSend, cfSend, fsxSend]) {
      send.mockImplementation(async (command: { constructor: { name: string } }) => {
        if (command.constructor.name.startsWith('Create')) {
          created = true;
          const fs = { FileSystemId: 'made', CreationTime: new Date(Date.now() + 1000) };
          return {
            ...fs,
            FileSystem: fs,
            CloudFrontOriginAccessIdentity: { Id: 'made', S3CanonicalUserId: 'u' },
          };
        }
        if (!created) return { FileSystems: [] };
        throw Object.assign(new Error('refused'), { name: 'AccessDenied' });
      });
    }
    await withStackScope(scope, () => withCreateTokenLedger(ledger, () => creates[type]!())).catch(
      () => undefined
    );
    expect(created).toBe(true);
    expect((await ledger.sentEntries())['Res']?.createdId).toBe('made');
  });
});
