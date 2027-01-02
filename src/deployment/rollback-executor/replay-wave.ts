import {
  advisoryTypePairEdges,
  computeImplicitDeleteEdges,
} from '../../analyzer/implicit-delete-deps.js';
import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import { isWaitAbandonedError } from '../../provisioning/wait-abandoned.js';
import type { ResourceState } from '../../types/state.js';
import { nearestMemberDependencies } from '../deploy-engine/dependencies.js';
import { inlinePolicyRecordsCollide } from '../inline-policy-claims.js';
import { comparableId } from '../../provisioning/surviving-holders.js';
import { dynamicReferenceTokens } from '../secret-redaction/redact-path/reference-tokens.js';
import {
  ADOPTED_ACROSS_STACKS_TYPES,
  REPLACED_IN_UPDATE_TYPES,
  TREE_SHARED_TYPES,
} from '../shared-id-types.js';
import { classifyRollbackOp, type ReplayMoves } from './plan/classify.js';
import type { ReplayStep } from './plan/replay-order.js';
import { revertRegeneratesSecret } from './regenerated-secrets.js';
import { stringDependencies } from './replay-completed-settle.js';
import { isSchemaUpdate } from './replay-lost-resolvers.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { isAmbiguousOutcomeError } from '../retryable-errors.js';
import { recordedReferenceRegions } from '../reference-provenance-record.js';
import { ResourceTimeoutError } from '../../utils/error-handler.js';
import { isExpiredCredentialsError } from '../../utils/expired-credentials.js';
import { ResourceDeadlineStoppedError } from '../resource-deadline.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { Logger } from '../../types/config.js';
import { shownLogicalId } from './messages.js';
import { revertMayMoveRevision } from './revision-readers.js';
import type { CompletedOperation, RollbackReplayResult } from './types.js';

/** The `--concurrency` default of `cdkd deploy`. */
const DEFAULT_REPLAY_CONCURRENCY = 20;

const NEVER_IN_A_WAVE: ReadonlySet<string> = new Set([
  'AWS::CloudFormation::Stack',
  'AWS::IAM::AccessKey',
  'AWS::IAM::User',
]);

/**
 * Settings of the whole account or Region: what needs one (an API stage that logs needs the role of
 * `ApiGateway::Account`) records no dependency on it, so each keeps its place in the replay.
 */
const ACCOUNT_WIDE_TYPES: ReadonlySet<string> = new Set([
  'AWS::ApiGateway::Account',
  'AWS::Bedrock::EnforcedGuardrailConfiguration',
  'AWS::CertificateManager::Account',
  'AWS::Config::ConfigurationRecorder',
  'AWS::Config::DeliveryChannel',
  'AWS::EC2::SnapshotBlockPublicAccess',
  'AWS::EC2::VPCBlockPublicAccessExclusion',
  'AWS::EC2::VPCBlockPublicAccessOptions',
  'AWS::ECR::RegistryPolicy',
  'AWS::ECR::RegistryScanningConfiguration',
  'AWS::ECR::ReplicationConfiguration',
  'AWS::ECR::SigningConfiguration',
  'AWS::EventSchemas::RegistryPolicy',
  'AWS::Glue::DataCatalogEncryptionSettings',
  'AWS::Glue::IdentityCenterConfiguration',
  'AWS::GuardDuty::Detector',
  'AWS::IAM::ServiceLinkedRole',
  'AWS::IoT::AccountAuditConfiguration',
  'AWS::IoT::EncryptionConfiguration',
  'AWS::LakeFormation::DataLakeSettings',
  'AWS::Logs::AccountPolicy',
  'AWS::Logs::ResourcePolicy',
  'AWS::QuickSight::Account',
  'AWS::SES::VdmAttributes',
  'AWS::SMSVOICE::ResourcePolicy',
  'AWS::SSM::DefaultHostManagementConfiguration',
  'AWS::SSM::ServiceSetting',
  'AWS::SecurityHub::Hub',
  'AWS::XRay::ResourcePolicy',
]);

/** Whose records name one object only under one id, or are ordered by the policy name they write. */
const SHARED_BY_ID_OR_POLICY: ReadonlySet<string> = new Set([
  'AWS::ECS::Service',
  'AWS::ElasticLoadBalancingV2::Listener',
  'AWS::IAM::Policy',
]);

/**
 * Two records of these types can name one object under two ids. Each step asks which other record
 * still holds it, so two at once would each leave it to the other.
 */
const mayShareAnObject = (type: string): boolean =>
  !SHARED_BY_ID_OR_POLICY.has(type) &&
  (TREE_SHARED_TYPES.has(type) ||
    ADOPTED_ACROSS_STACKS_TYPES.has(type) ||
    REPLACED_IN_UPDATE_TYPES.has(type));

/** Either type of the op is a setting of the whole account or Region. */
export const isAccountWide = (op: CompletedOperation): boolean =>
  [op.resourceType, op.previousState?.resourceType].some(
    (type) => type !== undefined && ACCOUNT_WIDE_TYPES.has(type)
  );

type Records = Readonly<Record<string, ResourceState>>;

const recordOf = (records: Records, id: string): ResourceState | undefined =>
  Object.hasOwn(records, id) ? records[id] : undefined;

/** The edges the ordering asked for, by logical id: a dropped one still orders its two steps. */
export class ReplayEdges {
  private readonly pairs = new Map<string, Set<string>>();

  add(a: string, b: string): void {
    for (const [from, to] of [
      [a, b],
      [b, a],
    ] as const) {
      const known = this.pairs.get(from) ?? new Set<string>();
      known.add(to);
      this.pairs.set(from, known);
    }
  }

  of(id: string): ReadonlySet<string> {
    return this.pairs.get(id) ?? new Set();
  }
}

export interface WaveScope {
  stateResources: Record<string, ResourceState>;
  orphanLogicalIds: Set<string>;
  moves: ReplayMoves | undefined;
  heldForNewer: ReadonlySet<string> | undefined;
}

/**
 * Whether the step only writes or deletes its own resource: it re-creates, moves and re-points
 * nothing that another step of the run reads from memory.
 */
export function runsInAWave({ op, part }: ReplayStep, scope: WaveScope): boolean {
  if (part !== 'all' || scope.heldForNewer?.has(op.logicalId) === true) return false;
  for (const type of [op.resourceType, op.previousState?.resourceType]) {
    if (
      type !== undefined &&
      (NEVER_IN_A_WAVE.has(type) || ACCOUNT_WIDE_TYPES.has(type) || isCustomResourceType(type))
    ) {
      return false;
    }
  }
  const action = classifyRollbackOp(op, scope.stateResources, scope.orphanLogicalIds, scope.moves);
  if (op.changeType === 'CREATE') return action === 'delete';
  return (
    action === 'revert' &&
    !revertMayMoveRevision(op) &&
    !revertRegeneratesSecret(op, scope.stateResources) &&
    !isSchemaUpdate(op)
  );
}

/** The steps from `at` on that may run together, all deletes or all in-place reverts. */
export function waveFrom(
  steps: readonly ReplayStep[],
  at: number,
  scope: WaveScope
): readonly ReplayStep[] {
  const wave: ReplayStep[] = [];
  const kind = steps[at]!.op.changeType;
  for (let i = at; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.op.changeType !== kind || !runsInAWave(step, scope)) break;
    wave.push(step);
  }
  return wave;
}

/** Each leaf under its property path, and the slot its value stands for: a name, or a number of a kind. */
function leavesOf(
  type: string,
  path: readonly string[],
  value: unknown,
  into: Map<string, string>
): void {
  if (Array.isArray(value)) {
    for (const item of value) leavesOf(type, path, item, into);
  } else if (value !== null && typeof value === 'object') {
    for (const [name, item] of Object.entries(value)) leavesOf(type, [...path, name], item, into);
  } else if (typeof value === 'number' || (typeof value === 'string' && value !== '')) {
    const slot =
      typeof value === 'string' ? value.toLowerCase() : JSON.stringify([type, path.at(-1), value]);
    into.set(JSON.stringify([path, slot]), slot);
  }
}

function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (value === null || typeof value !== 'object') return [];
  return Object.values(value).flatMap(stringsIn);
}

/** The values a revert gives up and takes back: a name or a number only one resource may hold. */
export function slotsOf(
  op: CompletedOperation,
  records: Records
): { left: string[]; taken: string[] } {
  const now = new Map<string, string>();
  const then = new Map<string, string>();
  leavesOf(op.resourceType, [], recordOf(records, op.logicalId)?.properties, now);
  leavesOf(op.resourceType, [], op.previousState?.properties, then);
  const only = (a: Map<string, string>, b: Map<string, string>): string[] => [
    ...new Set([...a].filter(([at]) => !b.has(at)).map(([, slot]) => slot)),
  ];
  return { left: only(now, then), taken: only(then, now) };
}

/**
 * What a bag asks of each limit: numbers (a numeric string too) summed by property name. One pool
 * holds both of Lambda's concurrency settings.
 */
function amountsOf(
  value: unknown,
  name = '',
  into = new Map<string, number>()
): Map<string, number> {
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      amountsOf(item, Array.isArray(value) ? name : key, into);
    }
  } else if (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) {
    const amount = Number(value);
    const limit = name.endsWith('ConcurrentExecutions') ? 'ConcurrentExecutions' : name;
    if (Number.isFinite(amount)) into.set(limit, (into.get(limit) ?? 0) + amount);
  }
  return into;
}

/**
 * The amounts a revert lowers and raises. A limit of the account or of a parent may hold several
 * resources: what one takes back, another may have to give up first.
 */
export function shiftOf(
  op: CompletedOperation,
  records: Records
): { lowers: string[]; raises: string[] } {
  const amounts = (bag: Record<string, unknown> | undefined): Map<string, number> => {
    const of = amountsOf(bag);
    // IAM caps the total size of a principal's policies and the count of its attachments.
    if (op.resourceType.startsWith('AWS::IAM::')) of.set('', JSON.stringify(bag ?? {}).length);
    return of;
  };
  const now = amounts(recordOf(records, op.logicalId)?.properties);
  const then = amounts(op.previousState?.properties);
  const names = [...new Set([...now.keys(), ...then.keys()])];
  const change = (name: string): number => (then.get(name) ?? 0) - (now.get(name) ?? 0);
  return {
    lowers: names.filter((name) => change(name) < 0),
    raises: names.filter((name) => change(name) > 0),
  };
}

/** An ARN's own part (`service/cluster/name`), which another service may take as the id. */
function pathNamesOf(physicalId: string): string[] {
  const own = physicalId.startsWith('arn:') ? physicalId.split(':').slice(5).join(':') : '';
  return own.includes('/') ? [own] : [];
}

/** What a reference may call a secret: its name, or its ARN with or without the random suffix. */
function secretNamesOf(physicalId: string): string[] {
  const named = /^(arn:[^:]+:secretsmanager:[^:]*:[^:]*:secret:(.+))-[A-Za-z0-9]{6}$/.exec(
    physicalId
  );
  return named === null ? [] : [named[1]!, named[2]!, physicalId.split(':').at(-1)!];
}

/**
 * A value, and every part of it an ARN or a path may hold an id as. `longest` bounds the parts
 * that run to its end: a document of a megabyte has one for each of its separators.
 */
function namesIn(text: string, longest: number): Set<string> {
  const names = new Set([text, ...text.split(/[/:\s"'{}]+/), ...text.split(/[:\s"'{}]+/)]);
  const tail = text.slice(-longest - 1);
  for (const { index } of tail.matchAll(/[/:]/g)) {
    names.add(tail.slice(index)).add(tail.slice(index + 1));
  }
  names.delete('');
  return names;
}

/** What an attachment says about its callers or its parent, not about the resource it is on. */
const GRANT_DOCUMENT_KEYS: ReadonlySet<string> = new Set([
  'PolicyDocument',
  'ResourcePolicy',
  'Policy',
  'Principal',
  'SourceArn',
  'ListenerArn',
  'LoadBalancerArn',
]);

/**
 * The dependencies a policy, permission or listener is attached to: what needs it there (a caller, an
 * ECS service whose target group must have a listener) depends on them too and need not name it.
 * None for any other type.
 */
function grantTargets(op: CompletedOperation, records: Records): Set<string> {
  const targets = new Set<string>();
  // What a managed policy does not name as attached names it, and depends on it.
  const ownersDepend = op.resourceType === 'AWS::IAM::ManagedPolicy';
  if (!/(?:Policy|Permission|Listener|ListenerRule)$/.test(op.resourceType)) return targets;
  for (const record of [recordOf(records, op.logicalId), op.previousState]) {
    const attached = Object.entries(record?.properties ?? {}).filter(
      ([key]) => !GRANT_DOCUMENT_KEYS.has(key)
    );
    const named = new Set(stringsIn(attached).flatMap((text) => [...namesIn(text, text.length)]));
    const reads = stringDependencies(record?.dependencies);
    const attachedTo = reads.filter((id) => {
      const target = recordOf(records, id)?.physicalId;
      return typeof target === 'string' && named.has(target);
    });
    // A policy may name what it is on in its document alone.
    for (const id of attachedTo.length > 0 || ownersDepend ? attachedTo : reads) targets.add(id);
  }
  return targets;
}

export const serviceOf = (type: string): string => type.split('::').slice(0, 2).join('::');

/**
 * For each step of a wave, the earlier steps it waits for. Every pair that is ordered at all keeps
 * the order of the replay, so a wave never does what the one-at-a-time replay would not.
 */
export function waitsOf(
  wave: readonly ReplayStep[],
  edges: ReplayEdges,
  records: Records
): ReadonlyArray<ReadonlySet<number>> {
  const waits = wave.map(() => new Set<number>());
  const at = new Map<string, number[]>();
  wave.forEach(({ op }, i) => at.set(op.logicalId, [...(at.get(op.logicalId) ?? []), i]));
  const order = (a: number, b: number): void => {
    if (a !== b) waits[Math.max(a, b)]!.add(Math.min(a, b));
  };
  const orderIds = (a: string, b: string): void => {
    for (const i of at.get(a) ?? []) for (const j of at.get(b) ?? []) order(i, j);
  };
  const chain = (members: Iterable<number>): void => {
    const sorted = [...new Set(members)].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i++) order(sorted[i - 1]!, sorted[i]!);
  };

  for (const same of at.values()) chain(same);
  chain(wave.flatMap(({ op }, i) => (mayShareAnObject(op.resourceType) ? [i] : [])));
  const lowered = new Map<string, number[]>();
  wave.forEach(({ op }, i) => {
    if (op.changeType === 'CREATE') return;
    const { lowers, raises } = shiftOf(op, records);
    const limit = (name: string): string => JSON.stringify([serviceOf(op.resourceType), name]);
    for (const name of raises) for (const giver of lowered.get(limit(name)) ?? []) order(giver, i);
    for (const name of lowers) lowered.set(limit(name), [...(lowered.get(limit(name)) ?? []), i]);
  });
  const holders = new Map<string, number[]>();
  wave.forEach(({ op }, i) => {
    for (const id of [
      recordOf(records, op.logicalId)?.physicalId,
      op.physicalId,
      op.previousState?.physicalId,
    ]) {
      if (typeof id !== 'string' || id === '') continue;
      for (const name of new Set([
        comparableId(op.resourceType, id),
        ...secretNamesOf(id),
        ...pathNamesOf(id),
      ])) {
        const key = name.toLowerCase();
        holders.set(key, [...(holders.get(key) ?? []), i]);
      }
    }
  });
  for (const sharing of holders.values()) chain(sharing);
  const longest = Math.max(0, ...[...holders.keys()].map((key) => key.length));
  // A literal name or ARN is no recorded dependency, and two steps can write one attachment.
  wave.forEach(({ op }, i) => {
    const held = [recordOf(records, op.logicalId), op.previousState];
    for (const text of stringsIn(held.map((r) => [r?.properties, r?.observedProperties]))) {
      for (const id of namesIn(text, longest)) {
        for (const named of holders.get(id.toLowerCase()) ?? []) order(named, i);
      }
    }
  });
  for (const id of at.keys()) for (const other of edges.of(id)) orderIds(id, other);

  const uses = wave.map(
    ({ op }) =>
      new Set(
        [recordOf(records, op.logicalId), op.previousState].flatMap((r) =>
          stringDependencies(r?.dependencies)
        )
      )
  );
  const grants = wave.map(({ op }) => grantTargets(op, records));
  grants.forEach((targets, i) => {
    if (targets.size === 0) return;
    uses.forEach((used, j) => {
      if (grants[j]!.size === 0 && [...targets].some((id) => used.has(id))) order(i, j);
    });
  });

  const previous = new Map(wave.map(({ op }) => [op.logicalId, op.previousState]));
  const reached = nearestMemberDependencies(
    at.keys(),
    (id) => [
      ...stringDependencies(recordOf(records, id)?.dependencies),
      ...stringDependencies(previous.get(id)?.dependencies),
    ],
    (id) => at.has(id)
  );
  for (const [id, deps] of reached) for (const dep of deps) orderIds(id, dep);

  const own: Record<string, ResourceState> = {};
  for (const id of at.keys()) {
    const record = recordOf(records, id);
    if (record !== undefined) own[id] = record;
  }
  // By type alone: between reverts these would chain every pair of two common types.
  if (wave[0]?.op.changeType === 'CREATE') {
    for (const { before, after } of [
      ...computeImplicitDeleteEdges(own, { ...records }),
      ...advisoryTypePairEdges(own, new Map()).edges,
    ]) {
      orderIds(before, after);
    }
  }

  const left = new Map<string, number[]>();
  const taken = new Map<string, number[]>();
  wave.forEach(({ op }, i) => {
    if (op.changeType === 'CREATE') return;
    const slots = slotsOf(op, records);
    for (const v of slots.left) left.set(v, [...(left.get(v) ?? []), i]);
    for (const v of slots.taken) taken.set(v, [...(taken.get(v) ?? []), i]);
  });
  for (const [value, takers] of taken) {
    const leavers = left.get(value);
    if (leavers !== undefined) chain([...leavers, ...takers]);
  }

  const policies = wave.flatMap(({ op }, i) =>
    op.resourceType.startsWith('AWS::IAM::')
      ? [{ i, records: [recordOf(records, op.logicalId), op.previousState] }]
      : []
  );
  for (let a = 0; a < policies.length; a++) {
    for (let b = a + 1; b < policies.length; b++) {
      if (inlinePolicyRecordsCollide(policies[a]!.records, policies[b]!.records)) {
        order(policies[a]!.i, policies[b]!.i);
      }
    }
  }
  return waits;
}

/**
 * For each revert, by secret it reads, the earlier ones reading it: it starts once one of them
 * succeeded, which leaves the value in the cache, or all ended. Two lookups at once may get two
 * versions. A delete looks nothing up.
 */
export function earlierReadersOf(
  wave: readonly ReplayStep[],
  records: Records,
  region: string
): Array<readonly number[][]> {
  const readers = new Map<string, number[]>();
  return wave.map(({ op }, at) => {
    if (op.changeType === 'CREATE') return [];
    const lookups = new Set(
      [recordOf(records, op.logicalId), op.previousState].flatMap((record) => {
        const regions = recordedReferenceRegions(record);
        return stringsIn(record?.properties)
          .flatMap(dynamicReferenceTokens)
          .map((token) =>
            JSON.stringify([token, canonicalizeRegion(regions?.get(token) ?? region)])
          );
      })
    );
    return [...lookups].flatMap((lookup) => {
      const before = readers.get(lookup) ?? [];
      readers.set(lookup, [...before, at]);
      return before.length > 0 ? [before] : [];
    });
  });
}

/**
 * How a step ended. `early`: it failed while others ran, and runs once more behind every step ahead
 * of it in the replay and the ones running now, as the one-at-a-time replay would have run it.
 */
export type WaveStepEnd = 'done' | 'incomplete' | 'early';

/**
 * Runs each step once what it waits for has returned, at most `limit` at a time, the earliest
 * first, a step that ended `early` twice. False when an interrupt kept a step from starting; an error a step throws is rethrown
 * once the running ones have returned.
 */
export async function runWave(
  waits: ReadonlyArray<ReadonlySet<number>>,
  readers: ReadonlyArray<readonly number[][]>,
  concurrency: number | undefined,
  interrupted: () => boolean,
  /** `beside`: whether another step ran while this one did. */
  run: (at: number, beside: () => boolean) => Promise<WaveStepEnd>
): Promise<boolean> {
  const after: Array<ReadonlySet<number>> = [...waits];
  const limit = Math.max(1, concurrency ?? DEFAULT_REPLAY_CONCURRENCY);
  const open = new Set(waits.keys());
  const done = new Set<number>();
  const succeeded = new Set<number>();
  const mayRead = (before: readonly number[]): boolean =>
    before.some((r) => succeeded.has(r)) || before.every((r) => done.has(r));
  const allBefore = (at: number): number[] => [...waits.keys()].slice(0, at);
  const running = new Map<number, Promise<void>>();
  const besides = new Map<number, ReadonlyMap<number, Promise<void>>>();
  const stillBeside = (at: number): boolean =>
    [...(besides.get(at) ?? [])].some(([other, was]) => running.get(other) === was);
  let starts = 0;
  const errors: unknown[] = [];
  for (;;) {
    for (const at of open) {
      if (running.size >= limit || errors.length > 0 || interrupted()) break;
      if (![...after[at]!].every((w) => done.has(w)) || !readers[at]!.every(mayRead)) continue;
      if (stillBeside(at)) continue;
      open.delete(at);
      const alone = running.size === 0;
      const start = ++starts;
      running.set(
        at,
        run(at, () => !alone || starts !== start)
          .catch((error: unknown): WaveStepEnd => {
            errors.push(error);
            return 'incomplete';
          })
          .then((end) => {
            running.delete(at);
            if (end === 'early') {
              after[at] = new Set(allBefore(at));
              besides.set(at, new Map(running));
              open.add(at);
              return;
            }
            done.add(at);
            if (end === 'done') succeeded.add(at);
          })
      );
    }
    if (running.size === 0) break;
    await Promise.race(running.values());
  }
  if (errors.length > 0) throw errors[0];
  return open.size === 0;
}

/** Steps that run together each count on their own, or one would read another's failure as its own. */
export async function withOwnCounts(
  result: RollbackReplayResult,
  run: (counts: RollbackReplayResult) => Promise<void | 'not-sent'>
): Promise<WaveStepEnd> {
  const own = { ...result, failures: 0, warnings: 0, skipped: 0, interrupted: false };
  try {
    const end = await run(own);
    // One not sent left no secret value in the cache for the steps that read it too.
    return end !== 'not-sent' && own.failures === 0 && own.skipped === 0 ? 'done' : 'incomplete';
  } finally {
    result.failures += own.failures;
    result.warnings += own.warnings;
    result.skipped += own.skipped;
    result.interrupted ||= own.interrupted;
  }
}

function timedOut(error: unknown): boolean {
  for (
    let link = error, depth = 0;
    link instanceof Error && depth < 10;
    link = link.cause, depth++
  ) {
    if (link instanceof ResourceTimeoutError || link instanceof ResourceDeadlineStoppedError)
      return true;
  }
  return false;
}

/** AWS refused the step and applied nothing, so sending it again applies it once. */
export function refusedOutright(error: unknown): boolean {
  return !(
    timedOut(error) ||
    isAmbiguousOutcomeError(error) ||
    isWaitAbandonedError(error) ||
    isExpiredCredentialsError(error)
  );
}

/**
 * Takes a failure the step is to run again for: it is then neither told nor counted. Should it not
 * run again after all, `tell` reports the failure and `failed` notes the step as failed.
 */
export type RunAgain = (error: unknown, tell: () => void, failed: () => void) => boolean;

/** Runs the steps of `wave`; false when an interrupt kept one from running. */
export async function runWaveSteps(
  wave: readonly ReplayStep[],
  edges: ReplayEdges,
  records: Records,
  result: RollbackReplayResult,
  options: { concurrency?: number | undefined; isInterrupted?: (() => boolean) | undefined },
  { logger, region }: { logger: Logger; region: string },
  step: (
    op: CompletedOperation,
    counts: RollbackReplayResult,
    again: RunAgain
  ) => Promise<void | 'not-sent'>
): Promise<boolean> {
  const interrupted = (): boolean => result.interrupted || options.isInterrupted?.() === true;
  const untold = new Map<number, () => void>();
  try {
    return await runWave(
      waitsOf(wave, edges, records),
      earlierReadersOf(wave, records, region),
      options.concurrency,
      interrupted,
      async (at, beside) => {
        const { op } = wave[at]!;
        const ranBefore = untold.delete(at);
        const before = recordOf(records, op.logicalId);
        const end = await withOwnCounts(result, (counts) =>
          step(op, counts, (error, tell, failed) => {
            if (ranBefore || !beside() || interrupted() || !refusedOutright(error)) return false;
            // The failure changed the record: a second run would compare against that and do nothing.
            if (recordOf(records, op.logicalId) !== before) return false;
            untold.set(at, () => {
              tell();
              failed();
              result.failures++;
            });
            counts.warnings = 0;
            logger.info(
              safeMsg`  Rollback: ${shownLogicalId(op.logicalId)} could not be rolled back beside other resources; trying again after them`
            );
            return true;
          })
        );
        return untold.has(at) ? 'early' : end;
      }
    );
  } finally {
    for (const tell of untold.values()) tell();
  }
}
