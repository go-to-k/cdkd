import { describe, it, expect } from 'vite-plus/test';
import { sendWithoutUpFrontRemovals } from '../../../src/provisioning/cc-up-front-removal-fallback.js';

describe('the up-front removal fallback', () => {
  const refusal = (message: string) =>
    Object.assign(new Error(message), { ccErrorCode: 'InvalidRequest' });
  const removal = { op: 'remove' as const, path: '/Taints' };
  const run = (error: Error, answer: Error) =>
    sendWithoutUpFrontRemovals(error, error, false, [removal], [], {
      send: () => Promise.reject(answer),
    }).catch((e: unknown) => (e as Error).message);

  it('claims no re-send when the sender hands the first refusal back', async () => {
    const first = refusal('Taints cannot be removed');
    expect(await run(first, first)).toBe('Taints cannot be removed');
    expect(await run(first, refusal('other'))).toContain('Taints cannot be removed');
  });
});
