import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../../types/resource.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { parsePointer } from '../cc-patch-model.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ProvisioningError } from '../../utils/error-handler.js';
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
  readonly model: Model;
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
      tags = true;
      continue;
    }
    if (!Object.hasOwn(fields, key) || tokens.length > 1) return undefined;
    if (op.op === 'remove') continue; // CloudFormation keeps it: nothing to send
    if (op.op !== 'add' && op.op !== 'replace') return undefined;
    if (!Object.hasOwn(desired, key)) return undefined; // an op the template does not back
    update[fields[key]!] = desired[key];
  }
  const tagSet: Record<string, string> = {};
  const untag: string[] = [];
  if (tags) {
    const before = tagMap(previous['Tags']);
    const after = tagMap(desired['Tags']);
    if (before === undefined || after === undefined) return undefined;
    for (const [key, value] of Object.entries(after)) {
      if (tagsUnsettled || before[key] !== value) tagSet[key] = value;
    }
    for (const key of Object.keys(before)) if (!Object.hasOwn(after, key)) untag.push(key);
  }
  return { fields: update, tagSet, untag: untag.sort() };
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
  const before = await live.readRequired('identify the Omics workflow to update');
  if (!before) return fail(`Cannot read ${logicalId} before updating it. Retry the deploy.`);
  if (fieldNames.length === 0 && !tagging) return { model: before, sent: false, written: [] };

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

  const omics = await import('@aws-sdk/client-omics');
  const { OmicsClient, UpdateWorkflowCommand, UpdateWorkflowVersionCommand } = omics;
  const { TagResourceCommand, UntagResourceCommand } = omics;
  const client = new OmicsClient({ ...ambientClientDefaults(), region });
  const written = [...fieldNames.map((f) => keyOf(resourceType, f)), ...(tagging ? ['Tags'] : [])];
  try {
    for (const key of written) context?.markUnsettled?.(key);
    if (fieldNames.length > 0) {
      if (version) {
        const input = { workflowId, versionName: versionName as string, ...plan.fields };
        await client.send(new UpdateWorkflowVersionCommand(input));
      } else {
        await client.send(new UpdateWorkflowCommand({ id: workflowId, ...plan.fields }));
      }
    }
    if (Object.keys(plan.tagSet).length > 0) {
      await client.send(new TagResourceCommand({ resourceArn: arn, tags: plan.tagSet }));
    }
    if (plan.untag.length > 0) {
      await client.send(new UntagResourceCommand({ resourceArn: arn, tagKeys: plan.untag }));
    }
  } finally {
    live.invalidate();
    client.destroy();
  }

  const after = await live.readRequired('confirm the Omics workflow update');
  const tags = tagMap(after?.['Tags']) ?? {};
  const held =
    after !== undefined &&
    fieldNames.every(
      // `readmeMarkdown` is write-only: Cloud Control never reads it back.
      (f) =>
        f === 'readmeMarkdown' || isDeepStrictEqual(after[keyOf(resourceType, f)], plan.fields[f])
    ) &&
    Object.entries(plan.tagSet).every(([k, v]) => tags[k] === v) &&
    plan.untag.every((k) => !Object.hasOwn(tags, k));
  if (!held) {
    return fail(
      `Omics did not confirm the update of ${logicalId} (${written.join(', ')}). Check the workflow and retry the deploy.`
    );
  }
  return { model: after, sent: true, written };
}

function keyOf(resourceType: string, field: string): string {
  const fields = OMICS_WORKFLOW_FIELDS.get(resourceType) ?? {};
  return Object.keys(fields).find((key) => fields[key] === field) ?? field;
}
