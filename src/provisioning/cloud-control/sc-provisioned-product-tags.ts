import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displaySafe } from '../../utils/display-safe.js';
import type { IdLogSink } from './id-log.js';
import { maskCallerIdentity } from './caller-identity.js';
import { waitUnlessInterrupted } from './handler-settle.js';

/**
 * go-to-k/cdkd#8180: Cloud Control's update handler for
 * `AWS::ServiceCatalog::CloudFormationProvisionedProduct` leaves two `Tags`
 * changes unapplied while reporting SUCCESS (measured, CloudTrail):
 * - a removal: it never sends `tags: []`, so the stack keeps its tags;
 * - a change Service Catalog refuses ("Tag updates not permitted", a product
 *   without a `RESOURCE_UPDATE` constraint allowing tag updates): the tags
 *   stay, while cdkd's record claimed the new ones.
 * Under `TagUpdateOnProvisionedProduct: ALLOWED` the handler does apply an
 * added or changed tag. The read model never returns `Tags`, so nothing after
 * the update noticed either gap.
 *
 * CloudFormation's update of the same type sends the declared tags, and
 * `tags: []` when the template drops them, which removes the stack's tags
 * (measured).
 *
 * This step does the same after a successful Cloud Control update whose
 * `Tags` changed. It sends `UpdateProvisionedProduct` with the declared tags
 * (`[]` for a removal). The other fields come from AWS: the provisioned
 * product's current product, version and launch path, plus `UsePreviousValue`
 * for every parameter of that version. The call therefore changes the tags
 * and nothing else. The provisioned product's update is asynchronous, so the
 * step waits for it to settle before the call and for the call's record to
 * finish after it. A failed record or a refused call fails the update with
 * AWS's cause; a refused tag change warns and keeps the previous `Tags` in
 * the record, never a silent no-op.
 */
export const SC_PROVISIONED_PRODUCT_TYPE = 'AWS::ServiceCatalog::CloudFormationProvisionedProduct';

export interface ScTag {
  Key: string;
  Value: string;
}

type Bag = Record<string, unknown>;

/**
 * The tags as a canonical sorted list: `[]` when absent, `undefined` when the
 * value is not a list of string `Key` / `Value` pairs (nothing cdkd can send).
 */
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

/**
 * The keys (never the values) of the entries {@link canonicalTags} cannot
 * read: a non-string `Value` (a `CfnInclude` number) or `Key`, or a non-object
 * entry (named by its index).
 */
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

/**
 * The tags to send after the update, or `undefined` when there is nothing to
 * do: another type, a desired side read back from AWS (whose model never holds
 * `Tags`, so its absence says nothing), a desired side cdkd cannot read as
 * tags (the caller warns), or tags equal on both sides (order aside: the
 * schema's `insertionOrder` is false). A previous side cdkd cannot read
 * differs from any readable desired one.
 */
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

/** The provisioned product as Service Catalog describes it. */
export interface ProvisionedProductState {
  status: string | undefined;
  productId: string | undefined;
  provisioningArtifactId: string | undefined;
  /** The last record that succeeded, else the last one. */
  recordId: string | undefined;
}

export interface RecordState {
  status: string | undefined;
  pathId: string | undefined;
  errors: string[];
}

export interface ProvisionedProductTagClient {
  /** `undefined` when the provisioned product is gone. */
  describe(id: string): Promise<ProvisionedProductState | undefined>;
  describeRecord(recordId: string): Promise<RecordState>;
  /** The parameter keys of a product version on a launch path. */
  parameterKeys(
    productId: string,
    artifactId: string,
    pathId: string | undefined
  ): Promise<string[]>;
  /** Send the update; returns its record id. */
  update(input: {
    id: string;
    productId: string;
    artifactId: string;
    pathId: string | undefined;
    parameterKeys: string[];
    /** The declared `ProvisioningPreferences` (a StackSet product), sent as they are. */
    preferences: Record<string, unknown> | undefined;
    tags: ScTag[];
  }): Promise<string>;
  destroy(): void;
}

/** The StackSet preference keys `UpdateProvisioningPreferences` takes, named as the template names them. */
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
 * The declared `ProvisioningPreferences`, for a StackSet product: Service
 * Catalog defaults omitted ones to every account and region of the product's
 * STACKSET constraint, so a tag-only call carries the template's, as the
 * Cloud Control and CloudFormation updates do. `undefined` when none is declared.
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

/** Statuses of a provisioned product still applying an earlier operation. */
const BUSY_STATUSES: ReadonlySet<string> = new Set(['UNDER_CHANGE', 'PLAN_IN_PROGRESS']);
/**
 * Record statuses that end the wait: SUCCEEDED, FAILED, and
 * IN_PROGRESS_IN_ERROR (the update failed and Service Catalog is remediating
 * it, so the tags were not applied).
 */
const RECORD_DONE: ReadonlySet<string> = new Set(['SUCCEEDED', 'FAILED', 'IN_PROGRESS_IN_ERROR']);

const POLL_MS = 5_000;
/** How long each wait polls before failing the update with what it saw. */
const WAIT_LIMIT_MS = 60 * 60_000;

/** Build the Service Catalog client in `region` (the Cloud Control client's). */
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
  /**
   * Told the top-level paths this step left as they were in AWS, so the
   * record keeps their previous value and the next deploy re-sends them.
   */
  reportUnapplied?: ((path: string[]) => void) | undefined;
}

export interface ProvisionedProductTagsDeps {
  buildClient?: (
    regionOf: () => Promise<string | undefined>
  ) => Promise<ProvisionedProductTagClient>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** One poll pause; false when Ctrl-C interrupted it. */
  pause?: (ms: number, what: string) => Promise<boolean>;
}

const ACCESS_DENIED = /AccessDenied|UnauthorizedOperation|NotAuthorized/;

/**
 * Service Catalog's refusal of a tag change on a product without a
 * `RESOURCE_UPDATE` constraint allowing it (measured, CloudTrail
 * `errorMessage`: "Tag updates not permitted on ProvisionedProduct pp-...").
 */
const TAG_UPDATES_NOT_PERMITTED = /Tag updates not permitted/i;

/** Whether `error` is {@link TAG_UPDATES_NOT_PERMITTED}. */
export function isTagUpdateRefusal(error: unknown): boolean {
  const message = (error as { message?: unknown } | undefined)?.message;
  return typeof message === 'string' && TAG_UPDATES_NOT_PERMITTED.test(message);
}

const failureText = (error: unknown): string =>
  displaySafe(maskCallerIdentity(describeAwsFailure(error).detail));

/**
 * After a successful Cloud Control update: apply a changed `Tags` through
 * Service Catalog (see the module comment). Makes no call for another type,
 * nor when the tags did not change.
 */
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
  /** After the send: the record may still apply, so say how to check it. */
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
    // cdkd's own verdicts (a failed record, a timeout) and a denial repeat on
    // a re-send; an AWS error (a throttle, a busy product) is left to the
    // retry classifier, whose re-send repeats this idempotent step.
    throw denied || cause === undefined ? markNonRetryable(error) : error;
  };

  const client = await (deps.buildClient ?? buildProvisionedProductTagClient)(() =>
    provider.cloudControlClient.config.region()
  );
  try {
    // Wait for the provisioned product to settle (Cloud Control's update can
    // report before Service Catalog's record does).
    let state: ProvisionedProductState | undefined;
    const settleBy = now() + WAIT_LIMIT_MS;
    for (;;) {
      try {
        state = await client.describe(physicalId);
      } catch (error) {
        return fail('could not read the provisioned product', error);
      }
      if (state === undefined) return fail('found the provisioned product gone');
      if (state.status === undefined || !BUSY_STATUSES.has(state.status)) break;
      if (now() >= settleBy)
        return fail(`timed out waiting for it to leave status ${state.status}`);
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
        // CloudFormation's handler meets the same refusal and re-sends the
        // update without tags, leaving them as they were (CloudTrail,
        // measured). Do the same, but say so, and keep the record honest.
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
      let record: RecordState;
      try {
        record = await client.describeRecord(recordId);
      } catch (error) {
        return fail(`could not read its record ${recordId}`, error, await pendingHint(recordId));
      }
      if (record.status === 'SUCCEEDED') return;
      if (record.status !== undefined && RECORD_DONE.has(record.status)) {
        const errors =
          record.errors.length > 0
            ? `: ${displaySafe(maskCallerIdentity(record.errors.join('; ')))}`
            : '';
        return fail(`ended ${record.status} (record ${recordId}${errors})`);
      }
      if (now() >= doneBy) {
        return fail(
          `timed out with record ${recordId} still ${record.status ?? 'unknown'}`,
          undefined,
          await pendingHint(recordId)
        );
      }
      if (!(await pause(POLL_MS, 'the provisioned product tag update'))) {
        return fail(
          `was interrupted while record ${recordId} was still ${record.status ?? 'unknown'}`,
          undefined,
          await pendingHint(recordId)
        );
      }
    }
  } finally {
    client.destroy();
  }
}
