import { displayIdent } from '../utils/display-safe.js';
import { getCreateOnlyPropertyPaths } from './create-only-properties.js';
import { SPEC_REPLACEMENT_PATHS } from '../analyzer/replacement-rules/spec-replacement-properties.generated.js';
import { schemaPathOverlaps } from './cc-patch-model.js';
import { CC_UPDATE_REFUSED_PATHS } from './cc-update-immutable-paths.js';

/**
 * Removing a member at or below a create-only path is refused as NotUpdatable. Count schema paths
 * and measured refusals only, not spec-replacement rows.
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
  const fixed = [...schema, ...(CC_UPDATE_REFUSED_PATHS.get(resourceType) ?? [])];
  return members
    .filter((m) => fixed.some((path) => path.length <= m.length && schemaPathOverlaps(path, m)))
    .map((member) => [...member]);
}

export function holdsMember(root: unknown, tokens: readonly string[]): boolean {
  let node = root;
  for (const token of tokens) {
    if (node === null || typeof node !== 'object' || !Object.hasOwn(node, token)) return false;
    node = (node as Record<string, unknown>)[token];
  }
  return true;
}

/** Name paths only, never values. */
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

export function withAppendedCause(error: unknown, cause: string): unknown {
  try {
    (error as { message: string }).message += cause;
  } catch {
    // A frozen error: propagate it as AWS sent it.
  }
  return error;
}

/** Never show the declared value: it may be secret-derived. */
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
