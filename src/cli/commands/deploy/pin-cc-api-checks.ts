import { CdkdError } from '../../../utils/error-handler.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import { analyzePinCcApiReachability } from '../pin-cc-api-reachability.js';
import type { DeployCommandOptions } from './types.js';

export function checkPinCcApiOptions(
  options: DeployCommandOptions,
  targetStacks: StackInfo[],
  logger: ConsoleLogger
): void {
  if (options.pinCcApi?.length && options.recreateViaSdkProvider?.length) {
    const both = options.pinCcApi.filter((id) =>
      (options.recreateViaSdkProvider ?? []).includes(id)
    );
    if (both.length > 0) {
      throw new CdkdError(
        `--pin-cc-api and --recreate-via-sdk-provider both named: ${both.join(', ')}. ` +
          `They are opposite requests — the first keeps the resource on Cloud Control, the ` +
          `second destroys and recreates it via the SDK provider. Pass one.`,
        'PIN_CC_API_INVALID'
      );
    }
  }

  if (options.pinCcApi?.length) {
    const reach = analyzePinCcApiReachability(
      options.pinCcApi,
      targetStacks.map((st) => ({
        stackName: st.stackName,
        logicalIds: Object.keys(st.template.Resources ?? {}),
      }))
    );
    if (reach.unmatched.length > 0) {
      throw new CdkdError(reach.errorMessage, 'PIN_CC_API_INVALID');
    }
    for (const partial of reach.partial) {
      logger.info(
        `--pin-cc-api ${partial.logicalId}: applies to ${partial.appliesTo.join(', ')}; ` +
          `not declared by ${partial.absentFrom.join(', ')}`
      );
    }
  }
}
