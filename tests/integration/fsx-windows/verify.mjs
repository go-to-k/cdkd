import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { FSx } from '@aws-sdk/client-fsx';
import { S3 } from '@aws-sdk/client-s3';
import { SecretsManager } from '@aws-sdk/client-secrets-manager';
import { KMS } from '@aws-sdk/client-kms';
import {
  paginateGetResources,
  ResourceGroupsTaggingAPIClient,
} from '@aws-sdk/client-resource-groups-tagging-api';
import { CloudWatchLogs } from '@aws-sdk/client-cloudwatch-logs';

const [, , action, region, SecretId, ...args] = process.argv;
const secrets = new SecretsManager({ region });

async function password() {
  const { SecretString } = await secrets.getSecretValue({ SecretId });
  const value = JSON.parse(SecretString).CUSTOMER_MANAGED_ACTIVE_DIRECTORY_PASSWORD;
  assert(typeof value === 'string' && value.length === 32, 'Missing directory password');
  return value;
}

if (action === 'directory') {
  const [file, Name, VpcId, ...SubnetIds] = args;
  const request = {
    Name,
    Password: await password(),
    Edition: 'Standard',
    Description: 'cdkd integ fsx-windows',
    VpcSettings: { VpcId, SubnetIds },
  };
  writeFileSync(file, JSON.stringify(request));
} else if (action === 'retry' || action === 'retried') {
  const [Bucket, stack, id, destination] = args;
  assert.equal(stack, `CdkdFsxWindowsExample${process.env.CDKD_TEST_RUN_ID}`);
  const s3 = new S3({ region });
  const Key = `cdkd/${stack}/${region}/rollback-journal.json`;
  if (action === 'retried') {
    await assert.rejects(s3.headObject({ Bucket, Key }), { name: 'NotFound' });
  } else {
    const raw = readFileSync(0, 'utf8');
    assert(!raw.includes(await password()), 'Directory password in persisted state');
    const previousState = JSON.parse(raw).resources.SecretFs;
    assert.equal(previousState.physicalId, id);
    assert.equal(previousState.provisionedBy, 'sdk');
    assert.equal(previousState.resourceType, 'AWS::FSx::FileSystem');
    const attemptedProperties = structuredClone(previousState.properties);
    const config = attemptedProperties.WindowsConfiguration;
    assert.deepEqual(config.AuditLogConfiguration, {
      FileAccessAuditLogLevel: 'DISABLED',
      FileShareAccessAuditLogLevel: 'DISABLED',
    });
    assert.equal(config.WeeklyMaintenanceStartTime, '1:05:00');
    config.WeeklyMaintenanceStartTime = '3:06:00';
    // Keep both declarations destination-free. Only AWS has logging enabled.
    assert(destination.endsWith(`:log-group:/aws/fsx/${stack}`));
    const fsx = new FSx({ region });
    const read = async () => {
      const { FileSystems } = await fsx.describeFileSystems({ FileSystemIds: [id] });
      const fs = FileSystems[0];
      assert.equal(fs.FileSystemId, id);
      assert(fs.Tags.some(tag => tag.Key === 'cdkd-integ' && tag.Value === stack));
      return fs;
    };
    const before = await read();
    assert.equal(before.Lifecycle, 'AVAILABLE');
    assert.deepEqual(before.WindowsConfiguration.AuditLogConfiguration, config.AuditLogConfiguration);
    await fsx.updateFileSystem({
      FileSystemId: id,
      WindowsConfiguration: { AuditLogConfiguration: {
        FileAccessAuditLogLevel: 'FAILURE_ONLY',
        FileShareAccessAuditLogLevel: 'SUCCESS_AND_FAILURE',
        AuditLogDestination: destination,
      } },
    });
    for (let i = 0; ; i++) {
      const fs = await read();
      const audit = fs.WindowsConfiguration.AuditLogConfiguration;
      const updating = fs.AdministrativeActions?.some(action =>
        action.AdministrativeActionType === 'FILE_SYSTEM_UPDATE' &&
        ['PENDING', 'IN_PROGRESS'].includes(action.Status)
      );
      if (!updating && fs.Lifecycle === 'AVAILABLE' && audit.FileAccessAuditLogLevel === 'FAILURE_ONLY' &&
          audit.FileShareAccessAuditLogLevel === 'SUCCESS_AND_FAILURE' &&
          [destination, `${destination}:log-stream:audit_${id}`].includes(audit.AuditLogDestination)) break;
      assert(i < 120 && fs.Lifecycle !== 'FAILED', 'Fixture audit destination did not become active');
      await delay(10000);
    }
    const attempt = {
      logicalId: 'SecretFs', physicalId: id, changeType: 'UPDATE', acceptedWrite: true,
      resourceType: previousState.resourceType, provisionedBy: 'sdk', previousState, attemptedProperties,
    };
    await s3.putObject({
      Bucket, Key, IfNoneMatch: '*',
      Body: JSON.stringify({
        journalVersion: 1, stackName: stack, region,
        segments: [{
          timestamp: Date.now(), reason: 'no-rollback-failure', initialDeploy: false,
          operations: [], failedOperations: [attempt],
        }],
      }),
    });
  }
} else if (action === 'destroyed' || action === 'cleanup') {
  const [key, group] = args;
  const logGroupNamePrefix = action === 'cleanup' ? `/aws/fsx/${SecretId}` : group;
  const kms = new KMS({ region });
  const logs = new CloudWatchLogs({ region });
  async function checkKey(KeyId) {
    const { KeyMetadata } = await kms.describeKey({ KeyId });
    if (action === 'cleanup' && KeyMetadata.KeyState !== 'PendingDeletion') {
      await kms.scheduleKeyDeletion({ KeyId, PendingWindowInDays: 7 });
      return;
    }
    assert.equal(KeyMetadata.KeyState, 'PendingDeletion');
  }
  async function checkKeys() {
    if (key || action === 'destroyed') return checkKey(key);
    // CreateKey can succeed before any stack output exists.
    const client = new ResourceGroupsTaggingAPIClient({ region });
    const pages = paginateGetResources({ client }, {
      ResourceTypeFilters: ['kms:key'],
      TagFilters: [{ Key: 'cdkd-integ', Values: [SecretId] }],
    });
    for await (const page of pages) {
      for (const entry of page.ResourceTagMappingList ?? []) {
        assert(entry.Tags?.some((tag) => tag.Key === 'cdkd-integ' && tag.Value === SecretId));
        await checkKey(entry.ResourceARN);
      }
    }
  }
  if (action === 'cleanup') {
    assert.match(SecretId, /^CdkdFsxWindowsExample[0-9a-f-]{36}$/);
    assert.equal(SecretId, `CdkdFsxWindowsExample${process.env.CDKD_TEST_RUN_ID}`);
    const results = await Promise.allSettled([
      secrets.deleteSecret({ SecretId, ForceDeleteWithoutRecovery: true }),
      logs.deleteLogGroup({ logGroupName: logGroupNamePrefix }),
      checkKeys(),
    ]);
    for (const result of results) {
      if (result.status === 'rejected' && result.reason.name !== 'ResourceNotFoundException') {
        console.warn('Cleanup error:', result.reason.name);
        process.exitCode = 1;
      }
    }
  } else {
    await checkKeys();
  }
  const { logGroups } = await logs.describeLogGroups({ logGroupNamePrefix });
  assert(
    !logGroups.some((group) => group.logGroupName === logGroupNamePrefix),
    'Audit log group remains'
  );
  for (let i = 0; ; i++) {
    try {
      await secrets.describeSecret({ SecretId });
    } catch (error) {
      if (error.name === 'ResourceNotFoundException') break;
      throw error;
    }
    assert(i < 30, 'Directory join secret remains');
    await delay(2000);
  }
} else {
  assert.equal(action, 'check');
  const [auditArn, managedId, dnsId, secretId] = args;
  const ids = { Fs: managedId, DnsFs: dnsId, SecretFs: secretId };
  const raw = readFileSync(0, 'utf8');
  assert(!raw.includes(await password()), 'Directory password in persisted state');
  const { resources } = JSON.parse(raw);
  const removed = new Set(process.env.CDKD_TEST_REMOVAL?.split(','));
  const { FileSystems } = await new FSx({ region }).describeFileSystems({
    FileSystemIds: Object.values(ids),
  });
  assert.equal(new Set(Object.values(ids)).size, 3);
  for (const [id, fsId] of Object.entries(ids)) {
    const record = resources[id];
    assert.equal(record.resourceType, 'AWS::FSx::FileSystem');
    assert.equal(record.physicalId, fsId, id);
    assert.equal(record.provisionedBy, 'sdk', id);
    const fs = FileSystems.find((item) => item.FileSystemId === fsId);
    assert.equal(fs?.Lifecycle, 'AVAILABLE', id);
    assert(fs.Tags.some((tag) =>
      tag.Key === 'cdkd-integ' && tag.Value === `CdkdFsxWindowsExample${process.env.CDKD_TEST_RUN_ID}`
    ), `${id} missing run tag`);
    if (id === 'Fs') continue;

    const declared = record.properties.WindowsConfiguration;
    const join = declared.SelfManagedActiveDirectoryConfiguration;
    const viaSecret = id === 'SecretFs';
    const changed = viaSecret ? removed.has('secret') : removed.has('dns');
    assert.equal(
      fs.WindowsConfiguration.WeeklyMaintenanceStartTime,
      changed ? '2:06:00' : '1:05:00',
      `${id}.WeeklyMaintenanceStartTime`
    );
    assert.equal(Object.hasOwn(join, 'DnsIps'), viaSecret || !removed.has('dns'), `${id}.DnsIps`);
    assert.equal(
      Object.hasOwn(join, 'DomainJoinServiceAccountSecret'),
      viaSecret && !removed.has('secret'),
      `${id}.DomainJoinServiceAccountSecret`
    );
    assert.equal(
      Object.hasOwn(declared, 'AuditLogConfiguration'),
      viaSecret && !removed.has('audit'),
      `${id}.AuditLogConfiguration`
    );
    const { SelfManagedActiveDirectoryConfiguration: ad, AuditLogConfiguration: audit } =
      fs.WindowsConfiguration;
    const domain = process.env.FSX_AD_DOMAIN;
    assert.equal(ad.DomainName.toLowerCase(), domain);
    assert.equal(
      ad.OrganizationalUnitDistinguishedName.toLowerCase(),
      `ou=${domain.split('.')[0]},dc=${domain.split('.').join(',dc=')}`
    );
    assert.equal(
      ad.FileSystemAdministratorsGroup.toLowerCase(),
      'aws delegated fsx administrators'
    );
    assert.deepEqual([...ad.DnsIps].sort(), process.env.FSX_AD_DNS.split(',').sort(), id);
    if (id === 'DnsFs') {
      assert.equal(ad.UserName.toLowerCase(), 'admin');
      continue;
    }
    assert.equal(ad.DomainJoinServiceAccountSecret, SecretId);
    if (removed.has('disabled')) {
      assert.deepEqual(declared.AuditLogConfiguration, {
        FileAccessAuditLogLevel: 'DISABLED',
        FileShareAccessAuditLogLevel: 'DISABLED',
      });
    }
    const disabled = removed.has('audit') || removed.has('disabled');
    assert.equal(audit.FileAccessAuditLogLevel, disabled ? 'DISABLED' : 'FAILURE_ONLY');
    assert.equal(audit.FileShareAccessAuditLogLevel, disabled ? 'DISABLED' : 'SUCCESS_AND_FAILURE');
    if (disabled) assert.equal(audit.AuditLogDestination, undefined);
    else
      assert(
        [auditArn, `${auditArn}:log-stream:audit_${fsId}`].includes(audit.AuditLogDestination),
        'Unexpected audit destination'
      );
  }
}
