import type {
  Canary,
  GetCanaryResponse,
  SyntheticsClient as Synthetics,
} from '@aws-sdk/client-synthetics';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { isPermissionDenial } from '../identity-read-denied.js';
import { startInterruptWatch, type InterruptWatch } from '../interrupt-watch.js';
import { abandonedRequestOf, isWaitAbandonedError } from '../wait-abandoned.js';
import { maskCallerIdentity } from './caller-identity.js';
import { NoAnswerError, withReadDeadline } from './companion-read-deadline.js';
import { sleepUnlessInterrupted } from './handler-settle.js';
import { canaryCompanionName, canaryCompanionsOf } from './remnant-companions.js';

export const CANARY_TYPE = 'AWS::Synthetics::Canary';

export function isMultiLocationCanary(
  resourceType: string,
  properties: Record<string, unknown> | undefined
): boolean {
  const replicas = properties?.['Replicas'];
  return (
    resourceType === CANARY_TYPE &&
    replicas != null &&
    !(Array.isArray(replicas) && replicas.length === 0)
  );
}

/** AWS mints this per request, so a failure text that has one belongs to a single create. */
const REQUEST_ID = /\bRequest ID: [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/;

export type CanaryFailedAt = 'primary' | 'replica';

/**
 * Where the live canary shows the very failure this create got, or undefined when it does not. The
 * name, role and settings prove nothing: another holder can have the same ones.
 */
export function canaryFailedAt(
  handlerText: string | undefined,
  name: string,
  live: Canary,
  acceptedAt: Date | undefined
): CanaryFailedAt | undefined {
  if (handlerText === undefined || !REQUEST_ID.test(handlerText)) return undefined;
  if (!live.Id || live.Name !== name) return undefined;
  if (live.MultiLocationConfig?.LocationType !== 'Primary') return undefined;
  // Both are AWS's clocks. An older canary can show the same text when this create only read it.
  const created = live.Timeline?.Created?.getTime() ?? NaN;
  if (acceptedAt === undefined || !(created >= acceptedAt.getTime())) return undefined;
  if (live.Status?.State === 'ERROR' && live.Status.StateReason === handlerText) return 'primary';
  const inReplica = (live.MultiLocationConfig.Replicas ?? []).some(
    ({ Location, ReplicationStatus }) =>
      Location !== undefined &&
      ReplicationStatus?.StateReason !== undefined &&
      handlerText === `Replication failed: ${Location}: ${ReplicationStatus.StateReason}`
  );
  return inReplica ? 'replica' : undefined;
}

/**
 * `kept`: no delete was accepted; `id` is set when the canary is proven to be this create's.
 * `unconfirmed`: one was sent for it, but cdkd did not see its name free in every Region.
 */
export type CanaryRemnantOutcome =
  | { outcome: 'removed' }
  | { outcome: 'kept'; reason: string; id?: string }
  | {
      outcome: 'unconfirmed';
      reason: string;
      id: string;
      /** What the delete may have left beside the canary. */
      leftover?: string;
      /** The accepted Cloud Control delete whose end cdkd did not see. */
      deleteToken?: string;
    };

export interface CanaryRemnantInput {
  name: string;
  handlerText: string | undefined;
  /** When AWS accepted the create, by its own clock. */
  acceptedAt: Date | undefined;
  properties: Record<string, unknown> | undefined;
  region: () => Promise<string | undefined>;
  /** Sends one Cloud Control delete, with no resend, and waits for its verdict. */
  deleteThroughCloudControl: (region: string, watch: InterruptWatch) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  retryDelaysMs: readonly number[];
  onProven: () => void;
  info: (message: string) => void;
  warn: (message: string) => void;
}

export const CANARY_ANSWER_TIMEOUT_MS = 30_000;
const GONE_POLL_MS = 2_000;
export const GONE_WAIT_MS = 120_000;

const LAMBDA_PERMISSIONS =
  'lambda:DeleteFunction, lambda:ListLayerVersions and lambda:DeleteLayerVersion';
const DELETE_PERMISSIONS =
  'synthetics:DeleteCanary, synthetics:UpdateCanary, synthetics:ReplicateCanary, ' +
  LAMBDA_PERMISSIONS;

/** " (its class)", or nothing when the class says nothing. */
function errorClass(error: unknown): string {
  if (error instanceof NoAnswerError) return ' (no answer)';
  const name = (error as { name?: unknown } | null | undefined)?.name;
  return typeof name === 'string' && name !== 'Error' && /^[A-Za-z0-9]{1,64}$/.test(name)
    ? ` (${name})`
    : '';
}

function unreadReason(error: unknown, region: string): string {
  const what = `could not read the canary in ${region}${errorClass(error)}`;
  return isPermissionDenial(error) ? `${what}; allow synthetics:GetCanary there` : what;
}

/** An IAM denial names the caller, so the account and principal are masked. */
function failureText(error: unknown): string {
  return maskCallerIdentity(describeAwsFailure(error).detail);
}

function isDeleteDenied(error: unknown): boolean {
  return (
    isPermissionDenial(error) || (error as { ccErrorCode?: unknown }).ccErrorCode === 'AccessDenied'
  );
}

/** Undefined when a declared location is not a Region name, as its replica could not be checked. */
function declaredLocations(properties: Record<string, unknown> | undefined): string[] | undefined {
  const replicas = properties?.['Replicas'];
  if (!Array.isArray(replicas)) return undefined;
  const locations: string[] = [];
  for (const replica of replicas as unknown[]) {
    const location = (replica as { Location?: unknown } | null | undefined)?.Location;
    if (typeof location !== 'string' || !/^[a-z]{2}(-[a-z]+)+-\d+$/.test(location)) {
      return undefined;
    }
    locations.push(location);
  }
  return locations;
}

interface OwnCanary {
  id: string;
  failedAt: CanaryFailedAt;
  primary: string;
  /** Every other Region that has, or was to have, a replica. */
  others: readonly string[];
}

type ReadCanary = (region: string, limitMs?: number) => Promise<Canary | undefined>;

/** Deletes a failed multi-location canary, but only one that `canaryFailedAt` proves this create made. */
export async function removeOwnFailedCanary(
  input: CanaryRemnantInput
): Promise<CanaryRemnantOutcome> {
  const { name, handlerText } = input;
  if (handlerText === undefined || !REQUEST_ID.test(handlerText)) {
    return { outcome: 'kept', reason: 'the failure names no AWS request to look for' };
  }
  const primary = await input.region();
  const declared = declaredLocations(input.properties);
  if (primary === undefined || declared === undefined) {
    return { outcome: 'kept', reason: 'cdkd could not tell which Regions to check' };
  }
  const { DeleteCanaryCommand, GetCanaryCommand, SyntheticsClient } =
    await import('@aws-sdk/client-synthetics');
  const clients = new Map<string, Synthetics>();
  // A delete goes by name, so every send, an SDK retry included, needs a fresh proof of its own.
  const deleter = new SyntheticsClient({
    ...ambientClientDefaults(),
    region: primary,
    maxAttempts: 1,
  });
  const read: ReadCanary = async (region, limitMs = CANARY_ANSWER_TIMEOUT_MS) => {
    let client = clients.get(region);
    if (client === undefined) {
      client = new SyntheticsClient({ ...ambientClientDefaults(), region });
      clients.set(region, client);
    }
    const reader = client;
    return readCanary(
      (abortSignal) => reader.send(new GetCanaryCommand({ Name: name }), { abortSignal }),
      Math.min(limitMs, CANARY_ANSWER_TIMEOUT_MS)
    );
  };
  const watch = startInterruptWatch('The delete of a failed canary');
  try {
    let live: Canary | undefined;
    try {
      live = await read(primary);
    } catch (error) {
      return { outcome: 'kept', reason: `cdkd ${unreadReason(error, primary)}` };
    }
    if (live === undefined) {
      return { outcome: 'kept', reason: `no canary has that name in ${primary} now` };
    }
    const failedAt = canaryFailedAt(handlerText, name, live, input.acceptedAt);
    if (failedAt === undefined) {
      return {
        outcome: 'kept',
        reason:
          `the canary that has the name in ${primary} does not show this request's failure, ` +
          'or was not made after this request started',
      };
    }
    const listed = (live.MultiLocationConfig?.Replicas ?? []).flatMap(
      ({ Location }) => Location ?? []
    );
    const own: OwnCanary = {
      id: live.Id!,
      failedAt,
      primary,
      others: [...new Set([...declared, ...listed])].filter((region) => region !== primary),
    };
    const send = async (): Promise<void> => {
      // Cloud Control removes the replicas by updating the primary, which AWS refuses for one that
      // never got its function; DeleteCanary refuses a primary that still has replicas.
      if (failedAt === 'replica') return input.deleteThroughCloudControl(primary, watch);
      const command = new DeleteCanaryCommand({ Name: name, DeleteLambda: true });
      await withReadDeadline(
        (abortSignal) => deleter.send(command, { abortSignal }),
        CANARY_ANSWER_TIMEOUT_MS,
        'the delete request'
      );
    };
    const refusal =
      (await deleteWhileItIsOurs(input, own, send, read, watch)) ??
      (await pollForFreeName(input, own, read, watch));
    if (refusal !== undefined) {
      return refusal.outcome === 'unconfirmed' && failedAt === 'replica'
        ? { ...refusal, leftover: companionText(input, own) }
        : refusal;
    }
    // DeleteLambda covers the primary route; Cloud Control follows ProvisionedResourceCleanup.
    if (failedAt === 'replica') await removeFunctions(input, own, watch);
    return { outcome: 'removed' };
  } finally {
    watch.dispose();
    deleter.destroy();
    for (const client of clients.values()) client.destroy();
  }
}

async function readCanary(
  get: (abortSignal: AbortSignal) => Promise<GetCanaryResponse>,
  limitMs: number
): Promise<Canary | undefined> {
  try {
    const { Canary: canary } = await withReadDeadline(get, limitMs);
    if (canary === undefined) throw new Error('GetCanary returned no canary');
    return canary;
  } catch (error) {
    if ((error as { name?: unknown } | null | undefined)?.name === 'ResourceNotFoundException') {
      return undefined;
    }
    throw error;
  }
}

const GONE = Symbol('gone');

/** Why a delete by name must not be sent now, or undefined. Reads the primary last, closest to it. */
async function notOursNow(
  own: OwnCanary,
  read: ReadCanary
): Promise<string | typeof GONE | undefined> {
  for (const region of [...own.others, own.primary]) {
    let live: Canary | undefined;
    try {
      live = await read(region);
    } catch (error) {
      return `cdkd ${unreadReason(error, region)}`;
    }
    if (live === undefined) {
      if (region === own.primary) return GONE;
      continue;
    }
    const at = live.MultiLocationConfig;
    const ours =
      live.Id === own.id &&
      (region === own.primary ||
        (at?.LocationType === 'Replica' && (at.PrimaryLocation ?? own.primary) === own.primary));
    if (!ours) return `another canary has the name in ${region}`;
  }
  return undefined;
}

/** Undefined once a delete was accepted, or the canary was seen gone after one. */
async function deleteWhileItIsOurs(
  input: CanaryRemnantInput,
  own: OwnCanary,
  send: () => Promise<void>,
  read: ReadCanary,
  watch: InterruptWatch
): Promise<CanaryRemnantOutcome | undefined> {
  const { id } = own;
  let refused = '';
  for (let attempt = 0; ; attempt++) {
    const stop = await notOursNow(own, read);
    if (stop === GONE) {
      if (attempt > 0) return undefined;
      return { outcome: 'kept', id, reason: `it is no longer in ${own.primary}` };
    }
    if (stop !== undefined) {
      return attempt === 0
        ? { outcome: 'kept', id, reason: stop }
        : { outcome: 'unconfirmed', id, reason: `${refused}, and ${stop}` };
    }
    if (watch.isInterrupted()) {
      return attempt === 0
        ? { outcome: 'kept', id, reason: 'cdkd was interrupted before it sent a delete' }
        : { outcome: 'unconfirmed', id, reason: `${refused} and cdkd was interrupted` };
    }
    if (attempt === 0) input.onProven();
    try {
      await send();
      return undefined;
    } catch (error) {
      // First: a denied read of the delete's status is not a denied delete.
      if (isWaitAbandonedError(error)) {
        const deleteToken = abandonedRequestOf(error)?.requestToken;
        return {
          outcome: 'unconfirmed',
          id,
          reason: 'AWS accepted the delete, but cdkd stopped waiting before it saw the end',
          ...(deleteToken !== undefined && { deleteToken }),
        };
      }
      const delay = input.retryDelaysMs[attempt];
      const denied = isDeleteDenied(error);
      const again = !denied && delay !== undefined;
      (again ? input.info : input.warn)(
        safeMsg`The delete of the failed canary ${input.name} (${id}) did not succeed: ${failureText(error)}` +
          (again ? `; cdkd checks the canary and tries again in ${delay / 1000}s` : '')
      );
      if (denied) {
        const reason = `AWS denied its delete; allow ${DELETE_PERMISSIONS}`;
        // Cloud Control's handler makes several calls, so its denial can follow an accepted one.
        return attempt === 0 && isPermissionDenial(error)
          ? { outcome: 'kept', id, reason }
          : { outcome: 'unconfirmed', id, reason };
      }
      refused =
        error instanceof NoAnswerError
          ? 'its delete got no answer'
          : `its delete failed${errorClass(error)}`;
      if (delay === undefined) return { outcome: 'unconfirmed', id, reason: refused };
      if (!(await sleepUnlessInterrupted(input.sleep, delay, watch))) {
        return { outcome: 'unconfirmed', id, reason: `${refused} and the wait was interrupted` };
      }
    }
  }
}

async function pollForFreeName(
  input: CanaryRemnantInput,
  own: OwnCanary,
  read: ReadCanary,
  watch: InterruptWatch
): Promise<CanaryRemnantOutcome | undefined> {
  const { id } = own;
  const regions = [own.primary, ...own.others];
  const endsAt = Date.now() + GONE_WAIT_MS;
  let announced = false;
  for (const region of regions) {
    let why = `cdkd ran out of time to check ${region}`;
    for (;;) {
      const leftMs = endsAt - Date.now();
      if (leftMs <= 0) return { outcome: 'unconfirmed', id, reason: why };
      try {
        const live = await read(region, leftMs);
        if (live === undefined) break;
        if (live.Id !== id) {
          return {
            outcome: 'unconfirmed',
            id,
            reason: `another canary has the name in ${region} now`,
          };
        }
        why = `it still has the name in ${region}`;
      } catch (error) {
        // A read cut short by the bound says less than the read before it.
        const cutShort = error instanceof NoAnswerError && leftMs < CANARY_ANSWER_TIMEOUT_MS;
        if (!cutShort) why = `cdkd ${unreadReason(error, region)}`;
        if (isPermissionDenial(error)) return { outcome: 'unconfirmed', id, reason: why };
      }
      if (!announced) {
        announced = true;
        input.info(
          safeMsg`Waiting up to ${GONE_WAIT_MS / 1000}s for the failed canary ${input.name} to leave ${regions.join(', ')}`
        );
      }
      const pauseMs = Math.min(GONE_POLL_MS, Math.max(0, endsAt - Date.now()));
      if (!(await sleepUnlessInterrupted(input.sleep, pauseMs, watch))) {
        return { outcome: 'unconfirmed', id, reason: `${why} and the wait was interrupted` };
      }
    }
  }
  return undefined;
}

/** Their names hold the canary's Id, so no other canary can own them. */
function companionText({ name }: CanaryRemnantInput, { id, primary, others }: OwnCanary): string {
  const companion = canaryCompanionName(name, id);
  const which =
    companion === undefined
      ? safeMsg`a Lambda function and a Lambda layer whose names start with cwsyn- and end with ${id}`
      : safeMsg`the Lambda function and the Lambda layer named ${companion}`;
  return which + safeMsg` in ${[primary, ...others].join(', ')}`;
}

async function removeFunctions(
  input: CanaryRemnantInput,
  own: OwnCanary,
  watch: InterruptWatch
): Promise<void> {
  const { name } = input;
  if (canaryCompanionName(name, own.id) === undefined) {
    input.warn(
      safeMsg`The canary name ${name} is too long for cdkd to know what Synthetics named its Lambda ` +
        'function and layer, so cdkd could not check whether the failed create ' +
        safeMsg`left any. Look for ${companionText(input, own)}.`
    );
    return;
  }
  for (const region of [own.primary, ...own.others]) {
    if (watch.isInterrupted()) {
      input.warn(
        safeMsg`cdkd was interrupted before it checked every Region for what the failed canary ${name} ` +
          safeMsg`left. Look for ${companionText(input, own)}.`
      );
      return;
    }
    const client = new LambdaClient({ ...ambientClientDefaults(), region });
    try {
      await canaryCompanionsOf(name, own.id, () => client).sweep();
    } catch (error) {
      input.warn(
        safeMsg`Could not delete everything Synthetics made for the failed canary ${name} in ${region}: ` +
          safeMsg`${failureText(error)}. Look for ${companionText(input, { ...own, primary: region, others: [] })}, ` +
          'and delete them' +
          (isPermissionDenial(error) ? `, or allow ${LAMBDA_PERMISSIONS}.` : '.')
      );
    } finally {
      client.destroy();
    }
  }
}

/** What the user reads when cdkd neither removed the canary nor retried. */
export function keptCanaryText(
  name: string | undefined,
  outcome: Exclude<CanaryRemnantOutcome, { outcome: 'removed' }> | undefined
): string {
  if (outcome?.id === undefined) {
    const reported = name ? safeMsg` (reported name: ${name})` : '';
    const why = outcome === undefined ? '' : safeMsg` Here: ${outcome.reason}.`;
    return (
      `A multi-location canary${reported} may remain in AWS. cdkd cannot verify ownership by name, ` +
      `so it did not delete or retry.${why} Before retrying, compare the canary ID and execution role ` +
      'with the CreateCanary event in CloudTrail and check each replica region. ' +
      'Remove only resources you verify belong to this request.'
    );
  }
  const canary = safeMsg`the multi-location canary ${name ?? ''} (ID ${outcome.id}) that this request made`;
  const what =
    outcome.outcome === 'kept'
      ? `cdkd did not delete ${canary}, and did not retry: `
      : `cdkd sent a delete for ${canary}, but could not confirm that it is gone, so it did not retry: `;
  const leftover =
    outcome.outcome === 'unconfirmed' && outcome.leftover !== undefined
      ? ` The delete may leave ${outcome.leftover}.`
      : '';
  return (
    what +
    safeMsg`${outcome.reason}.${leftover} Before retrying, remove what is left of the canary with that ` +
    'ID. A canary with another ID is not from this request: leave it, and use another name.'
  );
}
