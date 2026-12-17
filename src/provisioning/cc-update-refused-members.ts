/**
 * go-to-k/cdkd#8140: a resource updated through Cloud Control whose template
 * declares a nested member Cloud Control can neither leave out nor send again.
 *
 * Cloud Control applies an update patch to the type's READ model, which never
 * holds a write-only member. Where that member is `required` in an object the
 * read handler still returns, the model a patch without it produces fails
 * model validation ("#/KerberosAttributes: required key [KdcAdminPassword]
 * not found"), so `CloudControlProvider.update` re-adds it (go-to-k/cdkd#809).
 * The handler then compares against the read model, not the previous
 * template, and acts on the member as if it changed. CloudFormation hands the
 * same handler the previous template's value, so it sees no change. Measured
 * in us-east-1 on 2026-12-12; the rows below say what each re-add does:
 *
 * - `refused`: every in-place update through Cloud Control in the row's
 *   condition fails whatever the patch (for Wisdom, one keeping an attachment
 *   name), while CloudFormation's succeeds. The plan refuses it before any AWS
 *   call ({@link findCcUpdateRefusedMembers}) with the member, the cause and
 *   the next step, as the Cloud Control error names neither (an EMR tag change
 *   is refused as "createOnlyProperties [/properties/KerberosAttributes] cannot
 *   be updated"; a Wisdom message template update half-applies and then fails).
 * - `resent`: the re-add succeeds, but the handler re-applies the unchanged
 *   member where CloudFormation does not. The plan warns, naming the member and
 *   the effect; no Cloud Control patch can avoid it.
 *
 * A row follows from a schema shape or from a measured handler. A measured
 * row may name a top-level write-only key the handler refuses on Cloud
 * Control (DocumentDB `RotateMasterUserPassword`, go-to-k/cdkd#8543). The shape: a
 * required write-only member of a read-back object that is also create-only
 * (EMR `KerberosAttributes`, AmplifyGen3 `ProductionBranch`): the patch
 * without it fails model validation, and the patch with it is a create-only
 * change, refused unchanged or not (go-to-k/cdkd#4416).
 * `tests/unit/provisioning/cc-required-write-only-member-8111.test.ts` derives
 * every type of that shape from the registry fixtures and requires a `refused`
 * row for each, so a type a schema refresh adds fails until it is decided.
 *
 * Plan-time only, as `cc-write-only-removals.ts`: a rollback replay never passes
 * the plan checks, and meets the Cloud Control refusal itself.
 */
import type { ResourceChange, ResourceState } from '../types/state.js';
import { displayIdent, displayStackName, safeMsg } from '../utils/display-safe.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../deployment/secret-redaction/recorded-secrecy.js';
import { coerceCfnBoolean } from './config-shape.js';

/** One member of a type: what a Cloud Control update does with it, measured or derived. */
export interface CcUpdateRefusedMember {
  /** Each path of the member under `Properties` (`*` for every array element). */
  readonly paths: ReadonlyArray<readonly string[]>;
  /** The member as the message names it. */
  readonly member: string;
  readonly kind: 'refused' | 'resent';
  /**
   * `measured`: the A/B in go-to-k/cdkd#8140 on this type. `derived`: the type
   * could not be created without a connection outside AWS; the verdict follows
   * from the schema shape measured on another type, named in `evidence`.
   */
  readonly basis: 'measured' | 'derived';
  readonly measuredOn: string;
  /** What was measured, or why the type could not be. */
  readonly evidence: string;
  /** What a Cloud Control update does with the member. */
  readonly effect: string;
  /** For a `refused` row: what the user can do instead. */
  readonly nextStep?: (logicalId: string) => string;
  /**
   * When present, the row applies only when this holds for the desired and
   * recorded bags (a Wisdom attachment refused only under a name the template
   * already held). Otherwise it applies when both bags hold the member.
   */
  readonly appliesWhen?: (
    desired: Record<string, unknown>,
    recorded: Record<string, unknown>
  ) => boolean;
}

const MEASURED_ON = '2026-12-12';

/** The `--replace-resource` arm every `refused` row offers. */
const replaceArm = (logicalId: string): string =>
  `replace it (--replace-resource ${displayIdent(logicalId)}, with --force-stateful-recreation ` +
  `where cdkd refuses that as stateful)`;

/** The AttachmentName of each attachment in a bag's MessageTemplateAttachments. */
function attachmentNames(bag: Record<string, unknown>): Set<string> {
  const list = bag['MessageTemplateAttachments'];
  const names = new Set<string>();
  if (!Array.isArray(list)) return names;
  for (const item of list) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const name = (item as Record<string, unknown>)['AttachmentName'];
    if (typeof name === 'string') names.add(name);
  }
  return names;
}

/**
 * The rows, by resource type. A `refused` row stands on Cloud Control failing
 * where CloudFormation succeeds, so it is no `scripts/cfn-verdicts.ts` row:
 * re-measure it on the Cloud Control side.
 */
export const CC_UPDATE_REFUSED_MEMBERS: ReadonlyMap<string, readonly CcUpdateRefusedMember[]> =
  new Map<string, readonly CcUpdateRefusedMember[]>([
    [
      // A type with an SDK provider: the row applies to an update the route
      // still sends through Cloud Control (a `cc-api` record, `--pin-cc-api`,
      // an SDK-unwired property).
      'AWS::EMR::Cluster',
      [
        {
          paths: [['KerberosAttributes', 'KdcAdminPassword']],
          member: 'KerberosAttributes.KdcAdminPassword',
          kind: 'refused',
          basis: 'measured',
          measuredOn: MEASURED_ON,
          evidence:
            'Kerberos cluster (cluster-dedicated KDC), Tags patch: without KerberosAttributes ' +
            '"required key [KdcAdminPassword] not found"; with it, or with the member alone, ' +
            '"createOnlyProperties [/properties/KerberosAttributes] cannot be updated". ' +
            "CloudFormation's Tags-only stack update succeeded",
          effect:
            'Cloud Control refuses every update of a Kerberos cluster: KdcAdminPassword is ' +
            'never read back, a patch without it fails model validation, and one re-sending it ' +
            'is a create-only change',
          nextStep: (logicalId) =>
            `move the cluster to cdkd's SDK provider (--recreate-via-sdk-provider ` +
            `${displayIdent(logicalId)}, which re-creates it), or ${replaceArm(logicalId)}, or ` +
            `deploy it with CloudFormation`,
        },
      ],
    ],
    [
      // A type with an SDK provider, as EMR above (go-to-k/cdkd#8543).
      'AWS::DocDB::DBCluster',
      [
        {
          paths: [['RotateMasterUserPassword']],
          member: 'RotateMasterUserPassword',
          kind: 'refused',
          basis: 'measured',
          measuredOn: '2026-12-17',
          evidence:
            'cluster created with MasterUserPassword, then ManageMasterUserPassword true: a ' +
            'patch adding RotateMasterUserPassword true, with ManageMasterUserPassword re-added, ' +
            'failed "A ManageMasterUserPassword value is required when MasterUserSecretKmsKeyId ' +
            'is specified"; CloudFormation\'s stack update adding it rotated the managed secret',
          effect:
            'Cloud Control refuses the update, so the managed master password is not rotated, ' +
            'while CloudFormation rotates it',
          nextStep: () =>
            'leave RotateMasterUserPassword out of the template and rotate the managed secret ' +
            'with Secrets Manager, or deploy the cluster with CloudFormation',
          // Re-sent on every update while declared (write-only, go-to-k/cdkd#809).
          appliesWhen: (desired) => coerceCfnBoolean(desired['RotateMasterUserPassword']) === true,
        },
      ],
    ],
    [
      'AWS::AmplifyGen3::App',
      [
        {
          paths: [
            ['SourceConfig', 'GitHubSource', 'ProductionBranch'],
            ['SourceConfig', 'GitLabSource', 'ProductionBranch'],
          ],
          member: 'SourceConfig',
          kind: 'refused',
          basis: 'derived',
          measuredOn: MEASURED_ON,
          evidence:
            'not creatable without a connected Git account ("The Git account is not connected ' +
            'for use"); the shape of AWS::EMR::Cluster KerberosAttributes, measured: a required ' +
            'write-only and create-only member of an object the read model returns',
          effect:
            'Cloud Control refuses every update of an app with a source repository: its ' +
            'ProductionBranch is never read back, a patch without it fails model validation, ' +
            'and one re-sending it is a create-only change',
          nextStep: (logicalId) => `${replaceArm(logicalId)}, or deploy it with CloudFormation`,
        },
      ],
    ],
    [
      'AWS::Wisdom::MessageTemplate',
      [
        {
          paths: [['MessageTemplateAttachments', '*', 'S3PresignedUrl']],
          member: 'MessageTemplateAttachments',
          kind: 'refused',
          basis: 'measured',
          measuredOn: MEASURED_ON,
          evidence:
            'Description patch: without the attachments "required key [S3PresignedUrl] not ' +
            'found"; re-adding them, whole or the URL alone beside the read AttachmentId, applied ' +
            'the Description and then failed "Unable to create message template attachment: name ' +
            'is already in use"; an attachment under a new name succeeded (the read model then ' +
            'held only the new one). ' +
            "CloudFormation's Description-only update succeeded with the AttachmentId kept",
          effect:
            'Cloud Control fails every update that keeps an attachment name: the handler, ' +
            'never shown the presigned URL it was given, uploads the attachment again under a ' +
            'name already in use, after applying the rest of the update',
          nextStep: (logicalId) =>
            `rename each kept attachment (AttachmentName) in the same deploy, so it is replaced, ` +
            `or ${replaceArm(logicalId)}, or deploy it with CloudFormation`,
          appliesWhen: (desired, recorded) => {
            const held = attachmentNames(recorded);
            return [...attachmentNames(desired)].some((name) => held.has(name));
          },
        },
      ],
    ],
    [
      'AWS::EC2::ClientVpnEndpoint',
      [
        {
          paths: [['DevicePostureOptions', 'Enabled']],
          member: 'DevicePostureOptions',
          kind: 'resent',
          basis: 'measured',
          measuredOn: MEASURED_ON,
          evidence:
            'Description patch: without DevicePostureOptions "required key [Enabled] not found"; ' +
            'with it, ModifyClientVpnEndpoint carried DevicePostureOptions beside Description ' +
            "(CloudTrail). CloudFormation's Description-only update sent Description alone. The " +
            'effect on live connections was not measurable: a placeholder trust provider admits ' +
            'no client',
          effect:
            'every Cloud Control update re-sends the unchanged DevicePostureOptions in its ' +
            'ModifyClientVpnEndpoint call (Enabled is never read back, and a patch without it is ' +
            "refused), where CloudFormation's update changing only Description sent " +
            'Description alone',
        },
      ],
    ],
    [
      'AWS::DevOpsAgent::AgentSpace',
      [
        {
          paths: [['OperatorApp', 'Idp', 'ClientSecret']],
          member: 'OperatorApp.Idp.ClientSecret',
          kind: 'resent',
          basis: 'derived',
          measuredOn: MEASURED_ON,
          evidence:
            'not creatable with placeholder identity provider values ("unable to fetch OIDC ' +
            'discovery document"); the mechanism of AWS::IAM::User LoginProfile (go-to-k/cdkd#8111) ' +
            'and AWS::EC2::ClientVpnEndpoint DevicePostureOptions, measured',
          effect:
            'every Cloud Control update re-sends the unchanged client secret (it is never read ' +
            'back, and a patch without it is refused), so the handler may re-apply the identity ' +
            'provider configuration (unmeasured: whether CloudFormation re-sends it too is ' +
            'not known for this type)',
        },
      ],
    ],
  ]);

/** A value is present at `path` under `node`; `*` stands for every array element. */
function holdsValueAt(node: unknown, path: readonly string[]): boolean {
  if (path.length === 0) return node !== undefined && node !== null;
  const [segment, ...rest] = path;
  if (segment === '*') {
    return Array.isArray(node) && node.some((element) => holdsValueAt(element, rest));
  }
  if (typeof node !== 'object' || node === null || Array.isArray(node)) return false;
  if (!Object.hasOwn(node, segment!)) return false;
  return holdsValueAt((node as Record<string, unknown>)[segment!], rest);
}

/**
 * The bag the update sends: the change's resolved desired properties when the
 * diff carries them, else the record with each changed top-level key's new
 * value.
 */
function desiredBag(change: ResourceChange, record: ResourceState): Record<string, unknown> {
  if (change.desiredProperties !== undefined) return change.desiredProperties;
  const bag: Record<string, unknown> = { ...(record.properties ?? {}) };
  for (const pc of change.propertyChanges ?? []) {
    if (pc.newValue === undefined) delete bag[pc.path];
    else bag[pc.path] = pc.newValue;
  }
  return bag;
}

/**
 * A property change the plan cannot tell from no change: either side mentions
 * a mask or a dynamic reference (a secret the record keeps as its reference).
 */
function mayResolveUnchanged(pc: { oldValue?: unknown; newValue?: unknown }): boolean {
  // Two different reference strings, neither masked, are a change. A value
  // holding a reference inside an object stays a possible no-op: another leaf
  // may differ only as reference against resolved value.
  const sides = [pc.oldValue, pc.newValue];
  if (
    sides.every(
      (value) =>
        typeof value === 'string' && valueMentionsDynamicReference(value) && !mentionsMask(value)
    ) &&
    pc.oldValue !== pc.newValue
  ) {
    return false;
  }
  return sides.some((value) => mentionsMask(value) || valueMentionsDynamicReference(value));
}

/** One row a plan's in-place Cloud Control update meets. */
export interface CcUpdateRefusedMemberHit {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly row: CcUpdateRefusedMember;
}

/**
 * The plan's in-place updates through Cloud Control that meet a row of
 * {@link CC_UPDATE_REFUSED_MEMBERS}: `refused` for the deploy to refuse,
 * `resent` for it to warn about.
 *
 * A row applies when the desired bag and the record both hold the member (the
 * read model then holds its object), or by its own `appliesWhen`. A `resent`
 * row applies only while the member's top-level key is unchanged: a changed
 * one is the update. Not judged: a resource this plan may replace (a row
 * requiring replacement, certain or not: the new resource is created, which
 * sends the member once), a `--recreate-via-*` target, a record of another
 * type, and an update `routesToCloudControl` sends to an SDK provider. The
 * predicate is asked only for a resource a row applies to.
 */
export function findCcUpdateRefusedMembers(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  stateResources: Record<string, ResourceState>;
  routesToCloudControl: (
    logicalId: string,
    change: ResourceChange,
    record: ResourceState
  ) => boolean;
  recreateTargetIds?: ReadonlySet<string> | undefined;
  /** The rows; tests pass their own. */
  table?: ReadonlyMap<string, readonly CcUpdateRefusedMember[]>;
}): { refused: CcUpdateRefusedMemberHit[]; resent: CcUpdateRefusedMemberHit[] } {
  const table = input.table ?? CC_UPDATE_REFUSED_MEMBERS;
  const refused: CcUpdateRefusedMemberHit[] = [];
  const resent: CcUpdateRefusedMemberHit[] = [];
  for (const [logicalId, change] of input.changes) {
    if (change.changeType !== 'UPDATE') continue;
    const rows = table.get(change.resourceType);
    if (rows === undefined) continue;
    if (!Object.hasOwn(input.stateResources, logicalId)) continue;
    const record = input.stateResources[logicalId];
    if (record === undefined || record.resourceType !== change.resourceType) continue;
    if (input.recreateTargetIds?.has(logicalId) === true) continue;
    const propertyChanges = change.propertyChanges ?? [];
    if (propertyChanges.some((pc) => pc.requiresReplacement)) continue;
    // Only a row the deploy sends to the provider: an attribute-only UPDATE
    // (a policy toggle) calls no provider, and a row whose every difference
    // involves a dynamic reference or a mask may resolve to no change, which
    // the deploy and `CloudControlProvider.update` skip without an AWS call.
    if (!propertyChanges.some((pc) => !mayResolveUnchanged(pc))) continue;
    const desired = desiredBag(change, record);
    const recorded = record.properties ?? {};
    const changedKeys = new Set(propertyChanges.map((pc) => pc.path));
    const hits = rows.filter((row) => {
      const applies =
        row.appliesWhen !== undefined
          ? row.appliesWhen(desired, recorded)
          : row.paths.some((path) => holdsValueAt(desired, path) && holdsValueAt(recorded, path));
      if (!applies) return false;
      return row.kind === 'refused' || !row.paths.some((path) => changedKeys.has(path[0]!));
    });
    if (hits.length === 0) continue;
    if (!input.routesToCloudControl(logicalId, change, record)) continue;
    for (const row of hits) {
      (row.kind === 'refused' ? refused : resent).push({
        logicalId,
        resourceType: change.resourceType,
        row,
      });
    }
  }
  return { refused, resent };
}

/** The error code of the deploy's refusal. */
export const CC_UPDATE_REFUSED_MEMBER = 'CC_UPDATE_REFUSED_MEMBER';

function hitHead(hit: CcUpdateRefusedMemberHit): string {
  return (
    `${displayIdent(hit.logicalId)} (${displayIdent(hit.resourceType)}): ` +
    `${displayIdent(hit.row.member)} is declared, and ${hit.row.effect}`
  );
}

function refusedRowText(hit: CcUpdateRefusedMemberHit): string {
  const nextStep = hit.row.nextStep?.(hit.logicalId);
  return `${hitHead(hit)}.` + (nextStep !== undefined ? ` Instead: ${nextStep}.` : '');
}

/** The deploy's refusal message. Names members only, never their values. */
export function renderCcUpdateRefusedMembers(
  refusals: readonly CcUpdateRefusedMemberHit[],
  stackName: string
): string {
  return (
    safeMsg`Refusing to deploy ${displayStackName(stackName)}: ` +
    (refusals.length === 1
      ? 'an update Cloud Control cannot apply'
      : `${refusals.length} updates Cloud Control cannot apply`) +
    `. No resource was changed.\n` +
    refusals.map((hit) => `  - ${refusedRowText(hit)}`).join('\n')
  );
}

/** One `cdkd diff` `blocking` line per refused update. */
export function ccUpdateRefusedMemberBlockingReason(hit: CcUpdateRefusedMemberHit): string {
  return `${refusedRowText(hit)} cdkd deploy refuses this update before any AWS call.`;
}

/** The warning the deploy and `cdkd diff` print for a `resent` row. */
export function ccUpdateResentMemberWarning(hit: CcUpdateRefusedMemberHit): string {
  return `${hitHead(hit)}.`;
}
