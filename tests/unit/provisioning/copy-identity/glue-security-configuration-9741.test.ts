import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
const region = vi.hoisted(() => ({ value: 'us-east-1' }));

vi.mock('@aws-sdk/client-glue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-glue')>();
  return {
    ...actual,
    GlueClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve(region.value) },
    })),
  };
});

import {
  CreateSecurityConfigurationCommand,
  EntityNotFoundException,
  GetSecurityConfigurationCommand,
} from '@aws-sdk/client-glue';
import { GlueSecurityConfigurationProvider } from '../../../../src/provisioning/providers/glue-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';

const TYPE = 'AWS::Glue::SecurityConfiguration';
const CREATED = new Date('2026-01-02T03:04:05.678Z');

function sentNames(): string[] {
  return mockSend.mock.calls.map(([command]) => (command as object).constructor.name);
}

describe('Glue security configuration copy identity (#9741)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    region.value = 'us-east-1';
  });

  it('create returns the creation time CreateSecurityConfiguration answered', async () => {
    mockSend.mockResolvedValueOnce({ Name: 'sc-1', CreatedTimestamp: CREATED });
    const result = await new GlueSecurityConfigurationProvider().create('Sc', TYPE, {
      Name: 'sc-1',
      EncryptionConfiguration: {},
    });
    expect(result.copyIdentity).toBe('2026-01-02T03:04:05Z');
    expect(result.attributes).toEqual({});
    expect(sentNames()).toEqual([CreateSecurityConfigurationCommand.name]);
  });

  it('recreatedCopyIdentity reads the same value back', async () => {
    mockSend.mockResolvedValueOnce({
      SecurityConfiguration: { Name: 'sc-1', CreatedTimeStamp: CREATED },
    });
    const live = await new GlueSecurityConfigurationProvider().recreatedCopyIdentity(
      'sc-1',
      TYPE,
      { expectedRegion: 'us-east-1' }
    );
    expect(live).toBe('2026-01-02T03:04:05Z');
    expect(sentNames()).toEqual([GetSecurityConfigurationCommand.name]);
  });

  it('recreatedCopyIdentity answers not-found when the configuration is gone', async () => {
    mockSend.mockRejectedValueOnce(new EntityNotFoundException({ message: 'gone', $metadata: {} }));
    const live = await new GlueSecurityConfigurationProvider().recreatedCopyIdentity(
      'sc-1',
      TYPE,
      { expectedRegion: 'us-east-1' }
    );
    expect(live).toBe(RESOURCE_NOT_FOUND);
  });

  it('recreatedCopyIdentity cannot tell through a client in another region', async () => {
    region.value = 'eu-west-1';
    const live = await new GlueSecurityConfigurationProvider().recreatedCopyIdentity(
      'sc-1',
      TYPE,
      { expectedRegion: 'us-east-1' }
    );
    expect(live).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });
});
