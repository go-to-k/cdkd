// go-to-k/cdkd#8836: a delete failure surfacing after a `--resource-timeout`
// fired never reads as "already deleted", whatever names the message carries.
import { describe, it, expect } from 'vite-plus/test';
import { isAlreadyDeletedFailure } from '../../../src/deployment/already-deleted.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { ResourceTimeoutError } from '../../../src/utils/error-handler.js';

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A refusal whose message carries a needle only through a user-chosen name.
const refusal = () =>
  Object.assign(
    new Error(
      "Failed to delete SecurityGroup HandleNotFoundException: resource sg-1 has a dependent object"
    ),
    { name: 'DependencyViolation', $metadata: { httpStatusCode: 400 } }
  );

describe('already-deleted verdict after the deadline (#8836)', () => {
  it('the same message reads as gone outside any deadline (control)', () => {
    const e = refusal();
    expect(isAlreadyDeletedFailure(e, e.message, [])).toBe(true);
  });

  it('a failure surfacing inside an expired enclosing deadline is not read as gone', async () => {
    let verdict: boolean | undefined;
    await expect(
      withResourceDeadline(
        async () => {
          await delay(60);
          const e = refusal();
          verdict = isAlreadyDeletedFailure(e, e.message, []);
        },
        { warnAfterMs: 10, timeoutMs: 30, onTimeout: () => new Error('deadline fired') }
      )
    ).rejects.toThrow('deadline fired');
    await delay(60);
    expect(verdict).toBe(false);
  });

  it('a ResourceTimeoutError naming a *NotFound* logical id is not read as gone', () => {
    const e = new ResourceTimeoutError(
      'HandleNotFoundException',
      'AWS::EC2::SecurityGroup',
      'us-east-1',
      60_000,
      'DELETE',
      60_000
    );
    expect(isAlreadyDeletedFailure(e, e.message, [])).toBe(false);
  });
});
