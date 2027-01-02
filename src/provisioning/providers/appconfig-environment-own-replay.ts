import {
  ListDeploymentsCommand,
  ListEnvironmentsCommand,
  ListTagsForResourceCommand,
  type AppConfigClient,
  type CreateEnvironmentCommandInput,
  type Environment,
  type Monitor,
} from '@aws-sdk/client-appconfig';
import { isDeepStrictEqual } from 'node:util';
import { hasReplayMayCollide, isNameCollisionError } from '../../deployment/retryable-errors.js';
import { getStackRecords } from '../../deployment/stack-records-scope.js';
import { injectiveKey } from '../../state/record-keys.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import {
  AmbiguousCreateLatch,
  RecentIdSet,
  type AmbiguousCreateWindow,
} from './ambiguous-create.js';

const TYPE = 'AWS::AppConfig::Environment';

const MAX_PAGES = 100;

export const createEnvironmentLatch = new AmbiguousCreateLatch('appconfig:CreateEnvironment');

/** An environment another resource of this process owns is never adopted. */
const environmentsOfThisProcess = new RecentIdSet();

export function claimEnvironment(applicationId: string, environmentId: string): void {
  environmentsOfThisProcess.add(injectiveKey(applicationId, environmentId));
}

export function resetEnvironmentReplayForTests(): void {
  createEnvironmentLatch.resetForTests();
  environmentsOfThisProcess.resetForTests();
}

/** AppConfig answers a taken name with a plain `BadRequestException`; only its text tells. */
function isEnvironmentNameTaken(error: unknown): boolean {
  return error instanceof Error && isNameCollisionError(error.message);
}

const monitorKeys = (monitors: readonly Monitor[] | undefined): string[] =>
  (monitors ?? []).map((m) => JSON.stringify([m.AlarmArn ?? '', m.AlarmRoleArn ?? ''])).sort();

function recordedByThisStack(physicalId: string): boolean {
  const view = getStackRecords();
  return [
    ...(view?.recorded?.() ?? []),
    ...(view?.previous?.() ?? []),
    ...(view?.live() ?? []),
  ].some(([, record]) => record.resourceType === TYPE && record.physicalId === physicalId);
}

async function environmentsNamed(
  client: AppConfigClient,
  applicationId: string,
  name: string
): Promise<Environment[] | undefined> {
  const found: Environment[] = [];
  let token: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const out = await client.send(
      new ListEnvironmentsCommand({
        ApplicationId: applicationId,
        ...(token !== undefined && { NextToken: token }),
      })
    );
    found.push(...(out.Items ?? []).filter((env) => env.Name === name));
    token = out.NextToken || undefined;
    if (token === undefined) return found;
  }
  return undefined;
}

export interface OwnReplayQuery {
  readonly client: AppConfigClient;
  readonly sent: CreateEnvironmentCommandInput & { ApplicationId: string; Name: string };
  readonly createError: unknown;
  readonly carried: AmbiguousCreateWindow | undefined;
  readonly logicalId: string;
  readonly environmentArn: (environmentId: string) => Promise<string>;
  readonly debug: (message: string) => void;
}

/**
 * The id of the environment an earlier send of this create made, or `undefined` to keep AWS's
 * refusal. AppConfig reports no creation date, so a holder must also match everything sent and have
 * no deployment: taking over an identical one of another owner then loses nothing.
 */
export async function ownReplayedEnvironment(query: OwnReplayQuery): Promise<string | undefined> {
  const { client, sent, createError, carried, logicalId, debug } = query;
  if (carried === undefined && !hasReplayMayCollide(createError)) return undefined;
  if (!isEnvironmentNameTaken(createError)) return undefined;
  const refuse = (why: string): undefined => {
    debug(
      safeMsg`AppConfig environment ${logicalId}: ${why}, so the environment that holds the name is not taken for this create's own`
    );
    return undefined;
  };
  try {
    const named = await environmentsNamed(client, sent.ApplicationId, sent.Name);
    if (named?.length !== 1) return refuse('not exactly one environment of that name was listed');
    const environment = named[0]!;
    if (!environment.Id) return refuse('the listed environment has no id');
    if ((environment.Description ?? '') !== (sent.Description ?? '')) {
      return refuse('its description differs');
    }
    if (!isDeepStrictEqual(monitorKeys(environment.Monitors), monitorKeys(sent.Monitors))) {
      return refuse('its monitors differ');
    }
    const { Tags: tags } = await client.send(
      new ListTagsForResourceCommand({ ResourceArn: await query.environmentArn(environment.Id) })
    );
    if (!isDeepStrictEqual({ ...tags }, { ...sent.Tags })) return refuse('its tags differ');
    const deployments = await client.send(
      new ListDeploymentsCommand({
        ApplicationId: sent.ApplicationId,
        EnvironmentId: environment.Id,
      })
    );
    if ((deployments.Items ?? []).length > 0 || deployments.NextToken) {
      return refuse('it has deployments');
    }
    const physicalId = `${sent.ApplicationId}|${environment.Id}`;
    // Keep this check and the claim in one synchronous step after the last read.
    if (
      environmentsOfThisProcess.has(injectiveKey(sent.ApplicationId, environment.Id)) ||
      recordedByThisStack(physicalId)
    ) {
      return refuse('another resource of this stack owns it');
    }
    claimEnvironment(sent.ApplicationId, environment.Id);
    return environment.Id;
  } catch (readError) {
    return refuse(`reading it failed (${describeAwsFailure(readError).summary})`);
  }
}
