import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displaySafe } from '../../utils/display-safe.js';
import type { IdLogSink } from './id-log.js';
import { maskCallerIdentity } from './caller-identity.js';
import { waitUnlessInterrupted } from './handler-settle.js';
import { waitReads } from '../status-read-again.js';

/**
 * Cloud Control reports SUCCESS but never removes (or applies a refused change to) these Tags;
 * apply them via Service Catalog.
 */
export const SC_PROVISIONED_PRODUCT_TYPE = 'AWS::ServiceCatalog::CloudFormationProvisionedProduct';

export interface ScTag {
  Key: string;
  Value: string;
}

type Bag = Record<string, unknown>;

export function canonicalTags(value: unknown): ScTag[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return undefined;
  const out: ScTag[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) return undefined;
    const { Key, Value } = entry as { Key?: unknown; Value?: unknown };
    if (typeof Key !== 'string' || typeof Value !== 'string') return undefined;
    out.push({ Key, Value });
  }
  return out.sort((a, b) => (a.Key < b.Key ? -1 : a.Key > b.Key ? 1 : 0));
}

export function unreadableTagKeys(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return ['Tags'];
  const out: string[] = [];
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== 'object' || entry === null) {
      out.push(`#${index}`);
      continue;
    }
    const { Key, Value } = entry as { Key?: unknown; Value?: unknown };
    if (typeof Key !== 'string') out.push(`#${index}`);
    else if (typeof Value !== 'string') out.push(Key);
  }
  return out;
}

export function provisionedProductTagsToApply(
  resourceType: string,
  previous: Bag,
  desired: Bag,
  options: { desiredFromAwsReadback?: boolean | undefined } = {}
): ScTag[] | undefined {
  if (resourceType !== SC_PROVISIONED_PRODUCT_TYPE) return undefined;
  if (options.desiredFromAwsReadback === true) return undefined;
  const before = canonicalTags(previous['Tags']);
  const after = canonicalTags(desired['Tags']);
  if (after === undefined) return undefined;
  if (before !== undefined && JSON.stringify(before) === JSON.stringify(after)) return undefined;
  return after;
}

export interface ProvisionedProductState {
  status: string | undefined;
  productId: string | undefined;
  provisioningArtifactId: string | undefined;
  recordId: string | undefined;
}

export interface RecordState {
  status: string | undefined;
  pathId: string | undefined;
  errors: string[];
}

export interface ProvisionedProductTagClient {
  describe(id: string): Promise<ProvisionedProductState | undefined>;
  describeRecord(recordId: string): Promise<RecordState>;
  parameterKeys(
    productId: string,
    artifactId: string,
    pathId: string | undefined
  ): Promise<string[]>;
  update(input: {
    id: string;
    productId: string;
    artifactId: string;
    pathId: string | undefined;
    parameterKeys: string[];
    preferences: Record<string, unknown> | undefined;
    tags: ScTag[];
  }): Promise<string>;
  destroy(): void;
}

const PREFERENCE_KEYS = [
  'StackSetAccounts',
  'StackSetRegions',
  'StackSetFailureToleranceCount',
  'StackSetFailureTolerancePercentage',
  'StackSetMaxConcurrencyCount',
  'StackSetMaxConcurrencyPercentage',
  'StackSetOperationType',
] as const;

/**
 * Send declared preferences: Service Catalog defaults omitted ones to every account and region of
 * the STACKSET constraint.
 */
export function declaredPreferences(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of PREFERENCE_KEYS) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const BUSY_STATUSES: ReadonlySet<string> = new Set(['UNDER_CHANGE', 'PLAN_IN_PROGRESS']);
/** IN_PROGRESS_IN_ERROR means the update failed and is being remediated. */
const RECORD_DONE: ReadonlySet<string> = new Set(['SUCCEEDED', 'FAILED', 'IN_PROGRESS_IN_ERROR']);

const POLL_MS = 5_000;
const WAIT_LIMIT_MS = 60 * 60_000;

export async function buildProvisionedProductTagClient(
  regionOf: () => Promise<string | undefined>
): Promise<ProvisionedProductTagClient> {
  let region: string | undefined;
  try {
    region = canonicalizeRegion((await regionOf())?.trim());
  } catch {
    region = undefined;
  }
  if (region === undefined || region === '') {
    throw markNonRetryable(
      new Error(
        "cdkd could not resolve the Cloud Control client's region, so it cannot apply the provisioned product's Tags through Service Catalog. Re-run with --region set to the stack's region."
      )
    );
  }
  const {
    ServiceCatalogClient,
    DescribeProvisionedProductCommand,
    DescribeRecordCommand,
    DescribeProvisioningParametersCommand,
    UpdateProvisionedProductCommand,
  } = await import('@aws-sdk/client-service-catalog');
  const client = new ServiceCatalogClient({ ...ambientClientDefaults(), region });
  return {
    async describe(id) {
      let response;
      try {
        response = await client.send(new DescribeProvisionedProductCommand({ Id: id }));
      } catch (error) {
        if ((error as { name?: unknown }).name === 'ResourceNotFoundException') return undefined;
        throw error;
      }
      const detail = response.ProvisionedProductDetail;
      if (detail === undefined) return undefined;
      return {
        status: detail.Status,
        productId: detail.ProductId,
        provisioningArtifactId: detail.ProvisioningArtifactId,
        recordId: detail.LastSuccessfulProvisioningRecordId ?? detail.LastRecordId,
      };
    },
    async describeRecord(recordId) {
      const response = await client.send(new DescribeRecordCommand({ Id: recordId }));
      const detail = response.RecordDetail;
      return {
        status: detail?.Status,
        pathId: detail?.PathId,
        errors: (detail?.RecordErrors ?? [])
          .map((e) => [e.Code, e.Description].filter((s) => s !== undefined && s !== '').join(': '))
          .filter((s) => s !== ''),
      };
    },
    async parameterKeys(productId, artifactId, pathId) {
      const response = await client.send(
        new DescribeProvisioningParametersCommand({
          ProductId: productId,
          ProvisioningArtifactId: artifactId,
          ...(pathId !== undefined ? { PathId: pathId } : {}),
        })
      );
      return (response.ProvisioningArtifactParameters ?? [])
        .map((p) => p.ParameterKey)
        .filter((k): k is string => typeof k === 'string' && k !== '');
    },
    async update(input) {
      const response = await client.send(
        new UpdateProvisionedProductCommand({
          ProvisionedProductId: input.id,
          ProductId: input.productId,
          ProvisioningArtifactId: input.artifactId,
          ...(input.pathId !== undefined ? { PathId: input.pathId } : {}),
          ProvisioningParameters: input.parameterKeys.map((Key) => ({
            Key,
            UsePreviousValue: true,
          })),
          ...(input.preferences !== undefined
            ? { ProvisioningPreferences: input.preferences }
            : {}),
          Tags: input.tags,
        })
      );
      const recordId = response.RecordDetail?.RecordId;
      if (recordId === undefined || recordId === '') {
        throw new Error('UpdateProvisionedProduct returned no record id');
      }
      return recordId;
    },
    destroy() {
      client.destroy();
    },
  };
}

export interface ProvisionedProductTagsInput {
  logicalId: string;
  physicalId: string;
  resourceType: string;
  properties: Bag;
  previousProperties: Bag;
  desiredFromAwsReadback?: boolean | undefined;
  log: IdLogSink;
  reportUnapplied?: ((path: string[]) => void) | undefined;
}

export interface ProvisionedProductTagsDeps {
  buildClient?: (
    regionOf: () => Promise<string | undefined>
  ) => Promise<ProvisionedProductTagClient>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pause?: (ms: number, what: string) => Promise<boolean>;
}

const ACCESS_DENIED = /AccessDenied|UnauthorizedOperation|NotAuthorized/;

const TAG_UPDATES_NOT_PERMITTED = /Tag updates not permitted/i;

export function isTagUpdateRefusal(error: unknown): boolean {
  const message = (error as { message?: unknown } | undefined)?.message;
  return typeof message === 'string' && TAG_UPDATES_NOT_PERMITTED.test(message);
}

const failureText = (error: unknown): string =>
  displaySafe(maskCallerIdentity(describeAwsFailure(error).detail));

export async function applyProvisionedProductTags(
  provider: {
    cloudControlClient: { config: { region: () => Promise<string | undefined> } };
    sleep(ms: number): Promise<void>;
  },
  input: ProvisionedProductTagsInput,
  deps: ProvisionedProductTagsDeps = {}
): Promise<void> {
  const { logicalId, physicalId, resourceType, log } = input;
  const tags = provisionedProductTagsToApply(
    resourceType,
    input.previousProperties,
    input.properties,
    { desiredFromAwsReadback: input.desiredFromAwsReadback }
  );
  if (tags === undefined) {
    const unreadable =
      resourceType === SC_PROVISIONED_PRODUCT_TYPE && input.desiredFromAwsReadback !== true
        ? unreadableTagKeys(input.properties['Tags'])
        : [];
    if (unreadable.length > 0) {
      log.warn(
        `${logicalId}: cdkd cannot send the provisioned product's Tags to Service Catalog: ${unreadable.length === 1 ? 'the tag' : 'the tags'} ${unreadable.join(', ')} ${unreadable.length === 1 ? 'has' : 'have'} no string Key and Value. the tags in AWS stay as the Cloud Control update left them and the record keeps the previous Tags; spell each tag value as a string (go-to-k/cdkd#8180).`
      );
      input.reportUnapplied?.(['Tags']);
    }
    return;
  }
  const sleep = deps.sleep ?? ((ms: number) => provider.sleep(ms));
  const now = deps.now ?? Date.now;
  const pause =
    deps.pause ?? ((ms: number, what: string) => waitUnlessInterrupted(sleep, ms, what));
  const pendingHint = async (recordId: string): Promise<string> => {
    let region: string | undefined;
    try {
      region = await provider.cloudControlClient.config.region();
    } catch {
      region = undefined;
    }
    return ` Service Catalog may still apply record ${recordId} after this failure: check it with aws servicecatalog describe-record --id ${recordId}${region ? ` --region ${region}` : ''}.`;
  };
  const fail = (what: string, cause?: unknown, pending = ''): never => {
    const causeText = cause === undefined ? '' : ` (${failureText(cause)})`;
    const causeName = (cause as { name?: unknown } | undefined)?.name;
    const denied = typeof causeName === 'string' && ACCESS_DENIED.test(causeName);
    const hint = denied
      ? ' The caller needs servicecatalog:DescribeProvisionedProduct, servicecatalog:DescribeRecord, servicecatalog:DescribeProvisioningParameters and servicecatalog:UpdateProvisionedProduct for this step.'
      : '';
    const error = new ProvisioningError(
      `${logicalId}: cdkd's Service Catalog update that applies the provisioned product's Tags ${what}${causeText}.${hint} The tags in AWS are not the template's (go-to-k/cdkd#8180).${pending}`,
      resourceType,
      logicalId,
      physicalId,
      cause instanceof Error ? cause : undefined
    );
    // Verdicts and denials are non-retryable; AWS errors stay retryable since this step is
    // idempotent.
    throw denied || cause === undefined ? markNonRetryable(error) : error;
  };

  const client = await (deps.buildClient ?? buildProvisionedProductTagClient)(() =>
    provider.cloudControlClient.config.region()
  );
  try {
    const reads = waitReads(log, `${logicalId} provisioned product`, 'ends-on-interrupt');
    let state: ProvisionedProductState | undefined;
    let read: { value: ProvisionedProductState | undefined } | undefined;
    const settleBy = now() + WAIT_LIMIT_MS;
    for (;;) {
      try {
        read = await reads.answer(() => client.describe(physicalId));
      } catch (error) {
        return fail('could not read the provisioned product', error);
      }
      if (read) {
        state = read.value;
        if (state === undefined) return fail('found the provisioned product gone');
        if (state.status === undefined || !BUSY_STATUSES.has(state.status)) break;
      }
      if (now() >= settleBy)
        return fail(
          `timed out waiting for it to leave status ${state?.status ?? 'unknown'}${reads.note()}`
        );
      if (!(await pause(POLL_MS, 'the provisioned product to settle'))) {
        return fail('was interrupted before it was sent');
      }
    }
    const { productId, provisioningArtifactId: artifactId, recordId: lastRecord } = state;
    if (productId === undefined || artifactId === undefined) {
      return fail('could not read its product and version');
    }
    let pathId: string | undefined;
    let parameterKeys: string[];
    let recordId: string;
    try {
      if (lastRecord !== undefined) pathId = (await client.describeRecord(lastRecord)).pathId;
      parameterKeys = await client.parameterKeys(productId, artifactId, pathId);
      log.info(
        `${logicalId}: applying the provisioned product's Tags through Service Catalog's UpdateProvisionedProduct (same product, version and parameters), as CloudFormation sends them (go-to-k/cdkd#8180)`
      );
      recordId = await client.update({
        id: physicalId,
        productId,
        artifactId,
        pathId,
        parameterKeys,
        preferences: declaredPreferences(input.properties['ProvisioningPreferences']),
        tags,
      });
    } catch (error) {
      if (isTagUpdateRefusal(error)) {
        log.warn(
          `${logicalId}: Service Catalog refused the provisioned product's Tags change (${failureText(error)}); the tags stay as they were in AWS, as CloudFormation leaves them, and the record keeps the previous Tags so the next deploy tries again. To allow tag changes, add a RESOURCE_UPDATE constraint with TagUpdateOnProvisionedProduct set to ALLOWED to the product in its portfolio (go-to-k/cdkd#8180).`
        );
        input.reportUnapplied?.(['Tags']);
        return;
      }
      return fail('was refused', error);
    }
    const doneBy = now() + WAIT_LIMIT_MS;
    for (;;) {
      let record: RecordState | undefined;
      try {
        record = await reads.next(() => client.describeRecord(recordId));
      } catch (error) {
        return fail(`could not read its record ${recordId}`, error, await pendingHint(recordId));
      }
      if (record?.status === 'SUCCEEDED') return;
      if (record?.status !== undefined && RECORD_DONE.has(record.status)) {
        const errors =
          record.errors.length > 0
            ? `: ${displaySafe(maskCallerIdentity(record.errors.join('; ')))}`
            : '';
        return fail(`ended ${record.status} (record ${recordId}${errors})`);
      }
      if (now() >= doneBy) {
        return fail(
          `timed out with record ${recordId} still ${record?.status ?? 'unknown'}${reads.note()}`,
          undefined,
          await pendingHint(recordId)
        );
      }
      if (!(await pause(POLL_MS, 'the provisioned product tag update'))) {
        return fail(
          `was interrupted while record ${recordId} was still ${record?.status ?? 'unknown'}`,
          undefined,
          await pendingHint(recordId)
        );
      }
    }
  } finally {
    client.destroy();
  }
}
