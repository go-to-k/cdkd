import { GetResourceCommand, type CloudControlClient } from '@aws-sdk/client-cloudcontrol';
import {
  DeleteFunctionCommand,
  DeleteLayerVersionCommand,
  ListLayerVersionsCommand,
  type LambdaClient,
} from '@aws-sdk/client-lambda';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';

/**
 * Identify companions from the remnant itself, never by name prefix, which would also match a live
 * resource's.
 */

export interface RemnantCompanionDeps {
  cloudControl: CloudControlClient;
  lambda: () => LambdaClient;
}

export interface RemnantCompanions {
  names: readonly string[];
  sweep: () => Promise<void>;
}

type CompanionReader = (
  physicalId: string,
  deps: RemnantCompanionDeps
) => Promise<RemnantCompanions | undefined>;

async function canaryCompanions(
  physicalId: string,
  deps: RemnantCompanionDeps
): Promise<RemnantCompanions | undefined> {
  const response = await deps.cloudControl.send(
    new GetResourceCommand({ TypeName: 'AWS::Synthetics::Canary', Identifier: physicalId })
  );
  const model = response.ResourceDescription?.Properties;
  if (typeof model !== 'string') return undefined;
  const id = (JSON.parse(model) as { Id?: unknown }).Id;
  if (
    typeof id !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
  ) {
    return undefined;
  }
  return canaryCompanionsOf(physicalId, id, deps.lambda);
}

/** Undefined when Lambda's name limit cuts it, as a guessed name answers not-found. */
export function canaryCompanionName(physicalId: string, id: string): string | undefined {
  const name = `cwsyn-${physicalId}-${id}`;
  return name.length > LAMBDA_FUNCTION_NAME_MAX ? undefined : name;
}

/** Every Region of a multi-location canary has these under the same name, with the primary's Id. */
export function canaryCompanionsOf(
  physicalId: string,
  id: string,
  lambda: () => LambdaClient
): RemnantCompanions {
  const name = canaryCompanionName(physicalId, id);
  if (name === undefined) {
    throw new Error(
      `the canary name is too long for cdkd to derive what Synthetics named for it; ` +
        `look for a Lambda function and layer whose names start with cwsyn- and end with ${id}`
    );
  }
  return {
    names: [`Lambda function ${name}`, `Lambda layer ${name}`],
    sweep: async () => {
      try {
        await lambda().send(new DeleteFunctionCommand({ FunctionName: name }));
      } catch (error) {
        if (!isLambdaNotFound(error)) throw error;
      }
      // Read every page before deleting: deleting while paging can shift the marker.
      const versions: number[] = [];
      let marker: string | undefined;
      do {
        let page;
        try {
          page = await lambda().send(
            new ListLayerVersionsCommand({ LayerName: name, Marker: marker })
          );
        } catch (error) {
          if (isLambdaNotFound(error)) return;
          throw error;
        }
        for (const version of page.LayerVersions ?? []) {
          if (version.Version !== undefined) versions.push(version.Version);
        }
        marker = page.NextMarker;
      } while (marker);
      for (const version of versions) {
        throwIfDeadlineExpired();
        try {
          await lambda().send(
            new DeleteLayerVersionCommand({ LayerName: name, VersionNumber: version })
          );
        } catch (error) {
          if (!isLambdaNotFound(error)) throw error;
        }
      }
    },
  };
}

const LAMBDA_FUNCTION_NAME_MAX = 64;

function isLambdaNotFound(error: unknown): boolean {
  return (error as { name?: unknown } | null | undefined)?.name === 'ResourceNotFoundException';
}

export const REMNANT_COMPANION_READERS: Readonly<Record<string, CompanionReader>> = {
  'AWS::Synthetics::Canary': canaryCompanions,
};

interface Logger {
  info(message: string): void;
  debug(message: string): void;
  warn(message: string): void;
}

export async function captureRemnantCompanions(
  resourceType: string,
  physicalId: string,
  logicalId: string,
  deps: RemnantCompanionDeps,
  logger: Logger
): Promise<RemnantCompanions | undefined> {
  const reader = REMNANT_COMPANION_READERS[resourceType];
  if (reader === undefined) return undefined;
  try {
    return await reader(physicalId, deps);
  } catch (error) {
    logger.warn(
      safeMsg`Could not read the remnant ${physicalId} of the failed CREATE of ${logicalId} before ` +
        safeMsg`deleting it, so resources the service created for it (for ${resourceType}: its ` +
        safeMsg`backing Lambda function and layer) may be left behind: ${describeAwsFailure(error).detail}`
    );
    return undefined;
  }
}

/**
 * The Lambda client must use the Cloud Control region: a wrong-region delete answers not-found and
 * reads as removed.
 */
export async function sweepRemnantCompanions(
  companions: RemnantCompanions,
  physicalId: string,
  deps: RemnantCompanionDeps,
  logger: Logger
): Promise<void> {
  const leftBehind = companions.names.join(', ');
  const resolve = async (client: { config: { region: () => Promise<string> } }) => {
    try {
      return canonicalizeRegion((await client.config.region())?.trim());
    } catch {
      return undefined;
    }
  };
  const ccRegion = await resolve(deps.cloudControl);
  const lambdaRegion = await resolve(deps.lambda());
  if (ccRegion === undefined || ccRegion === '' || ccRegion !== lambdaRegion) {
    logger.warn(
      safeMsg`Did not delete what the service created for the remnant ${physicalId}: the Lambda client ` +
        safeMsg`targets region '${lambdaRegion ?? 'unknown'}' but the Cloud Control client targets ` +
        safeMsg`'${ccRegion ?? 'unknown'}'. Remove by hand: ${leftBehind}`
    );
    return;
  }
  try {
    await companions.sweep();
    logger.debug(
      safeMsg`Removed what the service created for the remnant ${physicalId}: ${leftBehind}`
    );
  } catch (error) {
    logger.warn(
      safeMsg`Failed to delete what the service created for the remnant ${physicalId}; remove by hand ` +
        safeMsg`(${leftBehind}): ${describeAwsFailure(error).detail}`
    );
  }
}
