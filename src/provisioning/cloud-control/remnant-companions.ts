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
 * Service-created companions of a failed-CREATE remnant (go-to-k/cdkd#7997).
 *
 * Some create handlers have the SERVICE create resources of its own before
 * the create can fail, named after the primary resource. Deleting the
 * remnant through Cloud Control does not always remove them: a Synthetics
 * canary whose `CreateFunction` failed (the just-created role's propagation
 * race) has already had its code layer published, and `DeleteCanary` on that
 * ERROR canary deletes no layer, whatever `ProvisionedResourceCleanup` says.
 * The layer is in no state record, so nothing ever removes it.
 *
 * Each row reads, BEFORE the remnant delete, what identifies the remnant's
 * companions (the delete erases it), and returns a sweep to run after the
 * remnant is gone. Companions are addressed by an identity read from the
 * remnant itself, never by a name prefix: a prefix would also match the
 * companions of a live resource of the same name. Runs only on the failed
 * CREATE path, so an ordinary deploy pays nothing.
 */

export interface RemnantCompanionDeps {
  cloudControl: CloudControlClient;
  /** Read only when a row needs it, so no other type builds a Lambda client. */
  lambda: () => LambdaClient;
}

export interface RemnantCompanions {
  /** Human-readable names of the companions, for the log lines. */
  names: readonly string[];
  /** Deletes the companions; each one already gone counts as removed. */
  sweep: () => Promise<void>;
}

type CompanionReader = (
  physicalId: string,
  deps: RemnantCompanionDeps
) => Promise<RemnantCompanions | undefined>;

/**
 * Synthetics names the canary's backing function and code layer
 * `cwsyn-<canary name>-<canary Id>` (measured: CloudTrail `CreateCanary`
 * response `id` equals the UUID in both names). The Id is minted per canary,
 * so the name identifies this remnant's companions and no other canary's.
 */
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
  const name = `cwsyn-${physicalId}-${id}`;
  // A Lambda function name holds 64 characters, so a longer canary name gets
  // a spelling cdkd has not measured; a guessed name would answer not-found
  // and read as removed.
  if (name.length > LAMBDA_FUNCTION_NAME_MAX) {
    throw new Error(
      `the canary name is too long for cdkd to derive what Synthetics named for it; ` +
        `look for a Lambda function and layer whose names start with cwsyn- and end with ${id}`
    );
  }
  return {
    names: [`Lambda function ${name}`, `Lambda layer ${name}`],
    sweep: async () => {
      try {
        await deps.lambda().send(new DeleteFunctionCommand({ FunctionName: name }));
      } catch (error) {
        if (!isLambdaNotFound(error)) throw error;
      }
      // Every page first: deleting while paging could shift the marker.
      const versions: number[] = [];
      let marker: string | undefined;
      do {
        let page;
        try {
          page = await deps
            .lambda()
            .send(new ListLayerVersionsCommand({ LayerName: name, Marker: marker }));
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
          await deps
            .lambda()
            .send(new DeleteLayerVersionCommand({ LayerName: name, VersionNumber: version }));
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

/**
 * The types whose remnant leaves service-created companions. A type joins
 * when a failed create is MEASURED to leave one (a CloudTrail trace of the
 * service creating it and the remnant delete not removing it).
 */
export const REMNANT_COMPANION_READERS: Readonly<Record<string, CompanionReader>> = {
  'AWS::Synthetics::Canary': canaryCompanions,
};

interface Logger {
  info(message: string): void;
  debug(message: string): void;
  warn(message: string): void;
}

/**
 * Reads the remnant's companions before its delete. Never throws: a failed
 * read is warned (naming what may be left) and answers `undefined`, since
 * the remnant delete and the original create error must go ahead.
 */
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
 * Deletes the captured companions once the remnant is gone. The Lambda
 * client must target the Cloud Control client's region: companion names are
 * region-scoped, and a wrong-region delete would answer not-found and be
 * read as removed. Never throws; a failure is warned with the names to
 * remove by hand.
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
