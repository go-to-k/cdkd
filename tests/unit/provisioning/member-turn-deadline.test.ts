import { describe, expect, it, vi } from 'vite-plus/test';
import {
  isResourceDeadlineStop,
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';
import { inMemberTurn } from '../../../src/provisioning/member-turn.js';

describe('a write to a shared member after its --resource-timeout passed', () => {
  it('is not sent when its turn comes, and the next write still gets its turn', async () => {
    let release!: () => void;
    const first = inMemberTurn('T', 'm', () => new Promise<void>((resolve) => (release = resolve)));
    const late = vi.fn(async () => {});
    let inner!: Promise<unknown>;
    await expect(
      withResourceDeadline(
        () => {
          inner = inMemberTurn('T', 'm', late, 'Writer').catch((e: unknown) => e);
          return inner;
        },
        { warnAfterMs: 5, timeoutMs: 20, onTimeout: () => new Error('deadline fired') }
      )
    ).rejects.toThrow('deadline fired');
    release();
    await first;
    expect(isResourceDeadlineStop(await inner)).toBe(true);
    expect(late).not.toHaveBeenCalled();
    const next = vi.fn(async () => {});
    await inMemberTurn('T', 'm', next);
    expect(next).toHaveBeenCalledOnce();
  });
});
