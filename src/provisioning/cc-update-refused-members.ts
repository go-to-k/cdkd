import { isDeepStrictEqual } from 'node:util';
import type { ResourceChange, ResourceState } from '../types/state.js';
import { displayIdent, displayStackName, safeMsg } from '../utils/display-safe.js';
import { cdkdRemedy } from '../utils/pasteable-command.js';
import { REVERT_RECREATE_REMEDY } from './revert-no-replace.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from './create-only-snapshot.generated.js';
import { TOP_LEVEL_REQUIRED } from './top-level-required.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from './write-only-snapshot.generated.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../deployment/secret-redaction/recorded-secrecy.js';

export interface CcUpdateRefusedMember {
  readonly paths: ReadonlyArray<readonly string[]>;
  readonly member: string;
  readonly kind: 'refused' | 'resent';
  readonly basis: 'measured' | 'derived';
  readonly measuredOn: string;
  readonly evidence: string;
  readonly effect: string;
  readonly nextStep?: (logicalId: string) => string;
  readonly appliesWhen?: (
    desired: Record<string, unknown>,
    recorded: Record<string, unknown>
  ) => boolean;
}

const MEASURED_ON = '2026-12-12';

const replaceArm = (logicalId: string): string =>
  `replace it (--replace-resource ${displayIdent(logicalId)}, with --force-stateful-recreation ` +
  `where cdkd refuses that as stateful)`;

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

/** A `refused` row is no scripts/cfn-verdicts.ts row: re-measure it on the Cloud Control side. */
export const CC_UPDATE_REFUSED_MEMBERS: ReadonlyMap<string, readonly CcUpdateRefusedMember[]> =
  new Map<string, readonly CcUpdateRefusedMember[]>([
    [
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

export function requiredWriteOnlyCreateOnlyKeys(resourceType: string): readonly string[] {
  const required = TOP_LEVEL_REQUIRED.get(resourceType);
  if (required === undefined || required.length === 0) return [];
  const topLevel = (paths: ReadonlyArray<readonly string[]> | undefined): Set<string> =>
    new Set((paths ?? []).filter((path) => path.length === 1).map((path) => path[0]!));
  const writeOnly = topLevel(WRITE_ONLY_PATHS_SNAPSHOT.get(resourceType));
  const createOnly = topLevel(CREATE_ONLY_PATHS_SNAPSHOT.get(resourceType));
  return required.filter((key) => writeOnly.has(key) && createOnly.has(key));
}

const TOP_LEVEL_MEASURED_TYPE = 'AWS::DataZone::Project';

const derivedRows = new Map<string, readonly CcUpdateRefusedMember[]>();

function topLevelRefusedRows(resourceType: string): readonly CcUpdateRefusedMember[] {
  const cached = derivedRows.get(resourceType);
  if (cached !== undefined) return cached;
  const keys = requiredWriteOnlyCreateOnlyKeys(resourceType);
  const measured = resourceType === TOP_LEVEL_MEASURED_TYPE;
  const rows: readonly CcUpdateRefusedMember[] =
    keys.length === 0
      ? []
      : [
          {
            paths: keys.map((key) => [key]),
            member: keys.join(', '),
            kind: 'refused',
            basis: measured ? 'measured' : 'derived',
            measuredOn: '2026-12-20',
            evidence: measured
              ? 'V2 domain project, Description patch: without DomainIdentifier "required key ' +
                '[DomainIdentifier] not found"; with it, same value, "createOnlyProperties ' +
                '[/properties/DomainIdentifier] cannot be updated". ' +
                "CloudFormation's Description-only stack update succeeded, same project id"
              : `the registry schema shape of ${TOP_LEVEL_MEASURED_TYPE} DomainIdentifier, ` +
                'measured: a top-level key that is required, write-only and create-only',
            effect:
              `Cloud Control refuses every in-place update of this type: ` +
              `${keys.length === 1 ? 'the key is' : 'each is'} required, never read back, and ` +
              `create-only, so a patch without it fails model validation and one re-sending it ` +
              `is a create-only change`,
            nextStep: (logicalId) =>
              `${replaceArm(logicalId)} with a new name where the type has one, as the new copy ` +
              `is created first (the flag names a top-level resource only), or deploy it with ` +
              `CloudFormation`,
            // Applies whatever the bags hold: the read model never has the key, and no patch may
            // add it.
            appliesWhen: () => true,
          },
        ];
  derivedRows.set(resourceType, rows);
  return rows;
}

export function ccUpdateRefusedRows(resourceType: string): readonly CcUpdateRefusedMember[] {
  const listed = CC_UPDATE_REFUSED_MEMBERS.get(resourceType) ?? [];
  const derived = topLevelRefusedRows(resourceType);
  return derived.length === 0 ? listed : [...listed, ...derived];
}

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

export function desiredBag(change: ResourceChange, record: ResourceState): Record<string, unknown> {
  if (change.desiredProperties !== undefined) return change.desiredProperties;
  const bag: Record<string, unknown> = { ...(record.properties ?? {}) };
  for (const pc of change.propertyChanges ?? []) {
    if (pc.newValue === undefined) delete bag[pc.path];
    else bag[pc.path] = pc.newValue;
  }
  return bag;
}

function mayResolveUnchanged(pc: { oldValue?: unknown; newValue?: unknown }): boolean {
  if ((pc.oldValue === undefined) !== (pc.newValue === undefined)) return false;
  // A reference inside an object stays a possible no-op: another leaf may differ only as reference
  // vs resolved value.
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

export interface CcUpdateRefusedMemberHit {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly row: CcUpdateRefusedMember;
}

export function findCcUpdateRefusedMembers(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  stateResources: Record<string, ResourceState>;
  routesToCloudControl: (
    logicalId: string,
    change: ResourceChange,
    record: ResourceState
  ) => boolean;
  recreateTargetIds?: ReadonlySet<string> | undefined;
  table?: ReadonlyMap<string, readonly CcUpdateRefusedMember[]>;
}): { refused: CcUpdateRefusedMemberHit[]; resent: CcUpdateRefusedMemberHit[] } {
  const table = input.table;
  const rowsOf = (type: string): readonly CcUpdateRefusedMember[] =>
    table !== undefined ? (table.get(type) ?? []) : ccUpdateRefusedRows(type);
  const refused: CcUpdateRefusedMemberHit[] = [];
  const resent: CcUpdateRefusedMemberHit[] = [];
  for (const [logicalId, change] of input.changes) {
    if (change.changeType !== 'UPDATE') continue;
    const rows = rowsOf(change.resourceType);
    if (rows.length === 0) continue;
    if (!Object.hasOwn(input.stateResources, logicalId)) continue;
    const record = input.stateResources[logicalId];
    if (record === undefined || record.resourceType !== change.resourceType) continue;
    if (input.recreateTargetIds?.has(logicalId) === true) continue;
    const propertyChanges = change.propertyChanges ?? [];
    // A propagated ceiling counts as a replacement: refusing it would block a deploy
    // CloudFormation applies.
    if (propertyChanges.some((pc) => pc.requiresReplacement)) continue;
    if (
      !propertyChanges.some(
        (pc) =>
          pc.inPlacePropagated !== true &&
          pc.replacementPropagated !== true &&
          pc.newValueKnownAfterDeploy !== true &&
          !(pc.unsettled === true && isDeepStrictEqual(pc.oldValue, pc.newValue)) &&
          !mayResolveUnchanged(pc)
      )
    )
      continue;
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

export function ccUpdateRefusedMemberBlockingReason(hit: CcUpdateRefusedMemberHit): string {
  return `${refusedRowText(hit)} cdkd deploy refuses this update before any AWS call.`;
}

/**
 * Not the row's nextStep: after a drift the template still matches the record, so a deploy changes
 * nothing.
 */
export function ccUpdateRefusedRevertReason(
  resourceType: string,
  recorded: Record<string, unknown>,
  live: Record<string, unknown>
): string | undefined {
  const writeOnly = new Set(
    (WRITE_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? [])
      .filter((path) => path.length === 1)
      .map((path) => path[0]!)
  );
  const current: Record<string, unknown> = {};
  for (const key of Object.keys(recorded)) {
    if (Object.hasOwn(live, key)) current[key] = live[key];
    else if (writeOnly.has(key)) current[key] = recorded[key];
  }
  for (const key of Object.keys(live)) if (!Object.hasOwn(current, key)) current[key] = live[key];
  // The read never returns a row's write-only member: AWS still holds it while it holds the
  // enclosing object.
  const held = (path: readonly string[]): boolean =>
    path.length === 1 ? holdsValueAt(current, path) : holdsValueAt(current, path.slice(0, -1));
  const hits = ccUpdateRefusedRows(resourceType).filter(
    (row) =>
      row.kind === 'refused' &&
      (row.appliesWhen !== undefined
        ? row.appliesWhen(recorded, current)
        : row.paths.some((path) => holdsValueAt(recorded, path) && held(path)))
  );
  if (hits.length === 0) return undefined;
  return (
    hits.map((row) => `${displayIdent(row.member)} is declared, and ${row.effect}`).join('; ') +
    `. A revert is such an update. Instead: record the live values with ` +
    `${cdkdRemedy('cdkd drift', '--accept')}, or ${REVERT_RECREATE_REMEDY}`
  );
}

export function ccUpdateResentMemberWarning(hit: CcUpdateRefusedMemberHit): string {
  return `${hitHead(hit)}.`;
}
