import { describe, expect, it } from 'vite-plus/test';

import { pickStackRegion } from '../../../src/cli/commands/export/command-helpers.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

/**
 * go-to-k/cdkd#7430: `cdkd export` from an app pinned to one region never takes
 * the name's only record in ANOTHER region (another deployment): it would
 * create the CloudFormation stack from that deployment's record and delete its
 * cdkd state. A legacy region-less record may still be the pinned stack's.
 */
function backendWith(refs: Array<{ stackName: string; region?: string }>): S3StateBackend {
  return { listStacks: async () => refs } as unknown as S3StateBackend;
}

describe('export pickStackRegion targets the pinned region (#7430)', () => {
  it("refuses the name's only record in another region", async () => {
    const backend = backendWith([{ stackName: 'S', region: 'us-east-1' }]);
    await expect(pickStackRegion(backend, 'S', 'us-west-2', undefined)).rejects.toThrow(
      "No state found for stack 'S' in region 'us-west-2' (the app's env.region). Its name has state in 'us-east-1', another deployment; pass --stack-region to select it."
    );
  });

  it('takes the record in the pinned region', async () => {
    const backend = backendWith([{ stackName: 'S', region: 'us-west-2' }]);
    await expect(pickStackRegion(backend, 'S', 'us-west-2', undefined)).resolves.toBe('us-west-2');
  });

  it('--stack-region selects the other region explicitly', async () => {
    const backend = backendWith([{ stackName: 'S', region: 'us-east-1' }]);
    await expect(pickStackRegion(backend, 'S', 'us-west-2', 'us-east-1')).resolves.toBe('us-east-1');
  });

  it('a legacy region-less record loads under the pinned region', async () => {
    const backend = backendWith([{ stackName: 'S' }]);
    await expect(pickStackRegion(backend, 'S', 'us-west-2', undefined)).resolves.toBe('us-west-2');
  });

  it('an env-agnostic stack takes the only record wherever it is', async () => {
    const backend = backendWith([{ stackName: 'S', region: 'us-east-1' }]);
    await expect(pickStackRegion(backend, 'S', undefined, undefined)).resolves.toBe('us-east-1');
  });
});
