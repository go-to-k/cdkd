import { describe, it, expectTypeOf } from 'vite-plus/test';
import { malformedOrphanRecordsWarning } from '../../../src/state/malformed-resources-bag.js';
import type { LockRecoveryContext } from '../../../src/state/lock-contention-message.js';

describe('malformedOrphanRecordsWarning requires its predicate flag (issue #3500)', () => {
  it('refuses a call that omits the flag', () => {
    // @ts-expect-error — three arguments. THE fence: this is what a new caller
    malformedOrphanRecordsWarning('MyStack', 'us-east-1', ['A']);
    expectTypeOf(malformedOrphanRecordsWarning).parameters.toEqualTypeOf<
      [string, string, readonly string[], boolean, (LockRecoveryContext | undefined)?]
    >();
  });
});
