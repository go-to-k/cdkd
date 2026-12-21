import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../../types/resource.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { parsePointer } from '../cc-patch-model.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { isUsableAttemptedName } from '../../state/unsettled-properties.js';
import type { UpdateLiveModel } from './update-live-read.js';

type Model = Record<string, unknown>;

/**
 * go-to-k/cdkd#8798: Omics workflows and workflow versions are updated through
 * the Omics API, as CloudFormation's handler does, never through a Cloud
 * Control patch.
 *
 * Cloud Control applies a patch on top of its read model, and that model
 * holds `ParameterTemplate.<input>.Description: ""` for every workflow input
 * the definition leaves undescribed. The schema's pattern refuses `""`, and
 * `ParameterTemplate` is create-only, so every Cloud Control update of such a
 * resource is refused (measured: no patch is accepted). CloudFormation sends
 * the template alone and applies the same update in place.
 *
 * Each key maps to its `UpdateWorkflow` / `UpdateWorkflowVersion` member; a
 * patch op on any other key (or below one of these) is not taken here.
 * `Tags` go through `TagResource` / `UntagResource`, diffed against the
 * RECORDED tags (others may own the rest). A `remove` of a mapped key sends
 * nothing: CloudFormation keeps the value (#8040 batch 13, the rows in
 * `cc-top-level-removals-batch-13.ts`).
 */
export const OMICS_WORKFLOW_FIELDS: ReadonlyMap<string, Readonly<Record<string, string>>> = new Map<
  string,
  Readonly<Record<string, string>>
>([
  [
    'AWS::Omics::Workflow',
    {
      Name: 'name',
      Description: 'description',
      StorageType: 'storageType',
      readmeMarkdown: 'readmeMarkdown',
    },
  ],
  [
    'AWS::Omics::WorkflowVersion',
    {
      Description: 'description',
      StorageType: 'storageType',
      StorageCapacity: 'storageCapacity',
      readmeMarkdown: 'readmeMarkdown',
    },
  ],
]);

/** What a service step did instead of the Cloud Control send. */
export interface ServiceStepResult {
  readonly model?: Model;
  readonly sent: boolean;
  readonly unsettled?: boolean;
  /** Top-level keys the step wrote (`sentTopLevelKeys`); the caller derives them when absent. */
  readonly written?: readonly string[];
}

/** The plan for one update, or `undefined` when an op is not this step's. */
export function planOmicsWorkflowUpdate(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  previous: Model,
  desired: Model,
  tagsUnsettled = false
):
  | { fields: Record<string, unknown>; tagSet: Record<string, string>; untag: string[] }
  | undefined {
  const fields = OMICS_WORKFLOW_FIELDS.get(resourceType);
  if (fields === undefined) return undefined;
  const update: Record<string, unknown> = {};
  let tags = false;
  for (const op of patch) {
    const tokens = parsePointer(op.path);
    if (tokens === undefined || tokens.length === 0) return undefined;
    const key = tokens[0]!;
    if (key === 'Tags') {
      // The whole map, or one key of it (the #8098 re-send); anything deeper goes to Cloud Control.
      if (tokens.length > 2 || !['add', 'replace', 'remove'].includes(op.op)) return undefined;
      tags = true;
      continue;
    }
    if (!Object.hasOwn(fields, key) || tokens.length > 1) return undefined;
    if (op.op === 'remove') continue; // CloudFormation keeps it: nothing to send
    if (op.op !== 'add' && op.op !== 'replace') return undefined;
    if (!Object.hasOwn(desired, key)) return undefined; // an op the template does not back
    update[fields[key]!] = desired[key];
  }
  // Omics may need the capacity beside a STATIC storage type: send the declared one with it
  // (UpdateWorkflow takes it too, though a workflow's capacity change is a replacement).
  if (update['storageType'] === 'STATIC' && Object.hasOwn(desired, 'StorageCapacity')) {
    update['storageCapacity'] ??= desired['StorageCapacity'];
  }
  // Built from entries: a key such as `__proto__` stays an own key.
  const set: Array<[string, string]> = [];
  const untag: string[] = [];
  if (tags) {
    const before = tagMap(previous['Tags']);
    const after = tagMap(desired['Tags']);
    if (before === undefined || after === undefined) return undefined;
    for (const [key, value] of Object.entries(after)) {
      if (tagsUnsettled || !Object.hasOwn(before, key) || before[key] !== value)
        set.push([key, value]);
    }
    for (const key of Object.keys(before)) if (!Object.hasOwn(after, key)) untag.push(key);
  }
  return { fields: update, tagSet: Object.fromEntries(set), untag: untag.sort() };
}

/** A `{ key: value }` tag map (absent = none), or `undefined` for any other shape. */
function tagMap(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Model);
  return entries.every(([, v]) => typeof v === 'string')
    ? (Object.fromEntries(entries) as Record<string, string>)
    : undefined;
}

/**
 * Apply `patch` to an Omics workflow or workflow version through the Omics
 * API, then confirm it from a fresh Cloud Control read. `undefined` when the
 * patch holds an op this step does not take: the caller sends it to Cloud
 * Control as before.
 */
export async function applyOmicsWorkflowUpdate(
  resourceType: string,
  input: {
    logicalId: string;
    physicalId: string;
    previous: Model;
    desired: Model;
    patch: readonly JsonPatchOp[];
    context: UpdateContext | undefined;
    live: UpdateLiveModel;
    region: () => Promise<string | undefined>;
  }
): Promise<ServiceStepResult | undefined> {
  const { logicalId, physicalId, live, context } = input;
  const plan = planOmicsWorkflowUpdate(
    resourceType,
    input.patch,
    input.previous,
    input.desired,
    context?.unsettledProperties?.has('Tags') === true
  );
  if (plan === undefined) return undefined;
  const fail = (message: string): never => {
    throw new ProvisioningError(message, resourceType, logicalId, physicalId);
  };
  const fieldNames = Object.keys(plan.fields);
  const tagging = Object.keys(plan.tagSet).length > 0 || plan.untag.length > 0;
  // Only kept removals: nothing to send, and no read either.
  if (fieldNames.length === 0 && !tagging) return { sent: false, written: [] };
  const before = await live.readRequired('identify the Omics workflow to update');
  if (!before) return fail(`Cannot read ${logicalId} before updating it. Retry the deploy.`);

  const version = resourceType === 'AWS::Omics::WorkflowVersion';
  const arn = before['Arn'];
  const workflowId = version ? before['WorkflowId'] : before['Id'];
  const versionName = before['VersionName'];
  const region = canonicalizeRegion((await input.region())?.trim());
  if (
    !region ||
    typeof arn !== 'string' ||
    typeof workflowId !== 'string' ||
    (version ? typeof versionName !== 'string' || arn !== physicalId : workflowId !== physicalId)
  ) {
    return fail(
      `Cannot identify ${logicalId} for its Omics update. Check its Cloud Control identifier, ARN and stack region before retrying.`
    );
  }

  // Keys AWS gains from this call (neither recorded nor held), for a failed update's record (#5498).
  const recorded = tagMap(input.previous['Tags']) ?? {};
  const held = tagMap(before['Tags']);
  if (tagging && held === undefined) {
    return fail(`Cannot read the tags of ${logicalId} before tagging it. Retry the deploy.`);
  }
  const added = Object.keys(plan.tagSet).filter(
    (k) => !Object.hasOwn(recorded, k) && !Object.hasOwn(held ?? {}, k)
  );
  // Marked and reported: only the keys the patch changes (a capacity carried with STATIC is not).
  const patched = new Set(input.patch.map((op) => parsePointer(op.path)?.[0]));
  const fieldKeys = fieldNames.map((f) => keyOf(resourceType, f)).filter((k) => patched.has(k));
  const written = [...fieldKeys, ...(tagging ? ['Tags'] : [])];
  const {
    OmicsClient,
    TagResourceCommand,
    UntagResourceCommand,
    UpdateWorkflowCommand,
    UpdateWorkflowVersionCommand,
  } = await import('@aws-sdk/client-omics');
  const client = new OmicsClient({ ...ambientClientDefaults(), region });
  try {
    // Each key is marked just before the call that writes it: a refused call leaves later keys settled.
    if (fieldNames.length > 0) {
      for (const key of fieldKeys) context?.markUnsettled?.(key);
      if (version) {
        const input = { workflowId, versionName: versionName as string, ...plan.fields };
        await client.send(new UpdateWorkflowVersionCommand(input));
      } else {
        await client.send(new UpdateWorkflowCommand({ id: workflowId, ...plan.fields }));
      }
    }
    if (tagging) context?.markUnsettled?.('Tags');
    // Untag first: a key swap at Omics' tag limit fits only after the removal.
    if (plan.untag.length > 0) {
      await client.send(new UntagResourceCommand({ resourceArn: arn, tagKeys: plan.untag }));
    }
    if (Object.keys(plan.tagSet).length > 0) {
      await client.send(new TagResourceCommand({ resourceArn: arn, tags: plan.tagSet }));
      if (added.length > 0) context?.markAttempted?.('Tags', added);
    }
  } finally {
    live.invalidate();
    client.destroy();
  }

  const after = await live.readRequired('confirm the Omics workflow update');
  const tags = tagMap(after?.['Tags']);
  const confirmed =
    after !== undefined &&
    (!tagging || tags !== undefined) &&
    fieldNames.every(
      // `readmeMarkdown` is write-only: Cloud Control never reads it back.
      (f) =>
        f === 'readmeMarkdown' || isDeepStrictEqual(after[keyOf(resourceType, f)], plan.fields[f])
    ) &&
    Object.entries(plan.tagSet).every(([k, v]) => tags?.[k] === v) &&
    plan.untag.every((k) => !Object.hasOwn(tags ?? {}, k));
  if (!confirmed) {
    return fail(
      `Omics did not confirm the update of ${logicalId} (${written.join(', ')}). Check the workflow and retry the deploy.`
    );
  }
  return { model: after, sent: true, written };
}

/** The template key an Omics request field writes (any workflow type). */
function keyOf(_resourceType: string, field: string): string {
  return field === 'readmeMarkdown' ? field : field.charAt(0).toUpperCase() + field.slice(1);
}

/**
 * The confirmation's previous Tags (#5498, as `segmentTagBaseline`): the recorded map plus each
 * live key a failed update recorded adding that neither the record nor the template holds, so
 * the re-send removes it even when it shows up after the convergence read.
 */
export function omicsTagBaseline(
  previous: Model,
  live: Model,
  desired: Model,
  context?: UpdateContext
): Model {
  const attempted = context?.unsettledItems?.get('Tags');
  const recorded = tagMap(previous['Tags']);
  const held = tagMap(live['Tags']);
  const wanted = tagMap(desired['Tags']);
  if (!attempted?.size || !recorded || !held || !wanted) return previous;
  const extra = Object.keys(held).filter(
    (k) =>
      attempted.has(k) &&
      isUsableAttemptedName(k) &&
      !Object.hasOwn(recorded, k) &&
      !Object.hasOwn(wanted, k)
  );
  if (extra.length === 0) return previous;
  return {
    ...previous,
    Tags: { ...recorded, ...Object.fromEntries(extra.map((k) => [k, held[k]])) },
  };
}

/** AWS holds every desired tag and none the previous side has that the template dropped. */
export function omicsTagsHeld(previous: unknown, desired: unknown, live: unknown): boolean {
  const [before, wanted, held] = [tagMap(previous), tagMap(desired), tagMap(live)];
  if (!before || !wanted || !held) return false;
  return (
    Object.entries(wanted).every(([k, v]) => Object.hasOwn(held, k) && held[k] === v) &&
    Object.keys(before).every((k) => Object.hasOwn(wanted, k) || !Object.hasOwn(held, k))
  );
}

/** go-to-k/cdkd#8798: the keys whose unsettled re-send goes whole, never as leaves. */
export function serviceStepWholeKeys(resourceType: string): ReadonlySet<string> | undefined {
  return OMICS_WORKFLOW_FIELDS.has(resourceType) ? WHOLE_TAGS : undefined;
}
const WHOLE_TAGS: ReadonlySet<string> = new Set(['Tags']);
