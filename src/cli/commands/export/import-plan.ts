import { isUnfinishedCreateRow } from '../../../state/nested-child-record.js';
import {
  holdsMaskLeaf,
  mentionsMask,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { commandHole, cdkdRemedy, pasteableCommand } from '../../../utils/pasteable-command.js';
import { displayAwsMessage, isPasteableIdent } from '../../../utils/display-safe.js';
import { type EC2Client } from '@aws-sdk/client-ec2';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { AwsClients } from '../../../utils/aws-clients.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../retire-cfn-stack.js';
import { type ResourceState, type StackState } from '../../../types/state.js';
import { type CloudFormationTemplate } from '../../../types/resource.js';
import {
  isMarkedCoordinate,
  noEchoCoordinatesOf,
  noEchoLeavesOf,
  type NoEchoCoordinate,
} from '../../../deployment/secret-redaction.js';
import {
  noEchoAttributeNamesOf,
  noEchoParameterNamesOf,
} from '../../../deployment/deploy-engine/noecho.js';
import {
  type BlockedResource,
  IMPORT_UNSUPPORTED_RECREATABLE_TYPES,
  type ImportPlanEntry,
  type Phase2CreateEntry,
  type RecreateBeforePhase2Entry,
  RepairableRefusal,
  isNeverImportableType,
  isPhase2CreatableType,
} from './plan-types.js';
import { type NestedStackRow } from './stack-tree.js';
import {
  type PrimaryIdentifierCacheEntry,
  cachedTypeSchemaInfo,
  physicalIdIsNotImportIdentifier,
  resolveResourceIdentifier,
  typeIsImportUnsupported,
} from './type-schema.js';
import {
  createIdentifierBackfillDeps,
  deployRepairCommand,
  diffCheckCommand,
  importRepairCommand,
} from './composite-physical-id.js';
import { quotedOrNotShown } from './render.js';
import { policyDetachTargets, policyTemplateCheck } from './pre-delete.js';
import { resourcePolicyPlanBlock } from './resource-policy-pre-delete.js';
import { type CompositeIdResult } from './composite-id-splitters.js';
import { unrepresentableOverlayFields, unrepresentableOverlayMessage } from './template-overlay.js';

export async function buildImportPlan(
  state: StackState,
  template: Record<string, unknown>,
  cfnClient: AwsClients['cloudFormation'],
  parentStackName: string,
  options: {
    recreateImportUnsupported: boolean;
    skipImportSupportPreflight?: boolean;
    ec2Client?: EC2Client;
    rootStackName?: string;
    /** Must be the same Parameter values this stack's changeset submits. */
    parameterValues?: Record<string, string>;
    parametersFromCli?: boolean;
  } = {
    recreateImportUnsupported: true,
  }
): Promise<{
  phase1Imports: ImportPlanEntry[];
  phase2Creates: Phase2CreateEntry[];
  recreateBeforePhase2: RecreateBeforePhase2Entry[];
  nestedStackRows: NestedStackRow[];
  blocked: BlockedResource[];
}> {
  const templateResources = template['Resources'];
  if (
    !templateResources ||
    typeof templateResources !== 'object' ||
    Array.isArray(templateResources)
  ) {
    throw new Error('Template has no Resources section.');
  }

  const phase1Imports: ImportPlanEntry[] = [];
  const phase2Creates: Phase2CreateEntry[] = [];
  const recreateBeforePhase2: RecreateBeforePhase2Entry[] = [];
  const nestedStackRows: NestedStackRow[] = [];
  const blocked: BlockedResource[] = [];
  const identifierCache = new Map<string, PrimaryIdentifierCacheEntry>();
  const backfillDeps = options.ec2Client
    ? createIdentifierBackfillDeps(options.ec2Client)
    : undefined;

  // From the state, not the template: the parent's record goes with the export, and with it the only
  // row that names the child.
  for (const [logicalId, row] of Object.entries(state.resources)) {
    if (!isUnfinishedCreateRow(row)) continue;
    blocked.push({
      logicalId,
      resourceType: NESTED_STACK_RESOURCE_TYPE,
      reason:
        `the create of this nested stack never finished, so its state may lack resources. ` +
        `Deploy the parent stack first (that finishes it, or removes it if the app no longer ` +
        `declares it), then export.`,
    });
  }

  for (const [logicalId, raw] of Object.entries(templateResources as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const resource = raw as { Type?: string };
    const resourceType = resource.Type ?? '';
    if (!resourceType) continue;

    if (resourceType === 'AWS::CDK::Metadata') {
      continue;
    }

    if (resourceType === NESTED_STACK_RESOURCE_TYPE) {
      const parentRow = state.resources[logicalId];
      if (!parentRow || parentRow.resourceType !== NESTED_STACK_RESOURCE_TYPE) {
        blocked.push({
          logicalId,
          resourceType,
          reason:
            `template has AWS::CloudFormation::Stack row ${quotedOrNotShown(logicalId)} but cdkd state has no ` +
            `matching nested-stack entry on parent ${quotedOrNotShown(parentStackName)}. ` +
            `Re-deploy or re-import the parent stack to refresh state.`,
        });
        continue;
      }
      if (isUnfinishedCreateRow(parentRow)) continue;
      nestedStackRows.push({
        logicalId,
        childStackName: `${parentStackName}~${logicalId}`,
      });
      continue;
    }

    if (isNeverImportableType(resourceType)) {
      if (isPhase2CreatableType(resourceType)) {
        phase2Creates.push({ logicalId, resourceType });
      } else {
        blocked.push({
          logicalId,
          resourceType,
          reason: 'CloudFormation cannot import or recreate this resource type',
        });
      }
      continue;
    }

    const stateEntry: ResourceState | undefined = state.resources[logicalId];
    if (!stateEntry || !stateEntry.physicalId) {
      blocked.push({
        logicalId,
        resourceType,
        reason: 'no entry in cdkd state (resource is in template but was not deployed by cdkd)',
      });
      continue;
    }

    // The record's id would otherwise be read as the new type's, importing or printing the wrong one.
    if (stateEntry.resourceType !== resourceType) {
      blocked.push({
        logicalId,
        resourceType,
        reason:
          `cdkd state records this resource as ${quotedOrNotShown(stateEntry.resourceType)}: its type changed ` +
          `in the app and the change is not deployed. Deploy the stack first, then export.`,
      });
      continue;
    }

    // `***` cannot be re-derived. Let through only NoEcho-parameter positions: CFn receives those
    // values through the parameter.
    const noEchoLeaves = withoutEmbeddedAttributeLeaves(
      noEchoLeavesOf(stateEntry),
      stateEntry,
      raw,
      template,
      state
    );
    const masksOnlyAtNoEchoLeaves =
      noEchoLeaves !== undefined &&
      noEchoLeaves.length > 0 &&
      holdsMaskLeaf(stateEntry.properties) &&
      !holdsMaskLeaf(withoutCoordinates(stateEntry.properties, noEchoLeaves));
    const noEchoReadByPreDelete =
      masksOnlyAtNoEchoLeaves &&
      IMPORT_UNSUPPORTED_RECREATABLE_TYPES.has(resourceType) &&
      noEchoLeaves.some(
        (coordinate) =>
          typeof coordinate[0] === 'string' && NOECHO_PRE_DELETE_KEYS.has(coordinate[0])
      );
    if (noEchoReadByPreDelete) {
      blocked.push({
        logicalId,
        resourceType,
        reason:
          "a NoEcho template parameter feeds a property this resource's pre-delete reads (its principals, " +
          "its name, or the queues or topics it clears), and cdkd state holds only the redaction mask ('***') there, so the export cannot tell " +
          'what to remove. Export this stack without that resource and adopt it into CloudFormation by hand, ' +
          'passing the parameter value yourself.',
      });
      continue;
    }
    if (!masksOnlyAtNoEchoLeaves && holdsMaskLeaf(stateEntry.properties)) {
      blocked.push({
        logicalId,
        resourceType,
        reason:
          "cdkd state holds only the redaction mask ('***') for at least one property, and " +
          'cdkd cannot re-derive the value. There are four ways a record comes to hold it. ' +
          '(1) A NoEcho custom-resource value: forcing the custom resource to update does NOT ' +
          'clear this — the handler supplies the value to the deploy and cdkd re-masks it on ' +
          'the way into state, so the export still has nothing to declare. Stop setting NoEcho ' +
          'on that response and re-deploy, then export again. (2) The Fn::Base64 encoding of a ' +
          'secret value (a {{resolve:...}} dynamic reference under Fn::Base64, such as EC2 ' +
          'UserData): cdkd never records that encoding, so re-deploying the same template does ' +
          'not clear this. Stop encoding the secret into the property (have the resource read ' +
          "the secret at run time instead — not by writing the secret's plaintext into the " +
          'template, which cdkd would then record in state in the clear) and re-deploy, then ' +
          'export again. (3) The value was SPLICED from a ' +
          "masked record of ANOTHER resource — by 'cdkd orphan --force', or by 'cdkd import' " +
          'resolving an Fn::GetAtt or a Ref over a value the Cloud Control fallback had masked. ' +
          // No backticks around the command: pasted with them it is command substitution.
          'Repair the record that HOLDS the mask with ' +
          `${
            pasteableCommand('cdkd import', [
              { hole: 'stack' },
              { literal: '--resource' },
              { literal: `${commandHole('logicalId')}=${commandHole('physicalId')}` },
              { literal: '--force' },
            ]).command
          } (granting ` +
          'cloudformation:DescribeType first if the import warned that it could not read the ' +
          'schema), then re-run whichever command wrote this property. (4) Two secret values cdkd ' +
          'resolved overlap inside the value, so no single {{resolve:...}} reference renders it: ' +
          'change the property (or rotate one of the secrets) so that they no longer overlap, ' +
          're-deploy, then export again. In every case you can also ' +
          'export this stack without that resource and adopt it into CloudFormation by hand. ' +
          'See https://github.com/go-to-k/cdkd/issues/2274.',
      });
      continue;
    }

    if (IMPORT_UNSUPPORTED_RECREATABLE_TYPES.has(resourceType)) {
      if (options.recreateImportUnsupported) {
        const entry: RecreateBeforePhase2Entry = {
          logicalId,
          resourceType,
          physicalId: stateEntry.physicalId,
          properties: stateEntry.properties,
          ...(stateEntry.attributes && { attributes: stateEntry.attributes }),
        };
        const policyBlock = resourcePolicyPlanBlock(
          entry,
          (raw as { Properties?: unknown }).Properties,
          templateResources as Record<string, unknown>,
          state.resources,
          options.rootStackName
        );
        if (policyBlock) {
          blocked.push(policyBlock);
          continue;
        }
        const targets =
          resourceType === 'AWS::IAM::Policy' ? policyDetachTargets(entry) : undefined;
        if (targets && 'refusal' in targets) {
          blocked.push({
            logicalId,
            resourceType,
            reason: `the pre-delete of this inline policy would refuse: ${targets.refusal}`,
            repair: importRepairCommand(logicalId),
          });
          continue;
        }
        if (targets) {
          const check = policyTemplateCheck(
            targets,
            (raw as { Properties?: unknown }).Properties,
            entry.properties,
            templateResources as Record<string, unknown>,
            state.resources,
            template['Parameters'],
            options.parameterValues ?? {}
          );
          if ('blocked' in check) {
            blocked.push({
              logicalId,
              resourceType,
              reason:
                check.blocked +
                (check.throughParameter && options.parametersFromCli
                  ? '; or, if the stack was deployed with other values, re-run the export with ' +
                    'the --parameter values the stack was deployed with'
                  : ''),
              ...(check.remedy === 'deploy'
                ? {
                    checkFirst: diffCheckCommand(options.rootStackName),
                    repair: deployRepairCommand(options.rootStackName),
                  }
                : check.remedy === 'import'
                  ? { repair: importRepairCommand(logicalId) }
                  : { manual: true as const }),
            });
            continue;
          }
          if (check.unconfirmed.length > 0) entry.unconfirmedPrincipals = check.unconfirmed;
          if (check.nameUnconfirmed) entry.policyNameUnconfirmed = true;
        }
        recreateBeforePhase2.push(entry);
      } else {
        blocked.push({
          logicalId,
          resourceType,
          reason:
            `AWS CloudFormation does not support ${resourceType} in IMPORT changesets ` +
            `(${resourceType} has no IMPORT handler). Re-run without ` +
            `--no-recreate-import-unsupported to let cdkd delete the AWS-side resource ` +
            `before phase 2 (CFn will then CREATE it fresh; brief unavailability window).`,
        });
      }
      continue;
    }

    // CFn refuses the whole IMPORT for a type with no `read` handler. Keep after the recreatable
    // branch (IAM::Policy has none).
    let resolved: CompositeIdResult;
    try {
      const noIdentifier = physicalIdIsNotImportIdentifier(resourceType);
      if (noIdentifier !== undefined) {
        blocked.push({
          logicalId,
          resourceType,
          reason:
            `cdkd cannot export ${resourceType}: ${noIdentifier}, so an IMPORT changeset ` +
            `addressed by it would fail after the stack was locked. Remove the resource from the ` +
            `stack before exporting (it stays in AWS and can be re-declared in CloudFormation ` +
            `afterwards), or destroy it first and let CloudFormation create it fresh.`,
        });
        continue;
      }
      const schemaInfo = await cachedTypeSchemaInfo(resourceType, cfnClient, identifierCache);
      if (!options.skipImportSupportPreflight && typeIsImportUnsupported(schemaInfo)) {
        blocked.push({
          logicalId,
          resourceType,
          reason:
            `AWS CloudFormation does not support ${resourceType} in IMPORT changesets: its ` +
            `CloudFormation registry schema declares no 'read' handler (and reports the type as ` +
            `NON_PROVISIONABLE), and IMPORT needs that handler to look the resource up by ` +
            `identifier. CreateChangeSet would reject the whole export ` +
            `with "ResourceTypes [${resourceType}] are not supported for Import". Remove the ` +
            `resource from the stack before exporting (it stays in AWS and can be re-declared in ` +
            `CloudFormation afterwards), or destroy it first and let CloudFormation create it ` +
            `fresh. If AWS has since added IMPORT support for this type, please open a cdkd issue.`,
        });
        continue;
      }
      resolved = await resolveResourceIdentifier(
        resourceType,
        logicalId,
        stateEntry.physicalId,
        stateEntry.properties,
        stateEntry.attributes ?? {},
        schemaInfo,
        backfillDeps,
        stateEntry.noEchoAttributeNames,
        stateEntry.provisionedBy
      );
    } catch (err) {
      blocked.push({
        logicalId,
        resourceType,
        reason: 'could not resolve resource identifier: ' + describeAwsFailure(err).detail,
        ...(err instanceof RepairableRefusal ? { repair: err.repair } : {}),
      });
      continue;
    }

    const propertiesOverlay = resolved.propertiesOverlay ?? resolved.resourceIdentifier;

    // Last guard against `***` in the exported template. Do not test the whole `attributes` bag.
    if (
      (mentionsMask(resolved.resourceIdentifier) || mentionsMask(propertiesOverlay)) &&
      !(holdsMaskLeaf(resolved.resourceIdentifier) || holdsMaskLeaf(propertiesOverlay))
    ) {
      blocked.push({
        logicalId,
        resourceType,
        reason:
          "the CloudFormation import identifier of this resource embeds the redaction mask ('***'): it is " +
          'built from a value cdkd stores only as the mask (a NoEcho value). Export this stack ' +
          'without that resource and adopt it into CloudFormation by hand, passing the parameter value yourself.',
      });
      continue;
    }
    if (holdsMaskLeaf(resolved.resourceIdentifier) || holdsMaskLeaf(propertiesOverlay)) {
      blocked.push({
        logicalId,
        resourceType,
        reason:
          'the CloudFormation import identifier cdkd resolved for this resource is the redaction ' +
          "mask ('***'), so the exported template would declare the mask as the resource's " +
          'identity — CloudFormation would either refuse it at IMPORT or write it onto the live ' +
          'resource at the next update. cdkd state holds only the mask where the identifier ' +
          'should be (a masked attribute, or a masked physical id). Repair the record with the ' +
          'command below, granting cloudformation:DescribeType first if the import warned that ' +
          'it could not read the schema, or export the stack without this resource and adopt it ' +
          'into CloudFormation by hand. See https://github.com/go-to-k/cdkd/issues/2932.',
        repair: importRepairCommand(logicalId),
      });
      continue;
    }

    // Pre-flight the overlay here: `--dry-run` skips overlaying, and a throw in the IMPORT loop
    // leaves earlier stacks migrated.
    const unrepresentable = unrepresentableOverlayFields(raw, propertiesOverlay);
    if (unrepresentable.length > 0) {
      for (const u of unrepresentable) {
        blocked.push({
          logicalId,
          resourceType,
          reason: unrepresentableOverlayMessage(
            { logicalId, resourceType },
            u.field,
            u.current,
            u.value
          ),
        });
      }
      continue;
    }

    phase1Imports.push({
      logicalId,
      resourceType,
      physicalId: stateEntry.physicalId,
      resourceIdentifier: resolved.resourceIdentifier,
      propertiesOverlay,
    });
  }

  const byIdentifier = new Map<string, ImportPlanEntry[]>();
  for (const entry of phase1Imports) {
    const key = sharedImportIdentifierKey(entry);
    byIdentifier.set(key, [...(byIdentifier.get(key) ?? []), entry]);
  }
  const shared = [...byIdentifier.values()].filter((entries) => entries.length > 1);
  if (shared.length > 0) {
    const refused = new Set(shared.flat());
    for (const entries of shared) {
      for (const entry of entries) {
        const others = entries.filter((other) => other !== entry).map((other) => other.logicalId);
        blocked.push({
          logicalId: entry.logicalId,
          resourceType: entry.resourceType,
          reason: sharedImportIdentifierReason(others),
        });
      }
    }
    return {
      phase1Imports: phase1Imports.filter((entry) => !refused.has(entry)),
      phase2Creates,
      recreateBeforePhase2,
      nestedStackRows,
      blocked,
    };
  }

  return { phase1Imports, phase2Creates, recreateBeforePhase2, nestedStackRows, blocked };
}

export function sharedImportIdentifierKey(entry: ImportPlanEntry): string {
  const identifier = Object.keys(entry.resourceIdentifier)
    .sort()
    .map((key) => [key, entry.resourceIdentifier[key]]);
  return JSON.stringify([entry.resourceType, identifier]);
}

export function sharedImportIdentifierReason(others: readonly string[]): string {
  const named = others.filter((id) => isPasteableIdent(id));
  const which =
    named.length === others.length
      ? `${others.length === 1 ? 'resource' : 'resources'} ${named.join(', ')}`
      : `${others.length} other resource(s) of this stack`;
  return (
    `this resource and ${which} are the SAME AWS resource (template rules that resolve ` +
    'to one security group rule), and a CloudFormation import adopts a resource into only one ' +
    'logical id. Remove all but one of them from the app before exporting, then add the ' +
    'others back with a CloudFormation stack update: CloudFormation accepts a rule identical ' +
    'to an existing one and records the same rule for it.'
  );
}

export function blockedMigrationTail(blocked: readonly BlockedResource[]): string {
  const generic =
    `destroy them first (${cdkdRemedy('cdkd destroy')} / ${cdkdRemedy('cdkd state destroy')} cherry-picked), or remove them ` +
    'from the CDK app and re-synthesize.';
  const manualIds = new Set(blocked.filter((b) => b.manual).map((b) => b.logicalId));
  const genericIds = new Set(
    blocked
      .filter((b) => b.repair === undefined && !b.manual && !manualIds.has(b.logicalId))
      .map((b) => b.logicalId)
  );
  const hasRepair = blocked.some(
    (b) => b.repair !== undefined && !genericIds.has(b.logicalId) && !manualIds.has(b.logicalId)
  );
  const hasManual = manualIds.size > 0;
  if (genericIds.size === 0 && !hasManual) {
    return `Run each row's 'Repair with:' command, then re-run ${cdkdRemedy('cdkd export')}.`;
  }
  if (!hasRepair && !hasManual) return `Either ${generic}`;
  const steps: string[] = [];
  if (hasRepair) steps.push("run each 'Repair with:' command given");
  if (hasManual) {
    steps.push(
      'resolve each row that names its own check as it says — destroying or removing that ' +
        'resource is not a remedy, since it would perform the very removal the row refuses'
    );
  }
  if (genericIds.size > 0) {
    steps.push(`for the resources with a reason that has neither, either ${generic}`);
  }
  const text = steps.join('; ');
  return text.charAt(0).toUpperCase() + text.slice(1) + (genericIds.size > 0 ? '' : '.');
}

export function groupBlockedReasons(blocked: readonly BlockedResource[]): string[] {
  const byResource = new Map<string, { resourceType: string; reasons: string[] }>();
  for (const b of blocked) {
    const entry = byResource.get(b.logicalId) ?? { resourceType: b.resourceType, reasons: [] };
    // Fold each reason to one line: an embedded newline could forge a labelled command line.
    const text = displayAwsMessage(b.reason);
    const checkLine = b.checkFirst === undefined ? '' : `\nCheck first with: ${b.checkFirst}`;
    entry.reasons.push(
      b.repair === undefined ? text : `${text}${checkLine}\nRepair with: ${b.repair}`
    );
    byResource.set(b.logicalId, entry);
  }
  return [...byResource].map(([logicalId, { resourceType, reasons }]) => {
    const header = `${blockedRowId(logicalId)} (${blockedRowType(resourceType)})`;
    return reasons.length === 1
      ? `  - ${header}: ${reasons[0]}`
      : `  - ${header}:\n${reasons.map((r) => `      - ${r}`).join('\n')}`;
  });
}

function blockedRowId(logicalId: string): string {
  return isPasteableIdent(logicalId)
    ? logicalId
    : 'a resource whose logical id is not a plain identifier';
}

const BLOCKED_ROW_TYPE = /^[A-Za-z0-9]+(?:::[A-Za-z0-9_@-]+)+$/;

function blockedRowType(resourceType: string): string {
  return BLOCKED_ROW_TYPE.test(resourceType) ? resourceType : 'an unrecognized type';
}

/** Must cover every property the policy pre-delete reads. */
const NOECHO_PRE_DELETE_KEYS: ReadonlySet<string> = new Set([
  'Roles',
  'Users',
  'Groups',
  'PolicyName',
  'Queues',
  'Topics',
]);

function withoutCoordinates(
  bag: Record<string, unknown>,
  coordinates: readonly (readonly (string | number)[])[]
): Record<string, unknown> {
  const placeholder = Symbol('noecho-leaf');
  const marked = coordinates.reduce<unknown>(
    (current, coordinate) => replaceAtCoordinate(current, coordinate, placeholder),
    bag
  );
  return JSON.parse(
    JSON.stringify(marked, (_key, value: unknown) => (value === placeholder ? null : value))
  ) as Record<string, unknown>;
}

function replaceAtCoordinate(
  node: unknown,
  coordinate: readonly (string | number)[],
  replacement: unknown
): unknown {
  if (coordinate.length === 0) return replacement;
  const [head, ...rest] = coordinate;
  if (Array.isArray(node) && typeof head === 'number' && head < node.length) {
    const copy = [...node];
    copy[head] = replaceAtCoordinate(node[head], rest, replacement);
    return copy;
  }
  if (
    node !== null &&
    typeof node === 'object' &&
    !Array.isArray(node) &&
    typeof head === 'string'
  ) {
    const record = node as Record<string, unknown>;
    if (!Object.hasOwn(record, head)) return node;
    return { ...record, [head]: replaceAtCoordinate(record[head], rest, replacement) };
  }
  return node;
}

function withoutEmbeddedAttributeLeaves(
  leaves: NoEchoCoordinate[] | undefined,
  record: ResourceState,
  raw: unknown,
  template: Record<string, unknown>,
  state: StackState
): NoEchoCoordinate[] | undefined {
  if (leaves === undefined || leaves.length === 0) return leaves;
  const properties =
    raw !== null && typeof raw === 'object'
      ? (raw as Record<string, unknown>)['Properties']
      : undefined;
  if (properties === null || typeof properties !== 'object') return leaves;
  const embedded = noEchoCoordinatesOf(
    properties,
    record.properties,
    {
      resourceType: record.resourceType,
      parameters: noEchoParameterNamesOf(
        isPlainRecord(template['Parameters'])
          ? {
              Parameters: template['Parameters'] as NonNullable<
                CloudFormationTemplate['Parameters']
              >,
            }
          : undefined
      ),
      attributeIsNoEcho: (id, attribute) =>
        Object.hasOwn(state.resources, id) &&
        noEchoAttributeNamesOf(state.resources[id])?.includes(attribute) === true,
    },
    undefined,
    { maskedAt: record.properties, only: true }
  );
  if (embedded.length === 0) return leaves;
  return leaves.filter((coordinate) => !isMarkedCoordinate(coordinate, embedded));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
