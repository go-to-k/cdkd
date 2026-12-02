import type { UpdateContext } from '../../../types/resource.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { isPlainObjectBlock } from './shared.js';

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
 */

/** How the update reached `update()`. */
export type KeepMode =
  | { readonly kind: 'template' }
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
  return context?.desiredFromAwsReadback === true ? { kind: 'readback' } : { kind: 'template' };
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
  label: string
): Record<string, unknown> {
  const desired: Record<string, unknown> = { ...properties };
  if (mode.kind === 'readback') return desired;
  for (const [key, check] of Object.entries(kept)) {
    if (desired[key] !== undefined || previousProperties[key] === undefined) continue;
    if (mode.kind === 'template') {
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
