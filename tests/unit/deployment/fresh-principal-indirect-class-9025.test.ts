/**
 * go-to-k/cdkd#9025 (recurrence of #8803): the class-closure test for "a write
 * refused over a role this deploy wrote seconds earlier, which it reaches only
 * through other resources, or whose failure names no remnant".
 *
 *  1. Over generated reference graphs, the indirect provenance is the newest
 *     write reachable without passing through a principal or a custom resource
 *     / nested stack; the direct one stays what it was.
 *  2. An indirect reference alone adds a retry only to a refusal that speaks of
 *     permission.
 *  3. A CREATE failure that names no remnant is replayed only when a replay
 *     cannot make a second resource, and a later "already exists" then never
 *     licenses a delete.
 *  4. The times are read at the failure, not before the first attempt.
 */
import fc from 'fast-check';
import { describe, it, expect } from 'vite-plus/test';
import { TemplateParser } from '../../../src/analyzer/template-parser.js';
import { withRetry } from '../../../src/deployment/retry.js';
import {
  FRESH_PRINCIPAL_TYPES,
  FreshPrincipalWrites,
  markUnnamedReplayCollides,
  type ProvenanceChange,
} from '../../../src/deployment/retryable-errors/fresh-principal-provenance.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { isNameCollisionErrorFrom } from '../../../src/deployment/retryable-errors/name-collision.js';
import { handlerAuthFailureHint } from '../../../src/provisioning/cloud-control/caller-identity.js';
import { unnamedReplayCollides } from '../../../src/provisioning/cloud-control/create-held-key.js';

const NOW = 10_000_000;
/** What `writtenAtReferencedBy` answers: a direct match is an indirect one too. */
interface FreshPrincipalTimes {
  writtenAtMs?: number | undefined;
  createdAtMs?: number | undefined;
  indirectCreatedAtMs?: number | undefined;
}
const parser = new TemplateParser();
const refs = (value: unknown): ReadonlySet<string> => parser.extractReferences(value);

const ccFailure = (text: string, code: string | undefined, physicalId?: string): Error =>
  Object.assign(new Error(`CREATE failed for G: ${text}`), {
    name: 'CloudControlOperationFailedError',
    ccOperation: 'CREATE',
    ccErrorCode: code,
    logicalId: 'G',
    ...(physicalId !== undefined && { physicalId }),
  });
const refusal = (text: string): Error =>
  Object.assign(new Error(text), { name: 'ValidationException', $metadata: { httpStatusCode: 400 } });

async function run(
  errors: (() => Error)[],
  times: () => FreshPrincipalTimes
): Promise<{ calls: number; error?: unknown }> {
  let calls = 0;
  const error = await withRetry(
    async () => {
      const make = errors[calls++];
      if (make !== undefined) throw make();
    },
    'G',
    {
      freshPrincipalAtMs: ({ createdOnly, indirect }) => {
        const t = times();
        if (createdOnly !== true) return t.writtenAtMs;
        return indirect === true ? (t.indirectCreatedAtMs ?? t.createdAtMs) : t.createdAtMs;
      },
      now: () => NOW, sleep: async () => {} }
  ).then(
    () => undefined,
    (e: unknown) => e
  );
  return { calls, ...(error !== undefined && { error }) };
}

describe('indirect provenance over generated reference graphs (#9025)', () => {
  const OPAQUE_TO_THE_WALK = ['Custom::X', 'AWS::CloudFormation::CustomResource', 'AWS::CloudFormation::Stack'];
  const node = fc.record({
    type: fc.oneof(
      { weight: 3, arbitrary: fc.constantFrom('AWS::S3::Bucket', 'AWS::BedrockAgentCore::Gateway') },
      { weight: 2, arbitrary: fc.constantFrom(...FRESH_PRINCIPAL_TYPES) },
      { weight: 1, arbitrary: fc.constantFrom(...OPAQUE_TO_THE_WALK) }
    ),
    change: fc.constantFrom('CREATE' as const, 'UPDATE' as const, 'NO_CHANGE' as const),
    write: fc.constantFrom('none' as const, 'create' as const, 'update' as const),
    // Any node may name any other, so cycles and self-references are generated too.
    to: fc.uniqueArray(fc.nat({ max: 5 }), { maxLength: 3 }),
  });

  it('1: is the newest write reachable, and stops at principals and custom resources', () => {
    let deeper = 0;
    fc.assert(
      fc.property(
        fc.array(node, { minLength: 3, maxLength: 6 }),
        fc.uniqueArray(fc.nat({ max: 5 }), { minLength: 1, maxLength: 2 }),
        fc.boolean(),
        (nodes, consumerTo, createdOnly) => {
          const props = (to: number[]): Record<string, unknown> =>
            Object.fromEntries(to.map((n) => [`P${n}`, { 'Fn::GetAtt': [`N${n}`, 'Arn'] }]));
          const map = new Map<string, ProvenanceChange>(
            nodes.map((n, i) => [`N${i}`, { resourceType: n.type, changeType: n.change, desiredProperties: props(n.to) }])
          );
          map.set('C', { resourceType: 'AWS::SQS::Queue', changeType: 'CREATE', desiredProperties: props(consumerTo) });
          let t = 0;
          const writes = new FreshPrincipalWrites(refs, () => t);
          const at = new Map<number, number>();
          nodes.forEach((n, i) => {
            if (n.write === 'none') return;
            t += 10;
            writes.noteWrite(map, `N${i}`, n.write);
            if (FRESH_PRINCIPAL_TYPES.has(n.type) && (!createdOnly || n.write === 'create')) at.set(i, t);
          });
          const newest = (ids: Iterable<number>): number | undefined => {
            const hit = [...ids].flatMap((i) => at.get(i) ?? []);
            return hit.length === 0 ? undefined : Math.max(...hit);
          };
          // The oracle: a fixed point over the edges, not the implementation's walk.
          const reached = new Set(consumerTo);
          for (let i = 0; i < nodes.length; i++) {
            for (const r of [...reached]) {
              const n = nodes[r];
              if (n === undefined || OPAQUE_TO_THE_WALK.includes(n.type)) continue;
              // An instance profile only names its role; a role or policy names what the role may use.
              if (FRESH_PRINCIPAL_TYPES.has(n.type) && n.type !== 'AWS::IAM::InstanceProfile') continue;
              n.to.forEach((x) => reached.add(x));
            }
          }
          const direct = newest(consumerTo);
          const indirect = newest(reached);
          if (direct !== indirect) deeper++;
          expect(writes.writtenAtReferencedBy(map, 'C', { createdOnly })).toBe(direct);
          expect(writes.writtenAtReferencedBy(map, 'C', { createdOnly, indirect: true })).toBe(indirect);
        }
      ),
      { numRuns: 1_000 }
    );
    expect(deeper).toBeGreaterThan(50);
  });
});

describe('what an indirect reference may retry (#9025)', () => {
  const indirect = (): FreshPrincipalTimes => ({ writtenAtMs: NOW, indirectCreatedAtMs: NOW });

  it.each([
    'The gateway role lacks permission to invoke function f',
    'The service is unauthorized for this queue',
  ])('2: retries "%s"', async (text) => {
    expect((await run([() => refusal(text)], indirect)).calls).toBe(2);
    expect((await run([() => refusal(text)], () => ({}))).calls).toBe(1);
  });

  it('2: a plain validation error still fails at once', async () => {
    const text = 'Value 5 at batchSize must be at least 10';
    expect((await run([() => refusal(text)], indirect)).calls).toBe(1);
    // A DIRECT reference retries it, as #8803 decided.
    expect((await run([() => refusal(text)], () => ({ createdAtMs: NOW }))).calls).toBe(2);
  });
});

describe("cdkd's own words are no evidence (#9025)", () => {
  const indirect = (): FreshPrincipalTimes => ({ indirectCreatedAtMs: NOW });
  const wrapped = (own: string, aws: string) => (): Error =>
    new ProvisioningError(`${own}: ${aws}`, 'T', 'G', undefined, refusal(aws));

  it.each([
    'Failed to create Lambda permission G',
    'Failed to create API Gateway Authorizer G',
    'Failed to create role G',
  ])('2: "%s" adds no retry to a validation error, and hides none', async (own) => {
    expect((await run([wrapped(own, 'Value 5 at sourceAccount is invalid')], indirect)).calls).toBe(1);
    expect((await run([wrapped(own, 'The role lacks a grant')], indirect)).calls).toBe(2);
  });

  it('2: neither does the logical id of a Cloud Control failure', async () => {
    const cc = (text: string) => (): Error =>
      Object.assign(new Error(`CREATE failed for Role: ${text}`), {
        name: 'CloudControlOperationFailedError',
        ccOperation: 'CREATE',
        ccErrorCode: 'InvalidRequest',
      });
    expect((await run([cc('batchSize must be at least 10')], indirect)).calls).toBe(1);
    const forbidden = 'Refused (Service: Sqs, Status Code: 403, Request ID: r)';
    const hint = handlerAuthFailureHint(forbidden);
    expect(hint).toContain('credentials');
    expect((await run([cc(forbidden + hint)], indirect)).calls).toBe(1);
    expect((await run([cc('the queue refused this role')], indirect)).calls).toBe(2);
  });
});

describe('a CREATE failure that names no remnant (#9025)', () => {
  const hidden = (): Error => ccFailure('Resource Handler Internal Failure', 'InternalFailure');
  const fresh = (): FreshPrincipalTimes => ({ writtenAtMs: NOW });

  it('3: is replayed only when marked, and only against a fresh principal', async () => {
    expect((await run([hidden], fresh)).calls).toBe(1);
    expect((await run([() => markUnnamedReplayCollides(hidden())], fresh)).calls).toBe(2);
    expect((await run([() => markUnnamedReplayCollides(hidden())], () => ({}))).calls).toBe(1);
  });

  it('3: an "already exists" after the replay never licenses a delete; one with no replay still does', async () => {
    const taken = (): Error => ccFailure("A target with name 't' already exists in this gateway", 'AlreadyExists');
    // With no code the failure is not ambiguous by itself: only the replay makes the refusal so.
    for (const code of ['InternalFailure', undefined]) {
      const unnamed = (): Error => markUnnamedReplayCollides(ccFailure('Resource Handler Internal Failure', code));
      const replayed = await run([unnamed, taken], fresh);
      expect(replayed.calls).toBe(2);
      expect(isNameCollisionErrorFrom(replayed.error, 'G'), String(code)).toBe(false);
    }
    const first = await run([taken], fresh);
    expect(isNameCollisionErrorFrom(first.error, 'G')).toBe(true);
  });

  it('3: a gateway target collides on its gateway and name; an unmeasured type never does', () => {
    const type = 'AWS::BedrockAgentCore::GatewayTarget';
    expect(unnamedReplayCollides(type, { GatewayIdentifier: 'g', Name: 't' })).toBe(true);
    expect(unnamedReplayCollides(type, { GatewayIdentifier: 'g' })).toBe(false);
    expect(unnamedReplayCollides(type, { GatewayIdentifier: 'g', Name: '' })).toBe(false);
    expect(unnamedReplayCollides('AWS::EC2::VPC', { CidrBlock: '10.0.0.0/16' })).toBe(false);
    // Its whole identifier is declared, and yet each create may start another deployment.
    expect(unnamedReplayCollides('AWS::M2::Deployment', { ApplicationId: 'a' })).toBe(false);
  });

  it('4: a policy written while the create was in flight counts', async () => {
    let writtenAtMs: number | undefined;
    const fail = (): Error => {
      writtenAtMs = NOW;
      return markUnnamedReplayCollides(hidden());
    };
    expect((await run([fail], () => ({ writtenAtMs }))).calls).toBe(2);
  });
});
