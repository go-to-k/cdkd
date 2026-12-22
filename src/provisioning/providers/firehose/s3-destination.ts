import type { FirehoseProvider } from '../firehose-provider.js';
import type {
  S3DestinationConfiguration,
  ExtendedS3DestinationConfiguration,
  ExtendedS3DestinationDescription,
  ExtendedS3DestinationUpdate,
  S3DestinationUpdate,
} from '@aws-sdk/client-firehose';
import { isPlainRecord } from './shared.js';

export function mapS3DestinationConfiguration(
  this: FirehoseProvider,
  config: Record<string, unknown>
): S3DestinationConfiguration {
  const result: S3DestinationConfiguration = {
    BucketARN: (config['BucketArn'] || config['BucketARN']) as string,
    RoleARN: (config['RoleArn'] || config['RoleARN']) as string,
  };

  if (config['Prefix'] !== undefined) {
    result.Prefix = config['Prefix'] as string;
  }

  if (config['ErrorOutputPrefix'] !== undefined) {
    result.ErrorOutputPrefix = config['ErrorOutputPrefix'] as string;
  }

  if (config['CompressionFormat'] !== undefined) {
    result.CompressionFormat = config[
      'CompressionFormat'
    ] as S3DestinationConfiguration['CompressionFormat'];
  }

  if (config['BufferingHints'] !== undefined) {
    const hints = config['BufferingHints'] as Record<string, unknown>;
    result.BufferingHints = {
      ...(hints['SizeInMBs'] !== undefined && { SizeInMBs: hints['SizeInMBs'] as number }),
      ...(hints['IntervalInSeconds'] !== undefined && {
        IntervalInSeconds: hints['IntervalInSeconds'] as number,
      }),
    };
  }

  if (config['EncryptionConfiguration'] !== undefined) {
    result.EncryptionConfiguration = config[
      'EncryptionConfiguration'
    ] as S3DestinationConfiguration['EncryptionConfiguration'];
  }

  if (config['CloudWatchLoggingOptions'] !== undefined) {
    result.CloudWatchLoggingOptions = config[
      'CloudWatchLoggingOptions'
    ] as S3DestinationConfiguration['CloudWatchLoggingOptions'];
  }

  return result;
}

export function mapExtendedS3DestinationConfiguration(
  this: FirehoseProvider,
  config: Record<string, unknown>
): ExtendedS3DestinationConfiguration {
  const result: ExtendedS3DestinationConfiguration = {
    BucketARN: (config['BucketArn'] || config['BucketARN']) as string,
    RoleARN: (config['RoleArn'] || config['RoleARN']) as string,
  };

  if (config['Prefix'] !== undefined) {
    result.Prefix = config['Prefix'] as string;
  }

  if (config['ErrorOutputPrefix'] !== undefined) {
    result.ErrorOutputPrefix = config['ErrorOutputPrefix'] as string;
  }

  if (config['CompressionFormat'] !== undefined) {
    result.CompressionFormat = config[
      'CompressionFormat'
    ] as ExtendedS3DestinationConfiguration['CompressionFormat'];
  }

  if (config['BufferingHints'] !== undefined) {
    const hints = config['BufferingHints'] as Record<string, unknown>;
    result.BufferingHints = {
      ...(hints['SizeInMBs'] !== undefined && { SizeInMBs: hints['SizeInMBs'] as number }),
      ...(hints['IntervalInSeconds'] !== undefined && {
        IntervalInSeconds: hints['IntervalInSeconds'] as number,
      }),
    };
  }

  if (config['EncryptionConfiguration'] !== undefined) {
    result.EncryptionConfiguration = config[
      'EncryptionConfiguration'
    ] as ExtendedS3DestinationConfiguration['EncryptionConfiguration'];
  }

  if (config['CloudWatchLoggingOptions'] !== undefined) {
    result.CloudWatchLoggingOptions = config[
      'CloudWatchLoggingOptions'
    ] as ExtendedS3DestinationConfiguration['CloudWatchLoggingOptions'];
  }

  if (config['ProcessingConfiguration'] !== undefined) {
    result.ProcessingConfiguration = config[
      'ProcessingConfiguration'
    ] as ExtendedS3DestinationConfiguration['ProcessingConfiguration'];
  }

  if (config['S3BackupMode'] !== undefined) {
    result.S3BackupMode = config[
      'S3BackupMode'
    ] as ExtendedS3DestinationConfiguration['S3BackupMode'];
  }

  if (config['S3BackupConfiguration'] !== undefined) {
    const backupConfig = config['S3BackupConfiguration'] as Record<string, unknown>;
    result.S3BackupConfiguration = this.mapS3DestinationConfiguration(backupConfig);
  }

  if (config['DataFormatConversionConfiguration'] !== undefined) {
    result.DataFormatConversionConfiguration = config[
      'DataFormatConversionConfiguration'
    ] as ExtendedS3DestinationConfiguration['DataFormatConversionConfiguration'];
  }

  if (config['DynamicPartitioningConfiguration'] !== undefined) {
    result.DynamicPartitioningConfiguration = config[
      'DynamicPartitioningConfiguration'
    ] as ExtendedS3DestinationConfiguration['DynamicPartitioningConfiguration'];
  }

  if (config['FileExtension'] !== undefined) {
    result.FileExtension = config['FileExtension'] as string;
  }

  if (config['CustomTimeZone'] !== undefined) {
    result.CustomTimeZone = config['CustomTimeZone'] as string;
  }

  return result;
}

/**
 * UpdateDestination merges, and CloudFormation also keeps removed sub-fields: do not add
 * reset-on-removal.
 */
export function mapExtendedS3ConfigToUpdate(
  this: FirehoseProvider,
  config: Record<string, unknown>
): ExtendedS3DestinationUpdate {
  const result: ExtendedS3DestinationUpdate = {};
  const bucketArn = (config['BucketArn'] ?? config['BucketARN']) as string | undefined;
  if (bucketArn !== undefined) result.BucketARN = bucketArn;
  const roleArn = (config['RoleArn'] ?? config['RoleARN']) as string | undefined;
  if (roleArn !== undefined) result.RoleARN = roleArn;
  if (config['Prefix'] !== undefined) result.Prefix = config['Prefix'] as string;
  if (config['ErrorOutputPrefix'] !== undefined) {
    result.ErrorOutputPrefix = config['ErrorOutputPrefix'] as string;
  }
  if (config['CompressionFormat'] !== undefined) {
    result.CompressionFormat = config[
      'CompressionFormat'
    ] as ExtendedS3DestinationUpdate['CompressionFormat'];
  }
  if (config['BufferingHints'] !== undefined) {
    const hints = config['BufferingHints'] as Record<string, unknown>;
    result.BufferingHints = {
      ...(hints['SizeInMBs'] !== undefined && { SizeInMBs: hints['SizeInMBs'] as number }),
      ...(hints['IntervalInSeconds'] !== undefined && {
        IntervalInSeconds: hints['IntervalInSeconds'] as number,
      }),
    };
  }
  if (config['EncryptionConfiguration'] !== undefined) {
    result.EncryptionConfiguration = config[
      'EncryptionConfiguration'
    ] as ExtendedS3DestinationUpdate['EncryptionConfiguration'];
  }
  if (config['CloudWatchLoggingOptions'] !== undefined) {
    result.CloudWatchLoggingOptions = config[
      'CloudWatchLoggingOptions'
    ] as ExtendedS3DestinationUpdate['CloudWatchLoggingOptions'];
  }
  if (config['ProcessingConfiguration'] !== undefined) {
    result.ProcessingConfiguration = config[
      'ProcessingConfiguration'
    ] as ExtendedS3DestinationUpdate['ProcessingConfiguration'];
  }
  if (config['S3BackupMode'] !== undefined) {
    result.S3BackupMode = config['S3BackupMode'] as ExtendedS3DestinationUpdate['S3BackupMode'];
  }
  if (config['S3BackupConfiguration'] !== undefined) {
    result.S3BackupUpdate = this.mapS3ConfigToUpdate(
      config['S3BackupConfiguration'] as Record<string, unknown>
    );
  }
  if (config['DataFormatConversionConfiguration'] !== undefined) {
    result.DataFormatConversionConfiguration = config[
      'DataFormatConversionConfiguration'
    ] as ExtendedS3DestinationUpdate['DataFormatConversionConfiguration'];
  }
  // Must be sent on every update: omitting it with dynamic partitioning enabled is refused as an
  // attempt to disable it.
  if (config['DynamicPartitioningConfiguration'] !== undefined) {
    result.DynamicPartitioningConfiguration = config[
      'DynamicPartitioningConfiguration'
    ] as ExtendedS3DestinationUpdate['DynamicPartitioningConfiguration'];
  }
  if (config['FileExtension'] !== undefined) {
    result.FileExtension = config['FileExtension'] as string;
  }
  if (config['CustomTimeZone'] !== undefined) {
    result.CustomTimeZone = config['CustomTimeZone'] as string;
  }
  return result;
}

/**
 * Never send `{}` blocks: AWS rejects them, enables them or writes defaults. Send `Enabled: false`
 * only to turn off live processing/format conversion.
 */
export function withEmptyBlocksAsNone(
  update: ExtendedS3DestinationUpdate,
  config: Record<string, unknown>,
  live: ExtendedS3DestinationDescription | undefined
): ExtendedS3DestinationUpdate {
  const isEmpty = (key: string): boolean => {
    const value = config[key];
    return isPlainRecord(value) && Object.keys(value).length === 0;
  };
  const result = { ...update };
  if (isEmpty('S3BackupConfiguration')) delete result.S3BackupUpdate;
  if (isEmpty('DynamicPartitioningConfiguration')) delete result.DynamicPartitioningConfiguration;
  if (isEmpty('ProcessingConfiguration')) {
    if (live?.ProcessingConfiguration?.Enabled === true) {
      result.ProcessingConfiguration = { Enabled: false };
    } else {
      delete result.ProcessingConfiguration;
    }
  }
  if (isEmpty('DataFormatConversionConfiguration')) {
    if (live?.DataFormatConversionConfiguration?.Enabled === true) {
      result.DataFormatConversionConfiguration = { Enabled: false };
    } else {
      delete result.DataFormatConversionConfiguration;
    }
  }
  return result;
}

export function mapS3ConfigToUpdate(
  this: FirehoseProvider,
  config: Record<string, unknown>
): S3DestinationUpdate {
  const result: S3DestinationUpdate = {};
  const bucketArn = (config['BucketArn'] ?? config['BucketARN']) as string | undefined;
  if (bucketArn !== undefined) result.BucketARN = bucketArn;
  const roleArn = (config['RoleArn'] ?? config['RoleARN']) as string | undefined;
  if (roleArn !== undefined) result.RoleARN = roleArn;
  if (config['Prefix'] !== undefined) result.Prefix = config['Prefix'] as string;
  if (config['ErrorOutputPrefix'] !== undefined) {
    result.ErrorOutputPrefix = config['ErrorOutputPrefix'] as string;
  }
  if (config['CompressionFormat'] !== undefined) {
    result.CompressionFormat = config[
      'CompressionFormat'
    ] as S3DestinationUpdate['CompressionFormat'];
  }
  if (config['BufferingHints'] !== undefined) {
    const hints = config['BufferingHints'] as Record<string, unknown>;
    result.BufferingHints = {
      ...(hints['SizeInMBs'] !== undefined && { SizeInMBs: hints['SizeInMBs'] as number }),
      ...(hints['IntervalInSeconds'] !== undefined && {
        IntervalInSeconds: hints['IntervalInSeconds'] as number,
      }),
    };
  }
  if (config['EncryptionConfiguration'] !== undefined) {
    result.EncryptionConfiguration = config[
      'EncryptionConfiguration'
    ] as S3DestinationUpdate['EncryptionConfiguration'];
  }
  if (config['CloudWatchLoggingOptions'] !== undefined) {
    result.CloudWatchLoggingOptions = config[
      'CloudWatchLoggingOptions'
    ] as S3DestinationUpdate['CloudWatchLoggingOptions'];
  }
  return result;
}
