import type { SecretResend } from '../../types/state/resource-state.js';
import { withSecretResends } from '../secret-resends.js';
import { movedKeysOf, type JournaledSecretMove } from './secret-moves.js';
import { holdsMaskLeaf, isMaskRun } from '../secret-redaction/recorded-secrecy.js';
import { underDeclaredKeys } from '../../provisioning/readback-key-aliases.js';
import { isMaskedPlaceholderAt } from '../../provisioning/cloud-control/read-masked-members.js';
import type { ResourceState } from '../../types/state.js';
import { CdkdError } from '../../utils/error-handler.js';
import { cdkdRemedy, plainOrDescribed, proseQuoted } from '../../utils/pasteable-command.js';
import {
  isMarkedCoordinate,
  maskAtCoordinates,
  maskReadbackAtCoordinates,
  maskedLeafCoordinatesOf,
  maskWholeValue,
  noEchoLeavesOf,
  readbackPathFor,
  recordLogOnlyParameterValue,
  recordNoEchoParameterFreshValue,
  canonicalCoordinates,
  valueAtCoordinate,
  SECRET_MASK,
  type NoEchoCoordinate,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import { canonicalJson } from '../secret-redaction/noecho-leaves.js';
import {
  METHOD_RESPONSE_PATHS,
  hasResponseIdentities,
  statusCodeKeyedListAt,
} from '../secret-redaction/identity-keys.js';
import { markNonRetryable } from '../retryable-errors.js';
import { shownLogicalId } from './messages.js';
import { type ReadDenial, grantSentence, readDenialOf } from '../deploy-value-equality.js';
import type { RollbackExecutorContext } from './types.js';
import {
  maskedPropertyFingerprint,
  maskedPropertyFingerprintsOf,
} from '../masked-property-fingerprints.js';
import { createOnlyCredentialAttributesOf } from '../../provisioning/create-only-credential-attributes.js';
import { withGuardReadRetry } from '../guard-read-retry.js';

const SECRETS_MANAGER_SECRET_TYPE = 'AWS::SecretsManager::Secret';

export const NOECHO_REPLAY_READBACK_TIMEOUT_MS = 30_000;

export interface NoEchoReplaySubstitution {
  readonly desired: Record<string, unknown> | undefined;
  readonly onPreviousSide: (
    bag: Record<string, unknown> | undefined
  ) => Record<string, unknown> | undefined;
  readonly inert: readonly NoEchoCoordinate[];
  readonly substituted: readonly SubstitutedLeaf[];
}

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

type ReadFailure = 'not-readable' | 'read-failed';
interface FailedRead {
  readonly failure: ReadFailure;
  readonly denied?: ReadDenial;
}

interface ReplayedUpdate {
  readonly secretMoves?: Readonly<Record<string, JournaledSecretMove>> | undefined;
  /** Set on a failed update only: whether AWS applied it is not known. */
  readonly attemptedProperties?: Record<string, unknown> | undefined;
}

export interface SubstitutedLeaf {
  readonly coordinate: NoEchoCoordinate;
  readonly value: unknown;
}

function coordinatePath(coordinate: NoEchoCoordinate): string {
  let path = '';
  for (const segment of coordinate) {
    path += typeof segment === 'number' ? `[${segment}]` : path === '' ? segment : `.${segment}`;
  }
  return path;
}

function shownPaths(coordinates: readonly NoEchoCoordinate[]): string {
  return coordinates
    .map((coordinate) => plainOrDescribed(coordinatePath(coordinate), 'property path'))
    .join(', ');
}

const RETURNED_ONCE =
  `If the value is one a resource returns only while it is created or updated (a NoEcho attribute ` +
  `of a custom resource, the secret of an access key), change a property of that resource in the ` +
  `same deploy (a nonce, the key's Serial), or the deploy cannot read the value either.`;

function unreadableNoEchoLeafRefusal(
  logicalId: string,
  coordinates: readonly NoEchoCoordinate[],
  failure: ReadFailure,
  denied?: ReadDenial
): CdkdError {
  const why =
    failure === 'read-failed'
      ? 'reading the resource back from AWS failed, so cdkd could not learn the value AWS holds ' +
        (denied !== undefined
          ? `there (${grantSentence(denied)} the rollback)`
          : 'there (re-running the rollback retries the read)')
      : 'cdkd cannot read the value AWS holds there (the property is write-only, AWS does not ' +
        'return it, or cdkd has no readback for this resource type)';
  return markNonRetryable(
    new CdkdError(
      `Cannot roll ${shownLogicalId(logicalId)} back: its recorded baseline holds a NoEcho value ` +
        `only as the redaction mask ('${SECRET_MASK}') at ${shownPaths(coordinates)}, and ${why}. ` +
        `cdkd sent nothing rather than write the mask to the live resource. Restore the property ` +
        `with ${proseQuoted(cdkdRemedy('cdkd deploy'))}, which sends the NoEcho parameter's value again. ${RETURNED_ONCE}`,
      'ROLLBACK_REDACTED_BASELINE'
    )
  );
}

/** The journal of an older cdkd names no moved property; the saved records then tell. */
function movedKeyTest(
  op: ReplayedUpdate,
  baseline: ResourceState,
  live: ResourceState,
  inMemory: boolean
): (key: string) => boolean {
  const journaled = movedKeysOf(op);
  if (journaled !== undefined) return (key) => journaled.includes(key);
  // Those records hold plain text and carry no fingerprint yet.
  if (inMemory) return () => false;
  const before = maskedPropertyFingerprintsOf(baseline);
  const after = maskedPropertyFingerprintsOf(live);
  return (key) =>
    (before.has(key) && after.has(key) && before.get(key) !== after.get(key)) ||
    (Object.hasOwn(live.properties ?? {}, key) && !holdsMaskLeaf(live.properties[key]));
}

function movedLeafRefusal(logicalId: string, coordinates: readonly NoEchoCoordinate[]): CdkdError {
  return markNonRetryable(
    new CdkdError(
      `Cannot roll ${shownLogicalId(logicalId)} back: the deploy changed ` +
        `${shownPaths(coordinates)}, and its recorded baseline holds the earlier value only as ` +
        `the redaction mask ('${SECRET_MASK}'). AWS now holds the new value, so cdkd cannot read ` +
        `the earlier one back and sent nothing. Restore the property with ` +
        `${proseQuoted(cdkdRemedy('cdkd deploy'))} of the earlier template, which sends its value again. ${RETURNED_ONCE}`,
      'ROLLBACK_REDACTED_BASELINE'
    )
  );
}

/** What a restore line adds for properties that were sent the value AWS holds now. */
export function sentNowNote(
  keys: ReadonlySet<string>,
  substituted: readonly SubstitutedLeaf[]
): string {
  const paths = [
    ...new Set([
      ...[...keys].map((key) => shownPaths([[key]])),
      ...substituted.map(({ coordinate }) => shownPaths([coordinate])),
    ]),
  ].sort();
  if (paths.length === 0) return '';
  return (
    `; ${paths.join(', ')} ${paths.length === 1 ? 'keeps' : 'keep'} the value AWS holds now, ` +
    `because state records the earlier one only as '${SECRET_MASK}'`
  );
}

export function refuseMarkedNoEchoRecreate(
  props: Record<string, unknown> | undefined,
  marked: readonly NoEchoCoordinate[] | undefined,
  logicalId: string
): void {
  if (props === undefined || marked === undefined || marked.length === 0) return;
  const masked = maskedLeafCoordinatesOf(props);
  if (masked.length === 0 || !masksOnlyAt(props, marked)) return;
  const shown = marked.filter((outer) =>
    masked.some((inner) => isMarkedCoordinate(inner, [outer]))
  );
  throw new CdkdError(
    `Cannot re-create ${shownLogicalId(logicalId)} while reversing its replacement: its recorded ` +
      `baseline holds a NoEcho value only as the redaction mask ('${SECRET_MASK}') at ` +
      `${shownPaths(shown)}, and there is no live resource to read that value back from, so cdkd ` +
      `sent nothing rather than create the resource with the mask. Restore the stack with ` +
      `${proseQuoted(cdkdRemedy('cdkd deploy'))}, which sends the NoEcho parameter's value again.`,
    'ROLLBACK_REDACTED_BASELINE'
  );
}

export function masksOnlyAt(
  props: Record<string, unknown>,
  marked: readonly NoEchoCoordinate[]
): boolean {
  return maskedLeafCoordinatesOf(props).every((c) => isMarkedCoordinate(c, marked));
}

function holdsPlaceholder(value: unknown): boolean {
  if (typeof value === 'string') return isMaskRun(value);
  if (Array.isArray(value)) return value.some(holdsPlaceholder);
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(holdsPlaceholder);
  }
  return false;
}

function replaceAtCoordinate<T>(bag: T, coordinate: NoEchoCoordinate, value: unknown): T {
  if (coordinate.length === 0) return value as T;
  const clone = (node: unknown): unknown =>
    Array.isArray(node)
      ? [...(node as unknown[])]
      : node !== null && typeof node === 'object'
        ? { ...(node as Record<string, unknown>) }
        : node;
  const root = clone(bag) as Record<string | number, unknown>;
  let node = root;
  for (let i = 0; i < coordinate.length - 1; i++) {
    const segment = coordinate[i]!;
    const next = clone(node[segment]) as Record<string | number, unknown>;
    node[segment] = next;
    node = next;
  }
  const last = coordinate[coordinate.length - 1]!;
  // `defineProperty`, not assignment: `__proto__` can be an own key of a parsed bag.
  Object.defineProperty(node, last, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return root as T;
}

async function readLive(
  live: ResourceState,
  baseline: ResourceState,
  marked: readonly NoEchoCoordinate[],
  logicalId: string,
  ctx: RollbackExecutorContext
): Promise<{ live: Record<string, unknown> } | FailedRead> {
  let readCurrentState;
  try {
    const { provider } = ctx.providerRegistry.getProviderFor({
      resourceType: live.resourceType,
      provisionedBy: live.provisionedBy,
    });
    readCurrentState = provider.readCurrentState?.bind(provider);
  } catch {
    return { failure: 'not-readable' };
  }
  if (readCurrentState === undefined) return { failure: 'not-readable' };
  // Mask the live record (by index and identity pairing): it may hold the resolved value, and an
  // echoing provider must not return it.
  const handed = maskReadbackAtCoordinates(
    maskAtCoordinates(live.properties ?? {}, [...marked, ...(noEchoLeavesOf(live) ?? [])]),
    baseline.properties,
    marked,
    baseline.resourceType
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Throttles retry inside the deadline; the retry prints nothing, since the error could echo the
  // value.
  const done = new AbortController();
  try {
    const result = await Promise.race([
      withGuardReadRetry(
        () => readCurrentState(live.physicalId, logicalId, live.resourceType, handed),
        logicalId,
        { signal: done.signal, silent: true }
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('readback timed out')),
          NOECHO_REPLAY_READBACK_TIMEOUT_MS
        );
      }),
    ]);
    if (result === undefined || result === null || typeof result !== 'object') {
      return { failure: 'not-readable' };
    }
    return { live: underDeclaredKeys(live.resourceType, baseline.properties, result) };
  } catch (error) {
    // Never print the error: its message could echo the value.
    const denied = readDenialOf(error);
    return { failure: 'read-failed', ...(denied !== undefined && { denied }) };
  } finally {
    done.abort();
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function substituteMarkedNoEchoLeaves(input: {
  desired: Record<string, unknown> | undefined;
  op: ReplayedUpdate;
  baseline: ResourceState;
  live: ResourceState;
  logicalId: string;
  ctx: RollbackExecutorContext;
  secrets: RecordedSecretValues;
  routedVia: readonly (string | undefined)[];
  stackName: string;
  stateResources?: Readonly<Record<string, ResourceState>> | undefined;
}): Promise<NoEchoReplaySubstitution> {
  const { desired, baseline, live, logicalId, ctx, secrets, routedVia, stackName } = input;
  // The Method provider derives DELETE targets from previousProperties: a masked or ambiguous code
  // must never reach the first child operation.
  const checkedResponses = (
    bag: Record<string, unknown> | undefined,
    replacing: readonly NoEchoCoordinate[] = []
  ) => {
    if (bag === undefined || live.resourceType !== 'AWS::ApiGateway::Method') return bag;
    for (const path of METHOD_RESPONSE_PATHS) {
      const list = valueAtCoordinate(bag, path);
      if (
        !isMarkedCoordinate(path, replacing) &&
        (list === undefined || hasResponseIdentities(list))
      )
        continue;
      throw markNonRetryable(
        new CdkdError(
          `Cannot roll ${shownLogicalId(logicalId)} back: ${path.join('.')} has no unambiguous StatusCode for each response. ` +
            `cdkd sent no update. Restore the responses with ${proseQuoted(cdkdRemedy('cdkd deploy'))} using distinct, unmasked status codes.`,
          'ROLLBACK_REDACTED_BASELINE'
        )
      );
    }
    return bag;
  };
  const identity: NoEchoReplaySubstitution = {
    desired,
    onPreviousSide: checkedResponses,
    inert: [],
    substituted: [],
  };
  if (desired === undefined) return identity;
  const pending = (noEchoLeavesOf(baseline) ?? []).filter((coordinate) =>
    holdsMaskLeaf(valueAtCoordinate(desired, coordinate))
  );
  if (pending.length === 0) return identity;
  // Substituting a whole list would copy the current response codes over the old ones, silently
  // keeping additions and removals.
  checkedResponses(desired, pending);
  // The nested row's mask is inert, but not on a Cloud Control route, which would send the row's
  // properties.
  if (
    live.resourceType === NESTED_STACK_TYPE &&
    baseline.resourceType === NESTED_STACK_TYPE &&
    live.provisionedBy !== 'cc-api' &&
    !routedVia.includes('cc-api')
  ) {
    return { ...identity, inert: pending };
  }
  // DescribeSecret omits SecretString, so an unsent access-key-secret GetAtt is inert here; never
  // on Cloud Control, which would send it.
  if (
    live.resourceType === SECRETS_MANAGER_SECRET_TYPE &&
    baseline.resourceType === SECRETS_MANAGER_SECRET_TYPE &&
    live.provisionedBy !== 'cc-api' &&
    !routedVia.includes('cc-api') &&
    pending.length === 1 &&
    pending[0]!.length === 1 &&
    pending[0]![0] === 'SecretString' &&
    holdsMaskLeaf(valueAtCoordinate(live.properties, ['SecretString'])) &&
    valueAtCoordinate(live.properties, ['SecretString']) ===
      valueAtCoordinate(desired, ['SecretString']) &&
    readsAccessKeySecretAlone(
      baseline,
      live,
      input.stateResources,
      ctx.liveRecordsInMemory === true
    )
  ) {
    return { ...identity, inert: pending };
  }
  const movedKey = movedKeyTest(input.op, baseline, live, ctx.liveRecordsInMemory === true);
  const moved = pending.filter((coordinate) => movedKey(String(coordinate[0])));
  // A failed update may not have reached AWS; its attempted value tells the two apart.
  const attemptedAt = (coordinate: NoEchoCoordinate): unknown =>
    valueAtCoordinate(input.op.attemptedProperties, coordinate);
  const undecidable = moved.filter((coordinate) => {
    // The property reads as before, and AWS may have refused it: what AWS holds goes back.
    if (
      input.op.attemptedProperties !== undefined &&
      input.op.secretMoves?.[String(coordinate[0])] === 'producer'
    )
      return false;
    const attempted = attemptedAt(coordinate);
    return attempted === undefined || holdsMaskLeaf(attempted);
  });
  if (undecidable.length > 0) throw movedLeafRefusal(logicalId, undecidable);
  const read = await readLive(live, baseline, pending, logicalId, ctx);
  if ('failure' in read) {
    throw unreadableNoEchoLeafRefusal(logicalId, pending, read.failure, read.denied);
  }
  const values: Array<{ coordinate: NoEchoCoordinate; value: unknown }> = [];
  const unreadable: NoEchoCoordinate[] = [];
  for (const coordinate of pending) {
    const path = readbackPathFor(read.live, baseline.properties, coordinate, baseline.resourceType);
    const value =
      path !== undefined && path.length === coordinate.length
        ? valueAtCoordinate(read.live, path)
        : undefined;
    if (
      value === undefined ||
      value === null ||
      holdsPlaceholder(value) ||
      (path !== undefined && isMaskedPlaceholderAt(live.resourceType, path.map(String), value))
    ) {
      unreadable.push(coordinate);
      continue;
    }
    values.push({ coordinate, value });
  }
  if (unreadable.length > 0)
    throw unreadableNoEchoLeafRefusal(logicalId, unreadable, 'not-readable');
  const applied = values.filter(
    ({ coordinate, value }) =>
      moved.includes(coordinate) &&
      canonicalJson(scalarText(attemptedAt(coordinate))) === canonicalJson(scalarText(value))
  );
  if (applied.length > 0) {
    throw movedLeafRefusal(
      logicalId,
      applied.map(({ coordinate }) => coordinate)
    );
  }
  let substituted: Record<string, unknown> = desired;
  for (const { coordinate, value } of values) {
    for (const leaf of loggableLeavesOf(value)) recordLogOnlyParameterValue(secrets, leaf);
    recordNoEchoParameterFreshValue(value, secrets, new Set([ctx.region, stackName]));
    substituted = replaceAtCoordinate(substituted, coordinate, value);
  }
  return {
    inert: [],
    substituted: values,
    desired: substituted,
    onPreviousSide: (previous) => {
      const bag = checkedResponses(previous);
      if (bag === undefined) return bag;
      const masked = maskedLeafCoordinatesOf(bag);
      if (!masked.length) return bag;
      let out = bag;
      for (const { coordinate, value } of values) {
        const list = coordinate.findIndex((part) => typeof part === 'number');
        const target =
          list >= 0 &&
          statusCodeKeyedListAt(baseline.resourceType, coordinate.slice(0, list)).length
            ? readbackPathFor(bag, baseline.properties, coordinate, baseline.resourceType)
            : coordinate;
        if (
          target?.length === coordinate.length &&
          masked.some((leaf) => isMarkedCoordinate(leaf, [target]))
        ) {
          out = replaceAtCoordinate(out, target, value);
        }
      }
      return out;
    },
  };
}

const scalarText = (value: unknown): unknown =>
  typeof value === 'number' || typeof value === 'boolean' ? String(value) : value;

function loggableLeavesOf(value: unknown): unknown[] {
  if (value === null || typeof value !== 'object') return [value];
  if (Array.isArray(value)) {
    return value.every((item) => item === null || typeof item !== 'object')
      ? [value]
      : value.flatMap(loggableLeavesOf);
  }
  return Object.values(value as Record<string, unknown>).flatMap(loggableLeavesOf);
}

function declaredNoEchoAttributeNames(record: ResourceState): string[] {
  const field = (record as { noEchoAttributeNames?: unknown }).noEchoAttributeNames;
  return Array.isArray(field)
    ? field.filter((name): name is string => typeof name === 'string')
    : [];
}

/**
 * Masks by position: the value arm cannot mask numbers or short values, and providers can return
 * what AWS holds.
 */
export function maskRestoredNoEchoRecord(
  restored: ResourceState,
  baseline: ResourceState,
  substituted: readonly SubstitutedLeaf[] = [],
  /** Of a failed update: AWS may have applied it, so the next deploy sends what it held here. */
  failedMoves: Readonly<Record<string, JournaledSecretMove>> = {}
): ResourceState {
  const record = withSecretResends(
    restored,
    [...new Set(substituted.map(({ coordinate }) => String(coordinate[0])))]
      .filter((key) => Object.hasOwn(failedMoves, key))
      .map((key): [string, SecretResend] => [key, { move: 'unknown' }])
  );
  const marked = noEchoLeavesOf(baseline) ?? [];
  const names = declaredNoEchoAttributeNames(baseline);
  if (marked.length === 0 && names.length === 0 && substituted.length === 0) return record;
  const echoes = (name: string, value: unknown): boolean =>
    value !== record.physicalId &&
    substituted.some(
      (leaf) => leaf.coordinate[0] === name && canonicalJson(leaf.value) === canonicalJson(value)
    );
  let attributes = record.attributes;
  if (attributes !== undefined && attributes !== null && typeof attributes === 'object') {
    for (const [name, value] of Object.entries(attributes)) {
      if (!names.includes(name) && !echoes(name, value)) continue;
      attributes = replaceAtCoordinate(attributes, [name], maskWholeValue(value));
    }
  }
  const positioned = marked.map((coordinate) => {
    const list = coordinate.findIndex((segment) => typeof segment === 'number');
    if (list < 0 || !statusCodeKeyedListAt(baseline.resourceType, coordinate.slice(0, list)).length)
      return coordinate;
    const target = readbackPathFor(
      record.properties,
      baseline.properties,
      coordinate,
      baseline.resourceType
    );
    // A shorter path would mask the entire list even on an identical replay; only the
    // reshaped-list arm may widen a mask.
    return target && target.length === coordinate.length ? target : coordinate;
  });
  const byIndex = maskAtCoordinates(record.properties, positioned);
  const reshaped = marked.filter((coordinate) => {
    const list = coordinate.findIndex((segment) => typeof segment === 'number');
    if (list < 0) return false;
    const path = coordinate.slice(0, list);
    return (
      canonicalJson(valueAtCoordinate(byIndex, path)) !==
      canonicalJson(valueAtCoordinate(baseline.properties, path))
    );
  });
  const properties =
    reshaped.length === 0
      ? byIndex
      : maskReadbackAtCoordinates(byIndex, baseline.properties, reshaped, baseline.resourceType);
  // A list masked whole must be listed by its own path: drift and export read an unlisted mask as
  // another kind.
  const widened = reshaped
    .map((coordinate) =>
      readbackPathFor(byIndex, baseline.properties, coordinate, baseline.resourceType)
    )
    .filter(
      (path, i): path is NoEchoCoordinate => path !== undefined && path.length < reshaped[i]!.length
    );
  const leaves =
    widened.length === 0 && positioned.every((leaf, i) => leaf === marked[i])
      ? baseline.noEchoLeaves
      : canonicalCoordinates([...positioned, ...widened]);
  return {
    ...record,
    properties,
    ...(attributes !== record.attributes && { attributes }),
    ...(leaves !== undefined && { noEchoLeaves: leaves }),
  };
}

function readsAccessKeySecretAlone(
  baseline: ResourceState,
  live: ResourceState,
  resources: Readonly<Record<string, ResourceState>> | undefined,
  liveInMemory: boolean
): boolean {
  if (resources === undefined) return false;
  const before = maskedPropertyFingerprintsOf(baseline).get('SecretString');
  // The in-memory live record has no fingerprint yet (the save writes it); a saved one must carry
  // a match.
  const after = maskedPropertyFingerprintsOf(live).get('SecretString');
  if (before === undefined) return false;
  if (after === undefined ? !liveInMemory : before !== after) return false;
  const liveDependencies = Array.isArray(live.dependencies) ? live.dependencies : [];
  const producers = (Array.isArray(baseline.dependencies) ? baseline.dependencies : []).filter(
    (producer) => liveDependencies.includes(producer)
  );
  for (const producer of producers) {
    if (typeof producer !== 'string' || !Object.hasOwn(resources, producer)) continue;
    for (const attribute of createOnlyCredentialAttributesOf(resources[producer]?.resourceType)) {
      const spellings = [
        { 'Fn::GetAtt': [producer, attribute] },
        { 'Fn::GetAtt': `${producer}.${attribute}` },
      ];
      if (spellings.some((spelling) => maskedPropertyFingerprint(spelling) === before)) return true;
    }
  }
  return false;
}
