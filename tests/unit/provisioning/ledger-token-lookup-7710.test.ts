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

const cfSend = vi.hoisted(() => vi.fn());
const efsSend = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudFront: { send: cfSend } }),
}));
vi.mock('@aws-sdk/client-efs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-efs')>()),
  EFSClient: vi.fn(() => ({ send: efsSend })),
}));

import { CloudFrontOAIProvider } from '../../../src/provisioning/providers/cloudfront-oai-provider.js';
import { EFSProvider } from '../../../src/provisioning/providers/efs-provider.js';

const OAI = 'AWS::CloudFront::CloudFrontOriginAccessIdentity';
const EFS = 'AWS::EFS::FileSystem';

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
