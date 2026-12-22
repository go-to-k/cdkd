/**
 * The shared client is looked up at send time so suites can swap doubles. Import nothing from
 * `src/` at load: a hoisted mock factory imports this module.
 */
import { vi } from 'vite-plus/test';

interface SharedS3 {
  send: (...args: unknown[]) => unknown;
}

export function forwardedS3Client(): { S3Client: unknown } {
  return {
    S3Client: vi.fn((cfg?: { region?: string }) => ({
      config: { region: () => Promise.resolve(cfg?.region) },
      send: async (...args: unknown[]) => {
        const { getAwsClients } = await import('../../../src/utils/aws-clients.js');
        return (getAwsClients().s3 as unknown as SharedS3).send(...args);
      },
    })),
  };
}
