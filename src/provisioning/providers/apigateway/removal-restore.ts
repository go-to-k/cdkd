import type { UpdateContext } from '../../../types/resource.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import {
  isPlainObjectBlock,
  methodSettingKey,
  METHOD_SETTING_PATCH_FIELDS,
  type CfnStageMethodSetting,
} from './shared.js';

/**
 * go-to-k/cdkd#7538: the properties an `AWS::ApiGateway::Authorizer` or
 * `AWS::ApiGateway::Stage` update keeps when a template removes them.
 *
 * A TEMPLATE removal sends nothing: CloudFormation updates both in place and
 * keeps the live value (real CloudFormation A/B, us-east-1: a TOKEN
 * authorizer kept its TTL, validation expression, credentials, auth type and
 * identity source; a stage kept its access logging, cache cluster, canary,
 * client certificate, description, documentation version and tracing). So a
 * record without one says nothing about what AWS held before a failed deploy,
 * and:
 *
 * - a template update (`kind: 'template'`) diffs the removed key as unchanged;
 * - only a rollback revert (`replayingState`) of a failed deploy that
 *   declared it sends anything for an absent desired side — what AWS held
 *   after the RESTORED record's deploy, read from its `observedProperties`
 *   (`UpdateContext.restoredObservedProperties`). A snapshot WITHOUT the key
 *   is AWS holding none (the readers emit these only while set, or as the
 *   `''` placeholder), so the update's own reset arm runs;
 * - no snapshot (a record older than the capture), or an unusable / redacted
 *   value: send nothing and say so — `replayingState` alone never licenses
 *   changing the live value;
 * - a `cdkd drift --revert` (`desiredFromAwsReadback`) is left alone: its
 *   desired bag is a readback, where an absent key is AWS holding none.
 *
 * One deliberate departure (maintainer decision on #7538): a kept REFERENCE
 * whose referent this same deploy deletes from the stack — the stage's
 * `ClientCertificateId` with its `AWS::ApiGateway::ClientCertificate`, its
 * `CanarySetting` with the canary's `AWS::ApiGateway::Deployment` — is
 * DETACHED (the update's reset arm runs). API Gateway refuses to delete a
 * certificate or deployment a stage still references; CloudFormation's
 * cleanup then fails (certificate) or reports success (deployment) and leaves
 * the referent live outside the stack (real CloudFormation A/B, us-east-1).
 * Detaching is what the user asked for and what cdkd did before #7538. Only a
 * referent that is a record of this stack, deleted by this deploy
 * (`UpdateContext.removedInThisDeploy`); one referenced from outside is kept.
 */

/** How the update reached `update()`. */
export type KeepMode =
  | {
      readonly kind: 'template';
      readonly removedInThisDeploy?: UpdateContext['removedInThisDeploy'];
      readonly recordObservedProperties?: UpdateContext['recordObservedProperties'];
    }
  | { readonly kind: 'readback' }
  | {
      readonly kind: 'replay';
      readonly restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
      readonly warn: (message: string) => void;
    };

export function keepModeOf(
  context: UpdateContext | undefined,
  warn: (message: string) => void
): KeepMode {
  if (context?.replayingState === true) {
    return { kind: 'replay', restoredObservedProperties: context.restoredObservedProperties, warn };
  }
  if (context?.desiredFromAwsReadback === true) return { kind: 'readback' };
  return context?.removedInThisDeploy !== undefined
    ? {
        kind: 'template',
        removedInThisDeploy: context.removedInThisDeploy,
        recordObservedProperties: context.recordObservedProperties,
      }
    : { kind: 'template' };
}

/** A snapshot value's shape check, per kept property. */
type SnapshotCheck = (value: unknown) => boolean;

const isString: SnapshotCheck = (value) => typeof value === 'string';
const isBoolean: SnapshotCheck = (value) => typeof value === 'boolean';

/** API Gateway's TTL range: 0 to 3600 seconds. */
const isTtl: SnapshotCheck = (value) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 3600;

/** A block whose listed members, when present, pass their checks, and nothing else. */
function blockOf(members: Readonly<Record<string, SnapshotCheck>>): SnapshotCheck {
  return (value) =>
    isPlainObjectBlock(value) &&
    Object.entries(value).every(([key, member]) => {
      const check = Object.hasOwn(members, key) ? members[key] : undefined;
      return check !== undefined && check(member);
    });
}

const isStringMap: SnapshotCheck = (value) =>
  isPlainObjectBlock(value) && Object.values(value).every((v) => typeof v === 'string');

export const AUTHORIZER_KEPT_ON_REMOVAL: Readonly<Record<string, SnapshotCheck>> = {
  AuthType: isString,
  AuthorizerCredentials: isString,
  AuthorizerResultTtlInSeconds: isTtl,
  IdentitySource: isString,
  IdentityValidationExpression: isString,
};

export const STAGE_KEPT_ON_REMOVAL: Readonly<Record<string, SnapshotCheck>> = {
  AccessLogSetting: blockOf({ DestinationArn: isString, Format: isString }),
  CacheClusterEnabled: isBoolean,
  CanarySetting: blockOf({
    DeploymentId: isString,
    PercentTraffic: (value) => typeof value === 'number' && value >= 0 && value <= 100,
    StageVariableOverrides: isStringMap,
    UseStageCache: isBoolean,
  }),
  ClientCertificateId: isString,
  Description: isString,
  DocumentationVersion: isString,
  TracingEnabled: isBoolean,
};

/**
 * Whether the kept `value` of `key` names a referent `removed` deletes from
 * this stack: the stage's client certificate, or its canary's deployment on
 * the same REST API.
 */
type ReferentCheck = (
  value: unknown,
  previousProperties: Readonly<Record<string, unknown>>,
  removed: NonNullable<UpdateContext['removedInThisDeploy']>
) => boolean;

export const STAGE_REFERENTS: Readonly<Record<string, ReferentCheck>> = {
  ClientCertificateId: (value, _previous, removed) =>
    typeof value === 'string' && removed('AWS::ApiGateway::ClientCertificate', value) !== undefined,
  CanarySetting: (value, previous, removed) => {
    const deploymentId = isPlainObjectBlock(value) ? value['DeploymentId'] : undefined;
    if (typeof deploymentId !== 'string') return false;
    const deployment = removed('AWS::ApiGateway::Deployment', deploymentId);
    return deployment !== undefined && deployment['RestApiId'] === previous['RestApiId'];
  },
};

/**
 * The detach a stage update sends for a reference its template removed in an
 * EARLIER deploy (neither side declares it; the record's observed value holds
 * it) whose referent this deploy deletes. The diffs never see such a key, and
 * the referent's delete runs after every update, so detaching here keeps the
 * update's own observed capture true (`stage-referent-detach.ts` covers a
 * stage this deploy does not update).
 */
export function keptReferentDetachOps(
  desired: Readonly<Record<string, unknown>>,
  previousProperties: Readonly<Record<string, unknown>>,
  mode: KeepMode
): Array<{ op: 'replace' | 'remove'; path: string; value?: string }> {
  if (mode.kind !== 'template') return [];
  const { removedInThisDeploy: removed, recordObservedProperties: observed } = mode;
  if (removed === undefined || observed === undefined) return [];
  const ops: Array<{ op: 'replace' | 'remove'; path: string; value?: string }> = [];
  for (const [key, referent] of Object.entries(STAGE_REFERENTS)) {
    if (desired[key] !== undefined || previousProperties[key] !== undefined) continue;
    if (!referent(observed[key], previousProperties, removed)) continue;
    ops.push(
      key === 'ClientCertificateId'
        ? { op: 'replace', path: '/clientCertificateId', value: '' }
        : { op: 'remove', path: '/canarySettings' }
    );
  }
  return ops;
}

/**
 * The desired bag the update diffs against `previousProperties`: `properties`
 * with each kept key it omits, while the previous side declares it, set to
 * the value to hold — the previous side's (nothing sent) or, on a rollback
 * revert, the snapshot's (absent from the snapshot: left absent, the reset).
 *
 * @param label `<logicalId> (<resource type>)`, for the warning.
 */
export function withKeptRemovals(
  kept: Readonly<Record<string, SnapshotCheck>>,
  properties: Readonly<Record<string, unknown>>,
  previousProperties: Readonly<Record<string, unknown>>,
  mode: KeepMode,
  label: string,
  referents: Readonly<Record<string, ReferentCheck>> = {}
): Record<string, unknown> {
  const desired: Record<string, unknown> = { ...properties };
  if (mode.kind === 'readback') return desired;
  for (const [key, check] of Object.entries(kept)) {
    if (desired[key] !== undefined || previousProperties[key] === undefined) continue;
    if (mode.kind === 'template') {
      const removed = mode.removedInThisDeploy;
      const referent = Object.hasOwn(referents, key) ? referents[key] : undefined;
      // Left absent: the referent goes in this deploy, so the reset detaches.
      if (removed && referent?.(previousProperties[key], previousProperties, removed)) continue;
      desired[key] = previousProperties[key];
      continue;
    }
    const snapshot = mode.restoredObservedProperties;
    if (snapshot !== undefined) {
      if (!Object.hasOwn(snapshot, key)) continue;
      const observed = snapshot[key];
      if (!isRedactedRecordedValue(observed) && check(observed)) {
        desired[key] = observed;
        continue;
      }
    }
    mode.warn(
      `${label}: the restored template declares no ${key} and cdkd recorded no usable ` +
        `pre-deploy reading of it, so the live ${key} the failed deploy applied stays. ` +
        `Declare ${key} to set it.`
    );
    desired[key] = previousProperties[key];
  }
  return desired;
}

/** The `AccessLogSetting` members a template removal keeps (go-to-k/cdkd#7943). */
const ACCESS_LOG_MEMBERS = ['DestinationArn', 'Format'] as const;

/**
 * go-to-k/cdkd#7943: the access-log block the update diffs, with each member
 * the desired block omits while the previous block declares it set to the
 * value to hold. CloudFormation keeps a member the template drops while the
 * block stays, down to an empty `{}` (real CloudFormation A/B, us-east-1:
 * `Format`, then `DestinationArn`, removed; both stayed live and the updates
 * completed), and API Gateway accepts no empty reset of either ("Access Log
 * value must not be empty"). So no arm sends one:
 *
 * - a template update holds the previous value (nothing sent);
 * - a rollback revert holds what the restored record OBSERVED for the member;
 *   a snapshot without it, no snapshot, or an unusable value: keep and warn
 *   (there is no reset to send);
 * - a `cdkd drift --revert` whose readback baseline lacks the member: keep
 *   and warn, for the same reason.
 *
 * A block dropped whole stays `withKeptRemovals`'s (`remove /accessLogSettings`
 * is the reset there, and API Gateway accepts it).
 *
 * @param warn the readback path's warning sink (a replay warns through `mode`).
 */
export function withKeptAccessLogMembers(
  accessLog: Readonly<Record<string, unknown>>,
  prevAccessLog: unknown,
  mode: KeepMode,
  logicalId: string,
  warn: (message: string) => void
): Record<string, unknown> {
  const held: Record<string, unknown> = { ...accessLog };
  if (!isPlainObjectBlock(prevAccessLog)) return held;
  const snapshotLog =
    mode.kind === 'replay' ? mode.restoredObservedProperties?.['AccessLogSetting'] : undefined;
  for (const member of ACCESS_LOG_MEMBERS) {
    if (held[member] !== undefined || prevAccessLog[member] === undefined) continue;
    held[member] = prevAccessLog[member];
    if (mode.kind === 'template') continue;
    const observed = isPlainObjectBlock(snapshotLog) ? snapshotLog[member] : undefined;
    if (typeof observed === 'string' && observed !== '' && !isRedactedRecordedValue(observed)) {
      held[member] = observed;
      continue;
    }
    const side = mode.kind === 'replay' ? "restored template's" : "revert baseline's";
    (mode.kind === 'replay' ? mode.warn : warn)(
      `${logicalId} (AWS::ApiGateway::Stage): the ${side} AccessLogSetting declares no ` +
        `${member}, but API Gateway accepts no empty access-log ${member}, so the live one ` +
        `stays. Declare AccessLogSetting.${member} to set it.`
    );
  }
  return held;
}

/**
 * go-to-k/cdkd#7869: the canary `StageVariableOverrides` the update diffs,
 * with each key the desired map omits while the previous map declares it set
 * to the value to hold. CloudFormation keeps a key the template drops (or the
 * whole map dropped) while the canary stays (real CloudFormation A/B,
 * us-west-2), unlike the stage's own `Variables`, whose dropped key it
 * removes. So:
 *
 * - a template update holds the previous value (nothing sent);
 * - a rollback revert holds what the restored record OBSERVED for the key
 *   (the reader emits the whole live map): a snapshot without it, or without
 *   a canary or a map, is AWS holding none, so the `remove` arm runs; no
 *   snapshot, or an unusable map or value: keep and warn;
 * - a `cdkd drift --revert` readback is left alone (an absent key is AWS
 *   holding none).
 */
export function withKeptOverrides(
  overrides: Readonly<Record<string, string>>,
  prevOverrides: Readonly<Record<string, string>>,
  mode: KeepMode,
  logicalId: string
): Record<string, string> {
  const held: Record<string, string> = { ...overrides };
  if (mode.kind === 'readback') return held;
  const snapshotBag = mode.kind === 'replay' ? mode.restoredObservedProperties : undefined;
  const snapshotCanary = snapshotBag?.['CanarySetting'];
  const snapshotMap = isPlainObjectBlock(snapshotCanary)
    ? snapshotCanary['StageVariableOverrides']
    : undefined;
  const unkept: string[] = [];
  for (const [key, prevValue] of Object.entries(prevOverrides)) {
    if (Object.hasOwn(held, key)) continue;
    if (mode.kind === 'template') {
      held[key] = prevValue;
      continue;
    }
    if (snapshotBag !== undefined) {
      const heldNone =
        !Object.hasOwn(snapshotBag, 'CanarySetting') ||
        (isPlainObjectBlock(snapshotCanary) &&
          (!Object.hasOwn(snapshotCanary, 'StageVariableOverrides') ||
            (isPlainObjectBlock(snapshotMap) && !Object.hasOwn(snapshotMap, key))));
      if (heldNone) continue;
      const observed = isPlainObjectBlock(snapshotMap) ? snapshotMap[key] : undefined;
      if (typeof observed === 'string' && !isRedactedRecordedValue(observed)) {
        held[key] = observed;
        continue;
      }
    }
    unkept.push(key);
    held[key] = prevValue;
  }
  if (unkept.length > 0 && mode.kind === 'replay') {
    mode.warn(
      `${logicalId} (AWS::ApiGateway::Stage): the restored template's CanarySetting declares no ` +
        `StageVariableOverrides key ${unkept.join(', ')} and cdkd recorded no usable pre-deploy ` +
        `reading of it, so the live override the failed deploy applied stays. Declare it in ` +
        `CanarySetting.StageVariableOverrides to set it.`
    );
  }
  return held;
}

/**
 * go-to-k/cdkd#7869: on a rollback revert, name each `MethodSettings` field
 * the failed deploy declared and the restored template drops while the entry
 * stays. The update keeps it (as CloudFormation keeps a dropped field), and no
 * snapshot can say what AWS held before: the reader emits only the fields the
 * record declares, and the restored record declares none of these.
 */
export function warnKeptMethodSettingFields(
  prevSettings: readonly CfnStageMethodSetting[] | undefined,
  settings: readonly CfnStageMethodSetting[] | undefined,
  mode: KeepMode,
  logicalId: string
): void {
  if (mode.kind !== 'replay' || prevSettings === undefined || settings === undefined) return;
  const byKey = new Map(settings.map((s) => [methodSettingKey(s), s]));
  for (const prev of prevSettings) {
    const key = methodSettingKey(prev);
    const next = byKey.get(key);
    if (next === undefined) continue;
    const dropped = METHOD_SETTING_PATCH_FIELDS.filter(
      ({ cfnKey }) => prev[cfnKey] !== undefined && next[cfnKey] === undefined
    ).map(({ cfnKey }) => cfnKey);
    if (dropped.length === 0) continue;
    mode.warn(
      `${logicalId} (AWS::ApiGateway::Stage): the restored template's MethodSettings entry ` +
        `${key} declares no ${dropped.join(', ')} and cdkd recorded no pre-deploy reading of ` +
        `it, so the live value the failed deploy applied stays. Declare it to set it.`
    );
  }
}
