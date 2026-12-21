import { displayIdent } from '../utils/display-safe.js';
import { getCreateOnlyPropertyPaths } from './create-only-properties.js';
import { SPEC_REPLACEMENT_PATHS } from '../analyzer/replacement-rules/spec-replacement-properties.generated.js';
import { schemaPathOverlaps } from './cc-patch-model.js';

/**
 * go-to-k/cdkd#8798: an empty-member refusal (#7799 / #8033) whose member is at
 * or below a create-only path of the type's registry schema.
 *
 * Cloud Control applies every update on top of its read model. An Omics
 * workflow's model holds `ParameterTemplate.<input>.Description: ""` (a WDL
 * input with no description), which the schema's `+` pattern refuses, so every
 * patch is refused. The re-send without the member changes the create-only
 * `ParameterTemplate`, which Cloud Control refuses as `NotUpdatable` (measured,
 * as were the member's parent entry and the whole key), and that refusal read
 * as "CloudFormation replaces the resource", which is false.
 *
 * Decided on the member's path, not on the constraint: removing a member at or
 * below a create-only path changes that path's value. An empty member ABOVE
 * one holds nothing at it, so its removal changes no create-only value and is
 * re-sent as before. Only the schema's own paths count: the spec-replacement
 * rows both lookups add (#7070) are properties Cloud Control updates in place
 * (as `cli/commands/drift/revert-create-only.ts` filters them).
 */

/**
 * The `members` (model paths, array indices as digits) at or below one of
 * `resourceType`'s schema create-only paths (`*` for any index). The lookup is
 * cdkd's cached `DescribeType`, which falls back to the committed snapshot.
 */
export async function membersUnderCreateOnly(
  resourceType: string | undefined,
  members: ReadonlyArray<readonly string[]>,
  createOnlyPaths: (
    type: string
  ) => Promise<ReadonlyArray<readonly string[]>> = getCreateOnlyPropertyPaths
): Promise<string[][]> {
  if (resourceType === undefined || members.length === 0) return [];
  const spec = new Set((SPEC_REPLACEMENT_PATHS.get(resourceType) ?? []).map((p) => p.join('/')));
  const schema = (await createOnlyPaths(resourceType)).filter((p) => !spec.has(p.join('/')));
  return members
    .filter((m) => schema.some((path) => path.length <= m.length && schemaPathOverlaps(path, m)))
    .map((member) => [...member]);
}

/** Whether `root` holds `tokens` as an own member, every ancestor an object or array. */
export function holdsMember(root: unknown, tokens: readonly string[]): boolean {
  let node = root;
  for (const token of tokens) {
    if (node === null || typeof node !== 'object' || !Object.hasOwn(node, token)) return false;
    node = (node as Record<string, unknown>)[token];
  }
  return true;
}

/**
 * The cause appended to the refusal when a member is under a create-only path.
 * Names only paths (each segment through `displayIdent`), never a value.
 */
export function createOnlyEmptyMemberCause(members: ReadonlyArray<readonly string[]>): string {
  const paths = members.map((m) => m.map((t) => displayIdent(t)).join('.')).join(', ');
  return (
    `\ncdkd: the update was refused over the empty ${paths}, which is at or under a ` +
    `create-only property. A re-send without it would change that create-only property, which ` +
    `Cloud Control refuses, so cdkd did not re-send the update. If the template declares it ` +
    `empty, remove that declaration. Otherwise Cloud Control's read model supplied the empty ` +
    `value: please report the resource type at https://github.com/go-to-k/cdkd/issues ` +
    `(go-to-k/cdkd#8798).`
  );
}

/** `error` with `cause` appended to its message (AWS's text stays first); a frozen error as sent. */
export function withAppendedCause(error: unknown, cause: string): unknown {
  try {
    (error as { message: string }).message += cause;
  } catch {
    // A frozen error: propagate it as AWS sent it.
  }
  return error;
}

/**
 * go-to-k/cdkd#8062: the cause appended to a refusal the declared gate
 * declined. `tokens` is the member's path; each segment is a schema key or a
 * map key, shown through `displayIdent`. The declared VALUE is never shown: it
 * may be secret-derived.
 */
export function declaredEmptyReadBackCause(tokens: readonly string[]): string {
  const path = tokens.map((t) => displayIdent(t)).join('.');
  return (
    `\ncdkd: the template declares ${path}, but Cloud Control's read model holds it empty: ` +
    `AWS did not keep the declared value, or it was emptied outside cdkd. Cloud Control ` +
    `applies the update on top of that read model, so it is refused (for a value AWS drops, ` +
    `every update is); CloudFormation compares against the previous template instead. ` +
    `Unless it was emptied outside cdkd, please report the resource type at ` +
    `https://github.com/go-to-k/cdkd/issues (go-to-k/cdkd#8062 lists this class; ` +
    `AWS::SSM::Document is deployed through an SDK provider for this reason).`
  );
}
