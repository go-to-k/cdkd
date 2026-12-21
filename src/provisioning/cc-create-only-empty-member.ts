import { displayIdent } from '../utils/display-safe.js';
import { getCreateOnlyPropertyPaths } from './create-only-properties.js';
import { immutablePathsBeyondSchema } from './cc-update-immutable-paths.js';
import { schemaPathOverlaps } from './cc-patch-model.js';

/**
 * go-to-k/cdkd#8798: an empty-member refusal (#7799 / #8033) whose member is at,
 * above or below a path AWS fixes at creation.
 *
 * Cloud Control applies every update on top of its read model. When that model
 * holds an empty value its own schema refuses (an Omics workflow's
 * `ParameterTemplate.<input>.Description: ""`, derived from a WDL input with no
 * description, fails the schema's `+` pattern), every patch is refused, and
 * the re-send without the member changes a create-only property, which Cloud
 * Control refuses as `NotUpdatable` (measured: removing the member, its parent
 * map entry or the whole key, or replacing the value, are all refused). That
 * second refusal read as "CloudFormation replaces the resource", which is false:
 * CloudFormation sends the template alone and updates such a resource in place.
 *
 * Decided on provenance, the member's path, not on the schema's pattern: any
 * removal under a create-only path (or one of `immutablePathsBeyondSchema`) is
 * a change Cloud Control refuses, whatever constraint emptied it.
 */

/**
 * The `members` (model paths, array indices as digits) at, above or below a
 * create-only path of `resourceType` (`*` for any index) or one of
 * `immutablePathsBeyondSchema`. The create-only lookup is cdkd's cached
 * `DescribeType`, which falls back to the committed snapshot.
 */
export async function membersFixedAtCreation(
  resourceType: string | undefined,
  members: ReadonlyArray<readonly string[]>,
  createOnlyPaths: (
    type: string
  ) => Promise<ReadonlyArray<readonly string[]>> = getCreateOnlyPropertyPaths
): Promise<string[][]> {
  if (resourceType === undefined || members.length === 0) return [];
  const fixed = [
    ...(await createOnlyPaths(resourceType)),
    ...immutablePathsBeyondSchema(resourceType),
  ];
  return members
    .filter((member) => fixed.some((path) => schemaPathOverlaps(path, member)))
    .map((member) => [...member]);
}

/**
 * The cause appended to the first refusal when a member is fixed at creation.
 * Names only paths (each segment through `displayIdent`), never a value.
 */
export function createOnlyEmptyMemberCause(members: ReadonlyArray<readonly string[]>): string {
  const paths = members.map((m) => m.map((t) => displayIdent(t)).join('.')).join(', ');
  return (
    `\ncdkd: Cloud Control's read model holds ${paths} empty, a value its own schema refuses, ` +
    `under a property AWS fixes at creation. Cloud Control applies every update on top of that ` +
    `read model, and removing or changing the member changes that create-only property, so no ` +
    `Cloud Control update of this resource can succeed; cdkd does not re-send it. CloudFormation ` +
    `sends the template alone and applies this update in place. Please report the resource type ` +
    `at https://github.com/go-to-k/cdkd/issues (go-to-k/cdkd#8798) so cdkd applies its updates ` +
    `through the service API.`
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
