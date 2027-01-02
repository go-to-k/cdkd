import type { UpdateContext } from '../../../types/resource.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import {
  isPlainObjectBlock,
  methodSettingKey,
  METHOD_SETTING_PATCH_FIELDS,
  type CfnStageMethodSetting,
} from './shared.js';

/**
 * A template removal keeps the live value, except a reference whose referent this deploy deletes;
 * `replayingState` alone never licenses changing it.
 */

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

type SnapshotCheck = (value: unknown) => boolean;

const isString: SnapshotCheck = (value) => typeof value === 'string';
const isBoolean: SnapshotCheck = (value) => typeof value === 'boolean';

const isTtl: SnapshotCheck = (value) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 3600;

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

export const STAGE_KEPT_ON_REMOVAL = {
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
} satisfies Readonly<Record<string, SnapshotCheck>>;

type ReferentCheck = (
  value: unknown,
  previousProperties: Readonly<Record<string, unknown>>,
  removed: NonNullable<UpdateContext['removedInThisDeploy']>
) => boolean;

type StagePatch = { op: 'replace' | 'remove'; path: string; value?: string };

interface ReferentRule {
  readonly leaves: ReferentCheck;
  readonly detach: StagePatch;
}

/** `null`: API Gateway lets the setting's referent be deleted, or the setting names none. */
export const STAGE_REFERENTS = {
  AccessLogSetting: null,
  CacheClusterEnabled: null,
  ClientCertificateId: {
    leaves: (value, _previous, removed) =>
      typeof value === 'string' &&
      removed('AWS::ApiGateway::ClientCertificate', value) !== undefined,
    detach: { op: 'replace', path: '/clientCertificateId', value: '' },
  },
  CanarySetting: {
    leaves: (value, previous, removed) => {
      const deploymentId = isPlainObjectBlock(value) ? value['DeploymentId'] : undefined;
      if (typeof deploymentId !== 'string') return false;
      const deployment = removed('AWS::ApiGateway::Deployment', deploymentId);
      return deployment !== undefined && deployment['RestApiId'] === previous['RestApiId'];
    },
    detach: { op: 'remove', path: '/canarySettings' },
  },
  Description: null,
  DocumentationVersion: {
    leaves: (value, previous, removed) =>
      typeof value === 'string' &&
      typeof previous['RestApiId'] === 'string' &&
      removed('AWS::ApiGateway::DocumentationVersion', `${value}|${previous['RestApiId']}`) !==
        undefined,
    detach: { op: 'replace', path: '/documentationVersion', value: '' },
  },
  TracingEnabled: null,
} satisfies Readonly<Record<keyof typeof STAGE_KEPT_ON_REMOVAL, ReferentRule | null>>;

/**
 * Detach here: the diffs never see a key neither side declares, and the referent's delete runs
 * after every update.
 */
export function keptReferentDetachOps(
  desired: Readonly<Record<string, unknown>>,
  previousProperties: Readonly<Record<string, unknown>>,
  mode: KeepMode
): StagePatch[] {
  if (mode.kind !== 'template') return [];
  const { removedInThisDeploy: removed, recordObservedProperties: observed } = mode;
  if (removed === undefined || observed === undefined) return [];
  const ops: StagePatch[] = [];
  for (const [key, referent] of Object.entries(STAGE_REFERENTS)) {
    if (referent === null) continue;
    if (desired[key] !== undefined || previousProperties[key] !== undefined) continue;
    if (!referent.leaves(observed[key], previousProperties, removed)) continue;
    ops.push({ ...referent.detach });
  }
  return ops;
}

export function withKeptRemovals(
  kept: Readonly<Record<string, SnapshotCheck>>,
  properties: Readonly<Record<string, unknown>>,
  previousProperties: Readonly<Record<string, unknown>>,
  mode: KeepMode,
  label: string,
  referents: Readonly<Record<string, ReferentRule | null>> = {}
): Record<string, unknown> {
  const desired: Record<string, unknown> = { ...properties };
  if (mode.kind === 'readback') return desired;
  for (const [key, check] of Object.entries(kept)) {
    if (desired[key] !== undefined || previousProperties[key] === undefined) continue;
    if (mode.kind === 'template') {
      const removed = mode.removedInThisDeploy;
      const referent = Object.hasOwn(referents, key) ? referents[key] : undefined;
      if (removed && referent?.leaves(previousProperties[key], previousProperties, removed))
        continue;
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

const ACCESS_LOG_MEMBERS = ['DestinationArn', 'Format'] as const;

export function accessLogFormatClears(
  mode: KeepMode,
  accessLog: Readonly<Record<string, unknown>>,
  prevAccessLog: unknown
): boolean {
  return (
    mode.kind === 'readback' &&
    typeof accessLog['DestinationArn'] === 'string' &&
    accessLog['Format'] === undefined &&
    isPlainObjectBlock(prevAccessLog) &&
    prevAccessLog['Format'] !== undefined
  );
}

/**
 * CloudFormation keeps a dropped access-log member while the block stays, and API Gateway accepts
 * no empty value, so never send a reset.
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
    if (member === 'Format' && accessLogFormatClears(mode, accessLog, prevAccessLog)) continue;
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
 * CloudFormation keeps a dropped canary override key while the canary stays, unlike the stage's
 * own `Variables`.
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
