import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
const region = vi.hoisted(() => ({ value: 'us-east-1' }));

vi.mock('../../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    eventBridge: { send: mockSend, config: { region: () => Promise.resolve(region.value) } },
  }),
}));

import {
  CreateArchiveCommand,
  DescribeArchiveCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-eventbridge';
import { EventBridgeArchiveProvider } from '../../../../src/provisioning/providers/eventbridge-archive-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';

const TYPE = 'AWS::Events::Archive';
const ARN = 'arn:aws:events:us-east-1:123456789012:archive/arch-1';
const CREATED = new Date('2026-01-02T03:04:05.678Z');

function sentNames(): string[] {
  return mockSend.mock.calls.map(([command]) => (command as object).constructor.name);
}

describe('EventBridge archive copy identity (#9741)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    region.value = 'us-east-1';
  });

  it('create returns the creation time CreateArchive answered, with no added call', async () => {
    mockSend.mockResolvedValueOnce({ ArchiveArn: ARN, State: 'ENABLED', CreationTime: CREATED });
    const result = await new EventBridgeArchiveProvider().create('Arch', TYPE, {
      ArchiveName: 'arch-1',
      SourceArn: 'arn:aws:events:us-east-1:123456789012:event-bus/default',
    });
    expect(result.copyIdentity).toBe('2026-01-02T03:04:05Z');
    expect(result.attributes).toEqual({ Arn: ARN });
    expect(sentNames()).toEqual([CreateArchiveCommand.name]);
  });

  it('recreatedCopyIdentity reads the same value back', async () => {
    mockSend.mockResolvedValueOnce({ ArchiveName: 'arch-1', CreationTime: CREATED });
    const live = await new EventBridgeArchiveProvider().recreatedCopyIdentity('arch-1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBe('2026-01-02T03:04:05Z');
    expect(sentNames()).toEqual([DescribeArchiveCommand.name]);
  });

  it('recreatedCopyIdentity answers not-found when the archive is gone', async () => {
    mockSend.mockRejectedValueOnce(
      new ResourceNotFoundException({ message: 'gone', $metadata: {} })
    );
    const live = await new EventBridgeArchiveProvider().recreatedCopyIdentity('arch-1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBe(RESOURCE_NOT_FOUND);
  });

  it('recreatedCopyIdentity cannot tell through a client in another region', async () => {
    region.value = 'eu-west-1';
    const live = await new EventBridgeArchiveProvider().recreatedCopyIdentity('arch-1', TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });
});
