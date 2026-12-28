import { calculateResourceDrift } from '../../../analyzer/drift-calculator.js';
import { enclosingDeadlineRemainingMs } from '../../../deployment/resource-deadline.js';
import type { UpdateContext } from '../../../types/resource.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { defineOwnKey, ownValue } from '../../../utils/own-keys.js';
import { isUnmovingDbStatus } from '../db-transition.js';
import type { RDSProvider } from '../rds-provider.js';
import { parameterGroupSettledStatuses } from './instance-members.js';

const RESOURCE_TYPE = 'AWS::RDS::DBInstance';
const READ_INTERVAL_MS = 5_000;
const MAX_READS = 60;

/**
 * RDS answers ModifyDBInstance with the old value, `available` and nothing pending, and shows the
 * new one seconds later: only the value itself tells that a revert is applied. A value that never
 * shows is left to the check after the revert, which reports it. A deploy does not wait here.
 */
export async function waitForRevertReadback(
  this: RDSProvider,
  logicalId: string,
  physicalId: string,
  sent: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  notAwaited: readonly string[],
  context: UpdateContext | undefined
): Promise<void> {
  if (context?.desiredFromAwsReadback !== true || process.env['CDKD_NO_WAIT'] === 'true') return;
  const compare = {
    ignorePaths: [...this.getDriftUnknownPaths(RESOURCE_TYPE, sent), ...notAwaited],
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

  const wanted: Record<string, unknown> = {};
  for (const key of new Set(differing(sent, previousProperties))) {
    const value = ownValue(sent, key);
    if (value != null) defineOwnKey(wanted, key, value);
  }
  if (Object.keys(wanted).length === 0) return;

  const statuses = parameterGroupSettledStatuses(true);
  for (let read = 1; read <= MAX_READS; read++) {
    await this.waitForInstanceState(
      logicalId,
      physicalId,
      ({ DBInstanceStatus: status }) =>
        isUnmovingDbStatus(status) || (status !== undefined && statuses.has(status)),
      'reverted settings'
    );
    try {
      const live = await this.readCurrentState(physicalId, logicalId, RESOURCE_TYPE, sent);
      if (typeof live !== 'object' || live === null) return;
      if (differing(wanted, live as Record<string, unknown>).length === 0) return;
    } catch (error) {
      this.logger.debug(
        safeMsg`DBInstance ${logicalId}: could not read whether its reverted settings are applied: ${describeAwsFailure(error).summary}`
      );
      return;
    }
    if (enclosingDeadlineRemainingMs() <= READ_INTERVAL_MS) return;
    await this.sleep(READ_INTERVAL_MS);
  }
}
