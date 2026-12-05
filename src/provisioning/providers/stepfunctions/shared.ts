import type {
  EncryptionConfiguration,
  LoggingConfiguration,
  TracingConfiguration,
} from '@aws-sdk/client-sfn';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

/**
 * CloudFormation's `StateMachineRevisionId` for a described state machine.
 * `DescribeStateMachine` omits `revisionId` until the machine is first
 * updated, and CloudFormation then reports `INITIAL` (measured live,
 * 2026-09-25, issue #3627), so the absent value maps to that.
 */
export function stateMachineRevisionId(described: { revisionId?: string | undefined }): string {
  return described.revisionId ?? 'INITIAL';
}

/**
 * Translate a CFn-shape `EncryptionConfiguration` (PascalCase) into the SDK's
 * camelCase shape, or `undefined` if the value is absent / a Class 2
 * empty-object placeholder.
 *
 * `readCurrentState` always-emits `EncryptionConfiguration: {}` on state
 * machines with no encryption — the comparator's top-level walk is
 * state-keys-only, so the placeholder is required to detect a console-side
 * encryption attach.  `cdkd drift --revert` later round-trips that
 * placeholder back through `update()`. AWS rejects an `encryptionConfiguration`
 * whose required `type` field is missing ("Member must not be null"), so an
 * empty placeholder is folded to `undefined` here (no-op on the wire).
 */
export function mapEncryptionConfiguration(value: unknown): EncryptionConfiguration | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object') return undefined;
  const cfg = value as Record<string, unknown>;
  // Class 2 sanitize: empty placeholder => no-op
  if (cfg['Type'] === undefined) return undefined;
  return {
    type: cfg['Type'] as EncryptionConfiguration['type'],
    kmsKeyId: cfg['KmsKeyId'] as string | undefined,
    kmsDataKeyReusePeriodSeconds: cfg['KmsDataKeyReusePeriodSeconds'] as number | undefined,
  };
}

/**
 * Translate a CFn-shape `LoggingConfiguration` (PascalCase) into the SDK's
 * camelCase shape, or `undefined` for the empty placeholder case (no `Level`).
 *
 * `readCurrentState` always-emits `LoggingConfiguration: {}` (no `Level`) on
 * state machines that never configured logging.  Forwarding that placeholder
 * to `UpdateStateMachine` would inadvertently set `level=OFF` and disable
 * logging on a state machine that has logging configured outside cdkd's
 * managed view — fold to `undefined` here so the placeholder round-trip is
 * a no-op. A template's level-less block goes through
 * {@link mapDeclaredLoggingConfiguration} instead.
 */
export function mapLoggingConfiguration(value: unknown): LoggingConfiguration | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object') return undefined;
  const cfg = value as Record<string, unknown>;
  // Class 2 sanitize: empty placeholder (no Level) => no-op
  if (cfg['Level'] === undefined) return undefined;
  const result: LoggingConfiguration = {
    level: cfg['Level'] as LoggingConfiguration['level'],
  };
  if (cfg['IncludeExecutionData'] !== undefined) {
    result.includeExecutionData = cfg['IncludeExecutionData'] as boolean;
  }
  if (Array.isArray(cfg['Destinations'])) {
    result.destinations = (cfg['Destinations'] as Array<Record<string, unknown>>).map((d) => {
      const cwLogs = d['CloudWatchLogsLogGroup'] as Record<string, unknown> | undefined;
      if (cwLogs?.['LogGroupArn'] !== undefined) {
        return {
          cloudWatchLogsLogGroup: { logGroupArn: cwLogs['LogGroupArn'] as string },
        };
      }
      return {};
    });
  }
  return result;
}

/**
 * go-to-k/cdkd#7712: what a TEMPLATE's `LoggingConfiguration` sends on an
 * update. A block that declares other members but no `Level` is sent with
 * `level: 'OFF'`, as CloudFormation's update does: it sends the block without
 * a level, and `UpdateStateMachine` resets an omitted level to OFF (measured).
 * Folding it to `undefined` like the readback placeholder sent nothing and kept
 * the live level, so removing `Level` left logging on.
 *
 * Used on create too, so a template creates what its update sends.
 *
 * The empty `{}` stays a no-op on every path, a template's included: it is
 * exactly the `readCurrentState` placeholder, a replayed record cannot say
 * which one it holds, and no CDK L2 emits it, so the template path is lenient
 * on purpose rather than splitting the fold by caller. A block holding a
 * redacted recorded value (`***`) also sends nothing, as before: it names no
 * log group. A `cdkd drift --revert` (`desiredFromAwsReadback`) keeps {@link
 * mapLoggingConfiguration}'s fold for every level-less shape.
 */
export function mapDeclaredLoggingConfiguration(value: unknown): LoggingConfiguration | undefined {
  const mapped = mapLoggingConfiguration(value);
  if (mapped !== undefined) return mapped;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const cfg = value as Record<string, unknown>;
  if (!Object.values(cfg).some((member) => member !== undefined)) return undefined;
  if (isRedactedRecordedValue(cfg)) return undefined;
  return mapLoggingConfiguration({ ...cfg, Level: 'OFF' });
}

/**
 * Translate a CFn-shape `TracingConfiguration` (PascalCase) into the SDK's
 * camelCase shape.  `readCurrentState` always-emits `{ Enabled: false }` (the
 * AWS default), so no Class 2 sanitize is needed — the round-trip simply
 * reaffirms the existing tracing setting.
 *
 * A declared `{}` (no `Enabled`) also sends nothing, keeping the live setting
 * (go-to-k/cdkd#7712). It is not a removal: CloudFormation's handler fails on
 * it, so no template that deploys through CloudFormation carries it, and the
 * fold is what lets a `drift --revert` bag round-trip through `update()`.
 */
export function mapTracingConfiguration(value: unknown): TracingConfiguration | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object') return undefined;
  const cfg = value as Record<string, unknown>;
  if (cfg['Enabled'] === undefined) return undefined;
  return { enabled: cfg['Enabled'] as boolean };
}
