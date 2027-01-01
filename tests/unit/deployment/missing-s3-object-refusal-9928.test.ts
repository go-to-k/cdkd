/**
 * go-to-k/cdkd#9928 (recurrence of #9056, #9369, #9783): the class-closure test for "a refusal over
 * an S3 object that is not there is retried". Over every relayed wording, error shape, wrapping
 * depth and principal age: an answer about the object itself ends on the first attempt, and every
 * other S3 answer keeps the retry it had.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vite-plus/test';
import { withRetry } from '../../../src/deployment/retry.js';
import { isRequestShapeRefusal } from '../../../src/deployment/retryable-errors/fresh-principal-provenance.js';
import { MAX_CAUSE_CHAIN_DEPTH } from '../../../src/deployment/retryable-errors/marks.js';

const NOW = 10_000_000;

/** S3's own answers, measured through Lambda except `NoSuchVersion`. */
const OBJECT_ANSWERS = [
  ['NoSuchKey', 'The specified key does not exist.'],
  ['NoSuchVersion', 'The specified version does not exist.'],
  ['InvalidArgument', 'Invalid version id specified'],
  ['PermanentRedirect', 'The bucket is in this region: us-west-2. Please use this region to retry the request'],
] as const;
const MAY_SETTLE_ANSWERS = [
  ['NoSuchBucket', 'The specified bucket does not exist'],
  ['AccessDenied', 'User is not authorized to perform: s3:GetObject'],
] as const;

const SHAPES = {
  sdk: (message: string): Error =>
    Object.assign(new Error(message), {
      name: 'InvalidParameterValueException',
      $metadata: { httpStatusCode: 400 },
    }),
  ccCreate: (message: string): Error => cc('CREATE', message),
  ccUpdate: (message: string): Error => cc('UPDATE', message),
};

function cc(op: string, message: string): Error {
  return Object.assign(new Error(`${op} failed for Fn: ${message}`), {
    name: 'CloudControlOperationFailedError',
    ccOperation: op,
    ccErrorCode: 'InvalidRequest',
  });
}

function wrap(error: Error, depth: number): Error {
  let wrapped = error;
  for (let i = 0; i < depth; i++) {
    wrapped = Object.assign(new Error(`Failed to update Fn (${i})`), { cause: wrapped });
  }
  return wrapped;
}

async function attempts(error: Error, roleAgeMs: number | undefined): Promise<number> {
  let calls = 0;
  let slept = 0;
  await withRetry(
    async () => {
      calls++;
      throw error;
    },
    'Fn',
    {
      ...(roleAgeMs !== undefined && { freshPrincipalAtMs: () => NOW - roleAgeMs }),
      now: () => NOW + slept,
      sleep: async (ms) => {
        slept += ms;
      },
    }
  ).catch(() => undefined);
  return calls;
}

const relayed = (code: string, text: string, call: string, tail: string): string =>
  `Error occurred while ${call}. S3 Error Code: ${code}. S3 Error Message: ${text}${tail}`;

const shapes = fc.constantFrom(...(Object.keys(SHAPES) as (keyof typeof SHAPES)[]));
const calls = fc.constantFrom('GetObject', 'GetObjectVersion', 'HeadObject');
const tails = fc.constantFrom('', '\nType: User', ' (Service: Lambda, Status Code: 400, Request ID: r)');
const depths = fc.integer({ min: 0, max: MAX_CAUSE_CHAIN_DEPTH - 1 });
const ages = fc.option(fc.integer({ min: 0, max: 100_000 }), { nil: undefined });

describe('a refusal over an S3 object that is not there (#9928)', () => {
  it('ends on the first answer, whatever relays it', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...OBJECT_ANSWERS), shapes, calls, tails, depths, ages,
        async ([code, text], shape, call, tail, depth, age) => {
          const error = wrap(SHAPES[shape](relayed(code, text, call, tail)), depth);
          expect(await attempts(error, age)).toBe(1);
        }
      ),
      { numRuns: 300 }
    );
  });

  it("ends on the first answer where cdkd's own S3 read was refused", async () => {
    for (const code of ['NoSuchKey', 'NoSuchVersion']) {
      for (const depth of [0, 1, 2]) {
        const own = Object.assign(new Error('The specified key does not exist.'), {
          name: code,
          $metadata: { httpStatusCode: 404 },
        });
        expect(await attempts(wrap(own, depth), 0)).toBe(1);
        expect(await attempts(wrap(own, depth), undefined)).toBe(1);
      }
    }
  });

  it('leaves an answer that can settle retried', async () => {
    for (const [code, text] of MAY_SETTLE_ANSWERS) {
      for (const shape of Object.keys(SHAPES) as (keyof typeof SHAPES)[]) {
        const error = SHAPES[shape](relayed(code, text, 'GetObject', ''));
        expect(isRequestShapeRefusal(error)).toBe(false);
        expect(await attempts(error, undefined)).toBeGreaterThan(1);
      }
    }
  });

  it('leaves a missing resource that is no S3 object retried', async () => {
    expect(await attempts(SHAPES.sdk("The subnet ID 'subnet-1' does not exist"), undefined)).toBe(9);
  });
});
