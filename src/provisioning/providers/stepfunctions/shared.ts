import type {
  EncryptionConfiguration,
  LoggingConfiguration,
  TracingConfiguration,
} from '@aws-sdk/client-sfn';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

/**
 * DescribeStateMachine omits `revisionId` until the first update; CloudFormation reports `INITIAL`
 * then.
 */
export function stateMachineRevisionId(described: { revisionId?: string | undefined }): string {
  return described.revisionId ?? 'INITIAL';
}

/** `{}` is readCurrentState's placeholder; AWS rejects an encryptionConfiguration without `type`. */
export function mapEncryptionConfiguration(value: unknown): EncryptionConfiguration | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object') return undefined;
  const cfg = value as Record<string, unknown>;
  if (cfg['Type'] === undefined) return undefined;
  return {
    type: cfg['Type'] as EncryptionConfiguration['type'],
    kmsKeyId: cfg['KmsKeyId'] as string | undefined,
    kmsDataKeyReusePeriodSeconds: cfg['KmsDataKeyReusePeriodSeconds'] as number | undefined,
  };
}

/**
 * `{}` is readCurrentState's placeholder; sending it would set level OFF and disable logging
 * configured outside cdkd.
 */
export function mapLoggingConfiguration(value: unknown): LoggingConfiguration | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object') return undefined;
  const cfg = value as Record<string, unknown>;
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
 * Like CFn, a level-less block with other members sends OFF (omitted level resets to OFF); `{}`
 * stays a no-op.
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

export function mapTracingConfiguration(value: unknown): TracingConfiguration | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object') return undefined;
  const cfg = value as Record<string, unknown>;
  if (cfg['Enabled'] === undefined) return undefined;
  return { enabled: cfg['Enabled'] as boolean };
}
