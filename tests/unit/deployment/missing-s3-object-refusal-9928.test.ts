/**
 * go-to-k/cdkd#9928 (recurrence of #9056, #9369, #9783): the class-closure test for "a refusal over
 * an S3 object that is not there is retried". Over every relayed wording, error shape, wrapping
 * depth and principal age: an answer about the object itself ends on the first attempt, and every
 * other S3 answer keeps the retry it had. `NoSuchKey` also keeps it for 15 minutes after the run
 * wrote a versioned bucket.
 */
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { withRetry } from '../../../src/deployment/retry.js';
import {
  FreshPrincipalWrites,
  isRequestShapeRefusal,
  noteVersionedBucketWrite,
} from '../../../src/deployment/retryable-errors/fresh-principal-provenance.js';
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

afterEach(() => noteVersionedBucketWrite(undefined));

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
    for (const [code, text, status] of [
      ['NoSuchKey', 'The specified key does not exist.', 404],
      ['NoSuchVersion', 'The specified version does not exist.', 404],
      ['InvalidArgument', 'Invalid version id specified', 400],
    ] as const) {
      for (const depth of [0, 1, 2]) {
        const own = Object.assign(new Error(text), {
          name: code,
          $metadata: { httpStatusCode: status },
        });
        expect(await attempts(wrap(own, depth), 0)).toBe(1);
        expect(await attempts(wrap(own, depth), undefined)).toBe(1);
      }
    }
  });

  it('leaves another InvalidArgument of S3 retried beside a new role', async () => {
    const other = Object.assign(new Error('Unable to validate the following destination'), {
      name: 'InvalidArgument',
      $metadata: { httpStatusCode: 400 },
    });
    expect(await attempts(other, 0)).toBeGreaterThan(1);
  });

  it('leaves NoSuchKey retried while a versioned bucket this run wrote settles', async () => {
    const own = Object.assign(new Error('The specified key does not exist.'), {
      name: 'NoSuchKey',
      $metadata: { httpStatusCode: 404 },
    });
    const errors = [
      own,
      ...Object.values(SHAPES).map((shape) => shape(relayed(...OBJECT_ANSWERS[0], 'GetObject', ''))),
    ];
    const write = (
      type: string,
      props: Record<string, unknown>,
      ageMs: number,
      current?: Record<string, unknown>
    ): void => {
      const changes = new Map([
        [
          'B',
          {
            changeType: current === undefined ? 'CREATE' : 'UPDATE',
            resourceType: type,
            desiredProperties: props,
            currentProperties: current,
          },
        ],
      ]);
      noteVersionedBucketWrite(undefined);
      new FreshPrincipalWrites(
        () => new Set(),
        () => NOW - ageMs
      ).noteWrite(changes, 'B', current === undefined ? 'create' : 'update');
    };
    const versioned = { VersioningConfiguration: { Status: 'Enabled' } };
    for (const error of errors) {
      write('AWS::S3::Bucket', versioned, 60_000);
      expect(await attempts(error, undefined)).toBe(9);
      write('AWS::S3::Bucket', versioned, 15 * 60_000);
      expect(await attempts(error, undefined)).toBe(1);
      write('AWS::S3::Bucket', {}, 0);
      expect(await attempts(error, undefined)).toBe(1);
      write('AWS::S3::Bucket', versioned, 0, {});
      expect(await attempts(error, undefined)).toBe(9);
      write('AWS::S3::Bucket', { ...versioned, Tags: [] }, 0, versioned);
      expect(await attempts(error, undefined)).toBe(1);
      write('AWS::SQS::Queue', versioned, 0);
      expect(await attempts(error, undefined)).toBe(1);
    }
    write('AWS::S3::Bucket', versioned, 0);
    for (const [code, text] of OBJECT_ANSWERS.slice(1)) {
      expect(await attempts(SHAPES.sdk(relayed(code, text, 'GetObject', '')), 0)).toBe(1);
    }
  });

  it('reads no code out of a name the message quotes', async () => {
    const quoted = Object.assign(
      new Error("Failed to read s3://b/S3 Error Code: NoSuchKey.graphql: Please reduce your request rate"),
      { name: 'ProvisioningError' }
    );
    expect(isRequestShapeRefusal(quoted)).toBe(false);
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
