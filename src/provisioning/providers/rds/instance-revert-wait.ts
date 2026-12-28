import type { ModifyDBInstanceCommandInput } from '@aws-sdk/client-rds';
import { calculateResourceDrift } from '../../../analyzer/drift-calculator.js';
import { enclosingDeadlineRemainingMs } from '../../../deployment/resource-deadline.js';
import type { UpdateContext } from '../../../types/resource.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { defineOwnKey, hasOwnKey } from '../../../utils/own-keys.js';
import { isUnmovingDbStatus } from '../db-transition.js';
import { isTerminalDbWaitStatus } from '../deletion-protection-compensation/final-snapshot-wait.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import type { RDSProvider } from '../rds-provider.js';
import { parameterGroupSettledStatuses } from './instance-members.js';

const RESOURCE_TYPE = 'AWS::RDS::DBInstance';
const READ_INTERVAL_MS = 5_000;
const MAX_SETTLED_READS = 60;

/** The parameters ModifyDBInstance names unlike the template. */
const PROPERTY_OF_INPUT: Partial<Record<keyof ModifyDBInstanceCommandInput, string>> = {
  CloudwatchLogsExportConfiguration: 'EnableCloudwatchLogsExports',
  DBPortNumber: 'Port',
  MasterUserSecretKmsKeyId: 'MasterUserSecret',
  VpcSecurityGroupIds: 'VPCSecurityGroups',
};

/** The properties a ModifyDBInstance call carried, each with the value it should read back as. */
function propertiesSent(
  input: ModifyDBInstanceCommandInput,
  properties: Record<string, unknown>
): Record<string, unknown> {
  const sent: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(input)) {
    const key = PROPERTY_OF_INPUT[name as keyof ModifyDBInstanceCommandInput] ?? name;
    if (value == null || !hasOwnKey(properties, key)) continue;
    defineOwnKey(sent, key, key === name && typeof value !== 'object' ? value : properties[key]);
  }
  return sent;
}

/**
 * RDS answers ModifyDBInstance with the old value, `available` and nothing pending, and shows the
 * new one seconds later: only the value itself tells that a revert is applied. The change is
 * accepted by now, so nothing here fails the update: the check after the revert reports a value
 * that never shows. A deploy does not wait here.
 */
export async function waitForRevertReadback(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  input: ModifyDBInstanceCommandInput | undefined,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  /** Sent, but in use only after a reboot this update does not wait for. */
  appliedLater: readonly string[],
  context: UpdateContext | undefined
): Promise<void> {
  if (context?.desiredFromAwsReadback !== true || process.env['CDKD_NO_WAIT'] === 'true') return;
  const compare = {
    ignorePaths: [...this.getDriftUnknownPaths(RESOURCE_TYPE, properties), ...appliedLater],
    unorderedPaths: this.getDriftUnorderedPaths(RESOURCE_TYPE),
    unionWalkObjects: true,
    resourceType: RESOURCE_TYPE,
  };
  const differing = (wanted: Record<string, unknown>, live: Record<string, unknown>): string[] =>
    calculateResourceDrift(
      this.canonicalizeDriftProperties(RESOURCE_TYPE, wanted),
      this.canonicalizeDriftProperties(RESOURCE_TYPE, live),
      compare
    ).map(({ path }) => path.split('.', 1)[0]!);

  const sent = propertiesSent(input ?? { DBInstanceIdentifier: physicalId }, properties);
  const wanted: Record<string, unknown> = {};
  for (const key of new Set(differing(sent, previousProperties))) {
    defineOwnKey(wanted, key, sent[key]);
  }
  if (Object.keys(wanted).length === 0) return;

  const statuses = parameterGroupSettledStatuses(true);
  const maxWaitMs = Math.min(
    enclosingDeadlineRemainingMs() - READ_INTERVAL_MS,
    sdkWaitCapMs(RESOURCE_TYPE, 1_800_000)
  );
  const startTime = Date.now();
  let settledReads = 0;
  while (settledReads < MAX_SETTLED_READS && Date.now() - startTime < maxWaitMs) {
    try {
      const status = (await this.describeDBInstance(physicalId))?.DBInstanceStatus;
      if (status === undefined || isTerminalDbWaitStatus(status)) return;
      if (isUnmovingDbStatus(status) || statuses.has(status)) {
        settledReads++;
        const live = await this.readCurrentState(physicalId, logicalId, RESOURCE_TYPE, properties);
        if (typeof live !== 'object' || live === null) return;
        if (differing(wanted, live as Record<string, unknown>).length === 0) return;
      }
    } catch (error) {
      settledReads++;
      this.logger.debug(
        safeMsg`DBInstance ${logicalId}: could not read whether its reverted settings are applied: ${describeAwsFailure(error).summary}`
      );
    }
    await this.sleep(READ_INTERVAL_MS);
  }
}
