import { IN_PLACE_TAG_TYPES } from '../in-place-tag-types.js';
import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../../types/resource.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { parsePointer } from '../cc-patch-model.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { isUsableAttemptedName } from '../../state/unsettled-properties.js';
import { withoutUnprovenTags } from './rollback-tag-ownership.js';
import { noteTagSend } from '../tag-sends.js';
import type { UpdateLiveModel } from './update-live-read.js';

type Model = Record<string, unknown>;

/**
 * Cloud Control refuses every patch to a workflow whose read model holds `Description: ""` for an
 * undescribed input, so update through the Omics API.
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

export interface ServiceStepResult {
  readonly model?: Model;
  readonly sent: boolean;
  readonly unsettled?: readonly string[];
  readonly written?: readonly string[];
  /** What stood in the patch only as a reference beside its value, and was not sent. */
  readonly leftOut?: readonly string[];
  /**
   * What Cloud Control applies first, and the step that follows it. The step answers undefined when
   * it had nothing to send.
   */
  readonly rest?: {
    readonly patch: JsonPatchOp[];
    readonly finish: () => Promise<ServiceStepResult | undefined>;
  };
}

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
      if (tokens.length > 2 || !['add', 'replace', 'remove'].includes(op.op)) return undefined;
      tags = true;
      continue;
    }
    if (!Object.hasOwn(fields, key) || tokens.length > 1) return undefined;
    if (op.op === 'remove') continue;
    if (op.op !== 'add' && op.op !== 'replace') return undefined;
    if (!Object.hasOwn(desired, key)) return undefined;
    update[fields[key]!] = desired[key];
  }
  // Omics may need the capacity beside a STATIC storage type.
  if (update['storageType'] === 'STATIC' && Object.hasOwn(desired, 'StorageCapacity')) {
    update['storageCapacity'] ??= desired['StorageCapacity'];
  }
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

function tagMap(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Model);
  return entries.every(([, v]) => typeof v === 'string')
    ? (Object.fromEntries(entries) as Record<string, string>)
    : undefined;
}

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
  const previous = withoutUnprovenTags(input.previous, input.desired, context);
  const plan = planOmicsWorkflowUpdate(
    resourceType,
    input.patch,
    previous,
    input.desired,
    context?.unsettledProperties?.has('Tags') === true
  );
  if (plan === undefined) return undefined;
  const fail = (message: string): never => {
    throw new ProvisioningError(message, resourceType, logicalId, physicalId);
  };
  const fieldNames = Object.keys(plan.fields);
  const tagging = Object.keys(plan.tagSet).length > 0 || plan.untag.length > 0;
  noteTagSend({
    declared: new Map(Object.entries(tagMap(input.desired['Tags']) ?? {})),
    set: new Map(Object.entries(plan.tagSet)),
    removed: new Set(plan.untag),
  });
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

  const recorded = tagMap(previous['Tags']) ?? {};
  const held = tagMap(before['Tags']);
  if (tagging && held === undefined) {
    return fail(`Cannot read the tags of ${logicalId} before tagging it. Retry the deploy.`);
  }
  const added = Object.keys(plan.tagSet).filter(
    (k) => !Object.hasOwn(recorded, k) && !Object.hasOwn(held ?? {}, k)
  );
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
    // Mark each key just before its write call, so a refused call leaves later keys settled.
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
    // Untag first: a key swap at the tag limit fits only after removal.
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
      // `readmeMarkdown` is write-only: never read back.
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

function keyOf(_resourceType: string, field: string): string {
  return field === 'readmeMarkdown' ? field : field.charAt(0).toUpperCase() + field.slice(1);
}

export function omicsTagBaseline(
  previous: Model,
  live: Model,
  desired: Model,
  context?: UpdateContext
): Model {
  previous = withoutUnprovenTags(previous, desired, context);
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

export function omicsTagsHeld(previous: unknown, desired: unknown, live: unknown): boolean {
  const [before, wanted, held] = [tagMap(previous), tagMap(desired), tagMap(live)];
  if (!before || !wanted || !held) return false;
  return (
    Object.entries(wanted).every(([k, v]) => Object.hasOwn(held, k) && held[k] === v) &&
    Object.keys(before).every((k) => Object.hasOwn(wanted, k) || !Object.hasOwn(held, k))
  );
}

export function serviceStepWholeKeys(resourceType: string): ReadonlySet<string> | undefined {
  return OMICS_WORKFLOW_FIELDS.has(resourceType) || IN_PLACE_TAG_TYPES.has(resourceType)
    ? WHOLE_TAGS
    : undefined;
}
const WHOLE_TAGS: ReadonlySet<string> = new Set(['Tags']);
