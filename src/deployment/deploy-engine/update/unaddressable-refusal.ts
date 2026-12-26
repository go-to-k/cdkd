import type { DeployEngine } from '../../deploy-engine.js';
import type { ResourceState } from '../../../types/state.js';
import {
  STATE_RESOURCES_MALFORMED,
  hasAddressablePhysicalId,
  unaddressableUpdateRefusalMessage,
} from '../../../state/malformed-resources-bag.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../retryable-errors.js';
import { markRefusedBeforeApplying } from '../../prior-attempt-scope.js';

/** Nested stacks address by name unless on Cloud Control. */
export function refuseUnaddressableUpdate(
  engine: DeployEngine,
  stackName: string,
  logicalId: string,
  record: ResourceState,
  recordedType: string
): void {
  const byName =
    record.resourceType === 'AWS::CloudFormation::Stack' && record.provisionedBy !== 'cc-api';
  if (byName || hasAddressablePhysicalId(record)) return;
  throw markRefusedBeforeApplying(
    markNonRetryable(
      new CdkdError(
        unaddressableUpdateRefusalMessage(
          stackName,
          engine.stackRegion,
          logicalId,
          recordedType,
          engine.options.refusalRecovery
        ),
        STATE_RESOURCES_MALFORMED
      )
    )
  );
}
