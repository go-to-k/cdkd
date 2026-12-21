/**
 * go-to-k/cdkd#8803 (recurrence of #8059 and #8534): the class-closure test
 * for "a create refused while its role, created in this deploy, propagates".
 *
 * The wording table missed one service sentence per audit; the fix retries on
 * PROVENANCE instead (`fresh-principal-provenance.ts`). So the invariants are
 * stated over the class's whole input space -- ANY message text, every error
 * shape a provider throws, any principal age -- never over the known
 * wordings:
 *
 *  1. Text independence: a refusal of a write that references a principal
 *     this deploy created inside the window is retried, whatever it says,
 *     unless it is one of the exclusions (3).
 *  2. Without that provenance (none, only an UPDATE of the principal, or a
 *     principal past the window) the retry is exactly what it was before.
 *  3. Never retried by provenance: an explicit deny / `ExternalId` refusal, a
 *     name collision, a failure that may have made a resource (a Cloud
 *     Control CREATE with no remnant id and no refuse-first code, the
 *     created-before-failure and auxiliary marks), a Cloud Control DELETE,
 *     and any error that is no AWS client fault (cdkd's own refusal, a 5xx).
 *  4. Bounded: a refusal that never clears ends after the IAM-propagation
 *     budget.
 *  5. The provenance itself: a consumer carries a created-at time iff it
 *     references (Ref / GetAtt / Sub, at any depth) a principal whose own
 *     change is a CREATE and that this deploy wrote.
 */
import fc from 'fast-check';
import { describe, it, expect } from 'vite-plus/test';
import {
  IAM_PROPAGATION_INITIAL_DELAY_MS,
  IAM_PROPAGATION_MAX_DELAY_MS,
  IAM_PROPAGATION_MAX_RETRIES,
  withRetry,
} from '../../../src/deployment/retry.js';
import {
  isRetryableTransientError,
  retryClassificationText,
} from '../../../src/deployment/retryable-errors.js';
import {
  FRESH_PRINCIPAL_OPAQUE_WINDOW_MS,
  FRESH_PRINCIPAL_TYPES,
  FreshPrincipalWrites,
  type ProvenanceChange,
} from '../../../src/deployment/retryable-errors/fresh-principal-provenance.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { TemplateParser } from '../../../src/analyzer/template-parser.js';

const NOW = 10_000_000;

/** Every shape a provider's failure takes, and whether provenance may retry it. */
const SHAPES = {
  // An SDK provider's own call refused by the service.
  sdk4xx: { safe: true, make: (m: string, s: number) => sdk(m, 400 + (s % 100)) },
  // A Cloud Control create the handler refused before making anything.
  ccCreateRefused: {
    safe: true,
    make: (m: string, s: number) =>
      cc(m, 'CREATE', ['InvalidRequest', 'AccessDenied', 'InvalidCredentials', 'NotFound'][s % 4]!),
  },
  // A Cloud Control create whose FAILED event named the remnant (deleted before the retry).
  ccCreateNamedRemnant: {
    safe: true,
    make: (m: string, s: number) => cc(m, 'CREATE', ['GeneralServiceException', 'NotStabilized'][s % 2]!, 'g-1'),
  },
  ccUpdate: { safe: true, make: (m: string, s: number) => cc(m, 'UPDATE', ['InvalidRequest', 'GeneralServiceException'][s % 2]!) },
  // Wrapped by a provider (the cause chain).
  wrapped4xx: {
    safe: true,
    make: (m: string, s: number) => Object.assign(new Error(`Failed to create G: ${m}`), { cause: sdk(m, 400 + (s % 100)) }),
  },
  // May have made a resource: no remnant id, no refuse-first code.
  ccCreateUnnamed: {
    safe: false,
    make: (m: string, s: number) => cc(m, 'CREATE', ['GeneralServiceException', 'NotStabilized', 'ServiceInternalError'][s % 3]!),
  },
  ccDelete: { safe: false, make: (m: string) => cc(m, 'DELETE', 'InvalidRequest') },
  // No AWS answer about the role.
  sdk5xx: { safe: false, make: (m: string, s: number) => sdk(m, 500 + (s % 4)) },
  cdkdOwn: { safe: false, make: (m: string) => new Error(m) },
  createdBeforeFailure: {
    safe: false,
    make: (m: string, s: number) => markCreatedBeforeFailure(sdk(m, 400 + (s % 100)), 'G', 'AWS::X::Y', 'g-made'),
  },
  auxiliary: { safe: false, make: (m: string, s: number) => markAuxiliaryFailure(sdk(m, 400 + (s % 100)), 'G') },
} as const;
type Shape = keyof typeof SHAPES;

function sdk(message: string, status: number): Error {
  return Object.assign(new Error(message), { name: 'ValidationException', $metadata: { httpStatusCode: status } });
}

function cc(message: string, op: string, code: string, physicalId?: string): Error {
  return Object.assign(new Error(`${op} failed for G: ${message}`), {
    name: 'CloudControlOperationFailedError',
    ccOperation: op,
    ccErrorCode: code,
    logicalId: 'G',
    ...(physicalId !== undefined && { physicalId }),
  });
}

interface Outcome {
  ok: boolean;
  calls: number;
  slept: number;
}

/** `failures` refusals, then success, with the principal created `ageMs` before the first attempt. */
async function run(error: () => Error, failures: number, createdAgeMs: number | undefined): Promise<Outcome> {
  let calls = 0;
  let slept = 0;
  const outcome = (ok: boolean): Outcome => ({ ok, calls, slept });
  return withRetry(
    async () => {
      calls++;
      if (calls <= failures) throw error();
      return 'done';
    },
    'G',
    {
      // As the deploy engine passes them: a created principal is a written one.
      ...(createdAgeMs !== undefined && {
        freshPrincipalCreatedAtMs: NOW - createdAgeMs,
        freshPrincipalWrittenAtMs: NOW - createdAgeMs,
      }),
      now: () => NOW + slept,
      sleep: async (ms) => {
        slept += ms;
      },
      logger: { debug: () => {}, warn: () => {} },
    }
  ).then(
    () => outcome(true),
    () => outcome(false)
  );
}

const words = fc
  .array(
    fc.oneof(
      fc.stringMatching(/^[A-Za-z]{1,12}$/),
      fc.constantFrom('role', 'Role', 'stream', 'provided', 'Unable', 'validate', 'invalid', 'permission', '.', ':')
    ),
    { minLength: 0, maxLength: 12 }
  )
  .map((ws) => ws.join(' '));
const shapes = fc.constantFrom(...(Object.keys(SHAPES) as Shape[]));
const seeds = fc.nat({ max: 1_000 });
const ages = fc.integer({ min: 0, max: FRESH_PRINCIPAL_OPAQUE_WINDOW_MS - 60_000 });

/** A failure the wording tables do not retry on their own (the class this test is about). */
function unmatched(error: Error): boolean {
  return !isRetryableTransientError(error, retryClassificationText(error));
}

const EXCLUDED = /\bexplicit(?:ly)?\s+den(?:y|ied)\b|\bExternalId\b|already exists?\b|AlreadyExists/i;

describe('fresh-principal refusal class (#8803): retried on provenance, whatever the text', () => {
  it('1 + 3: a refusal is retried iff its shape is replay-safe and it is not excluded', async () => {
    await fc.assert(
      fc.asyncProperty(words, shapes, seeds, ages, async (message, shape, seed, age) => {
        const make = (): Error => SHAPES[shape].make(message, seed);
        fc.pre(unmatched(make()));
        const r = await run(make, 1, age);
        const expected = SHAPES[shape].safe && !EXCLUDED.test(message);
        expect(r.ok).toBe(expected);
        expect(r.calls).toBe(expected ? 2 : 1);
      }),
      { numRuns: 400 }
    );
  });

  it('2: without provenance, or past the window, the retry is exactly the wording tables\'', async () => {
    await fc.assert(
      fc.asyncProperty(words, shapes, seeds, fc.boolean(), async (message, shape, seed, aged) => {
        const make = (): Error => SHAPES[shape].make(message, seed);
        const age = aged ? FRESH_PRINCIPAL_OPAQUE_WINDOW_MS + 1 : undefined;
        expect(await run(make, 3, age)).toEqual(await run(make, 3, undefined));
      }),
      { numRuns: 200 }
    );
  });

  it.each([
    'User is not authorized to perform: iam:PassRole with an explicit deny in an identity-based policy',
    'Access denied: the trust policy requires an ExternalId',
    'Resource g already exists',
  ])('3: provenance adds no retry to "%s"', async (message) => {
    const make = (): Error => sdk(message, 400);
    expect(await run(make, 3, 0)).toEqual(await run(make, 3, undefined));
  });

  it('4: a refusal that never clears ends within the IAM-propagation budget', async () => {
    await fc.assert(
      fc.asyncProperty(words, seeds, async (message, seed) => {
        const make = (): Error => SHAPES.sdk4xx.make(message, seed);
        fc.pre(unmatched(make()) && !EXCLUDED.test(message));
        const r = await run(make, Infinity, 0);
        expect(r.ok).toBe(false);
        expect(r.calls).toBe(IAM_PROPAGATION_MAX_RETRIES + 1);
        let budget = 0;
        for (let a = 0; a < IAM_PROPAGATION_MAX_RETRIES; a++) {
          budget += Math.min(IAM_PROPAGATION_INITIAL_DELAY_MS * 2 ** a, IAM_PROPAGATION_MAX_DELAY_MS);
        }
        expect(r.slept).toBe(budget);
      }),
      { numRuns: 30 }
    );
  });

  it('the #8803 refusal is retried on provenance even with its table row gone (its own wording is incidental)', async () => {
    const groundStation = (): Error =>
      cc('Unable to validate provided Kinesis Data Stream. (Service: GroundStation, Status Code: 431)', 'CREATE', 'InvalidRequest');
    expect(await run(groundStation, 2, 1_000)).toMatchObject({ ok: true, calls: 3 });
  });
});

describe('fresh-principal refusal class (#8803): the provenance a consumer carries', () => {
  const parser = new TemplateParser();
  const refs = (value: unknown): ReadonlySet<string> => parser.extractReferences(value);
  const REFERENCE_SHAPES = [
    (id: string) => ({ 'Fn::GetAtt': [id, 'Arn'] }),
    (id: string) => ({ Ref: id }),
    (id: string) => ({ 'Fn::Sub': `\${${id}.Arn}` }),
    (id: string) => ({ Nested: [{ RoleArn: { 'Fn::GetAtt': [id, 'Arn'] } }] }),
  ];
  const CHANGE_TYPES = ['CREATE', 'UPDATE', 'NO_CHANGE'] as const;

  it('5: carries the newest written CREATED principal it references, and nothing else', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            type: fc.constantFrom(...FRESH_PRINCIPAL_TYPES, 'AWS::S3::Bucket'),
            change: fc.constantFrom(...CHANGE_TYPES),
            written: fc.boolean(),
            referenced: fc.boolean(),
            shape: fc.nat({ max: REFERENCE_SHAPES.length - 1 }),
          }),
          { minLength: 1, maxLength: 5 }
        ),
        fc.constantFrom('CREATE', 'UPDATE'),
        (producers, consumerChange) => {
          const map = new Map<string, ProvenanceChange>();
          const props: Record<string, unknown> = {};
          producers.forEach((p, i) => {
            map.set(`P${i}`, { resourceType: p.type, changeType: p.change, desiredProperties: {} });
            if (p.referenced) props[`R${i}`] = REFERENCE_SHAPES[p.shape]!(`P${i}`);
          });
          map.set('C', { resourceType: 'AWS::SageMaker::Image', changeType: consumerChange, desiredProperties: props });
          let t = 0;
          const writes = new FreshPrincipalWrites(refs, () => t);
          let expected: number | undefined;
          producers.forEach((p, i) => {
            t += 10;
            if (!p.written || p.change === 'NO_CHANGE') return;
            writes.noteWrite(map, `P${i}`);
            if (p.referenced && p.change === 'CREATE' && FRESH_PRINCIPAL_TYPES.has(p.type)) expected = t;
          });
          expect(writes.writtenAtReferencedBy(map, 'C', true)).toBe(expected);
        }
      ),
      { numRuns: 300 }
    );
  });
});
