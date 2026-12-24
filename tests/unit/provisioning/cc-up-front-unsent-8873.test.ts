import { describe, it, expect } from 'vite-plus/test';
import { sendWithoutUpFrontRemovals } from '../../../src/provisioning/cc-up-front-removal-fallback.js';

describe('the up-front removal fallback', () => {
  const refusal = (message: string) =>
    Object.assign(new Error(message), {
      name: 'ValidationException',
      ccErrorCode: 'InvalidRequest',
    });
  const removals = ['/Taints', '/Tags'].map((path) => ({ op: 'remove' as const, path }));
  const run = (error: Error, answer: Error) =>
    sendWithoutUpFrontRemovals(error, error, false, removals, [], {
      send: () => Promise.reject(answer),
    }).catch((e: unknown) => (e as Error).message);

  it('claims no re-send when the sender hands the first refusal back', async () => {
    const first = refusal('Taints cannot be removed');
    expect(await run(first, first)).toBe('Taints cannot be removed');
    const other = await run(first, refusal('other'));
    expect(other).toMatch(/^other\n[^]*Taints cannot be removed$/);
  });

  // Measured on AWS::Transfer::Server: the re-send only failed over the empty Tags it put back.
  it("reports AWS's refusal first when the re-send made the model invalid", async () => {
    const invalid = 'Model validation failed (#/Tags: expected minimum item count: 1, found: 0)';
    const text = await run(refusal('Server must be OFFLINE to change EndpointType'), refusal(invalid));
    expect(text).toMatch(/^Server must be OFFLINE to change EndpointType\ncdkd: /);
    expect(text).toContain(invalid);
    const elsewhere = 'Model validation failed (#/EndpointDetails: required key [VpcId] not found)';
    expect(await run(refusal('Server must be OFFLINE'), refusal(elsewhere))).toMatch(/^Model validation failed/);
  });
});
