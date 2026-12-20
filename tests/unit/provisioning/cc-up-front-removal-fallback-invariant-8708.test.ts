import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import { sendWithEmptyKeyRetry } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

// go-to-k/cdkd#8708 class closure (the #8145 / #8482 / #8708 class: a handler
// refuses the #8078 up-front removal of an undeclared empty member without
// naming it). Generated over read models with empty members at any depth and
// over refusal codes: whatever the handler's text, a refusal it can be (a
// content or NotUpdatable code) that no other retry takes always reaches the
// pre-#8078 request, the caller's patch alone, in exactly one more send; any
// other failure is never re-sent.

const CHANGE: JsonPatchOp = { op: 'replace', path: '/Changed', value: 2 };
const KEYS = ['Alpha', 'Beta', 'Gamma', 'Delta'] as const;

const empty = fc.constantFrom<unknown>('', []);
const leaf = fc.oneof(empty, fc.constantFrom<unknown>('set', 7, true, ['x']));
const model: fc.Arbitrary<Record<string, unknown>> = fc
  .dictionary(
    fc.constantFrom(...KEYS),
    fc.oneof(leaf, fc.dictionary(fc.constantFrom(...KEYS), leaf, { maxKeys: 3 })),
    { maxKeys: 4 }
  )
  .map((m) => ({ ...m, Changed: 1 }));

const RETRYABLE = ['InvalidRequest', 'GeneralServiceException', 'NotUpdatable', undefined] as const;
const OTHER = ['AccessDenied', 'Throttling', 'ServiceInternalError', 'NotFound'] as const;
// Texts that name no member: none of KEYS spelled as a word.
const text = fc.constantFrom(
  'Invalid update request',
  'is not updatable with parameters provided.',
  'Cannot invoke java.util.List.isEmpty() because the value is null'
);

function refusal(message: string, code: string | undefined): Error {
  return Object.assign(new Error(`UPDATE failed for R: ${message}`), {
    name: 'CloudControlOperationFailedError',
    ccOperation: 'UPDATE',
    ...(code !== undefined && { ccErrorCode: code }),
  });
}

async function sendsFor(live: Record<string, unknown>, first: Error): Promise<Array<readonly JsonPatchOp[]>> {
  const sends: Array<readonly JsonPatchOp[]> = [];
  await sendWithEmptyKeyRetry({
    patch: [CHANGE],
    desired: { Changed: 2 },
    removable: () => Promise.resolve(() => true),
    send: (ops) => {
      sends.push(ops);
      return sends.length === 1 ? Promise.reject(first) : Promise.resolve('ok');
    },
    readLiveModel: () => Promise.resolve(live),
    onRetry: () => undefined,
  }).catch(() => undefined);
  return sends;
}

describe('an unnamed refusal of up-front removals falls back to the caller patch (go-to-k/cdkd#8708)', () => {
  it('re-sends the caller patch alone, once, whenever anything was removed up front', async () => {
    let withRemovals = 0;
    await fc.assert(
      fc.asyncProperty(model, text, fc.constantFrom(...RETRYABLE), async (live, message, code) => {
        const sends = await sendsFor(live, refusal(message, code));
        if (sends[0]!.length === 1) {
          expect(sends).toHaveLength(1);
          return;
        }
        withRemovals++;
        expect(sends).toHaveLength(2);
        expect(sends[1]).toEqual([CHANGE]);
      }),
      { numRuns: 300 }
    );
    // Floor: the generator must reach the removal arm.
    expect(withRemovals).toBeGreaterThan(50);
  });

  it('never re-sends any other failure', async () => {
    await fc.assert(
      fc.asyncProperty(model, text, fc.constantFrom(...OTHER), async (live, message, code) => {
        expect(await sendsFor(live, refusal(message, code))).toHaveLength(1);
      }),
      { numRuns: 100 }
    );
  });
});
