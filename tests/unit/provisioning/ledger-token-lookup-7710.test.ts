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
import { DescribeFileSystemsCommand as DescribeFsxCommand } from '@aws-sdk/client-fsx';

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
              { FileSystemId: 'fs-old', Lifecycle: 'AVAILABLE', CreationTime: at(-10) },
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
      'fs-skew',
      'fs-new',
      'fs-undated',
    ]);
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
});
