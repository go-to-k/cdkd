import { commandHole } from '../../../utils/pasteable-command.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import {
  IAM_PRINCIPAL_NAME,
  readRecordedPrincipals,
} from '../../../provisioning/iam-policy-targets.js';
import { type StackState } from '../../../types/state.js';
import { awsClientDefaults } from '../../../utils/aws-client-defaults.js';
import { withPasteableAwsProfile } from '../../../utils/pasteable-aws-profile.js';
import { type RecreateBeforePhase2Entry } from './plan-types.js';
import { plainOrNotShown, recordValueOrNotShown, rowIdent, showRecordValue } from './render.js';
import { isSsmParameterType } from './parameters.js';
import { captureInlinePolicyDocument, type PreDeleteJournal } from './pre-delete-restore.js';
import {
  isResourcePolicyType,
  preDeleteResourcePolicy,
  resourcePolicyListingLines,
} from './resource-policy-pre-delete.js';

type PreDeleteHandler = (
  entry: RecreateBeforePhase2Entry,
  journal?: PreDeleteJournal
) => Promise<void>;

export const PRE_DELETE_HANDLERS: Record<string, PreDeleteHandler> = {
  'AWS::IAM::Policy': async (entry, journal) => {
    const {
      IAMClient,
      DeleteRolePolicyCommand,
      DeleteUserPolicyCommand,
      DeleteGroupPolicyCommand,
      NoSuchEntityException,
    } = await import('@aws-sdk/client-iam');

    const targets = policyDetachTargets(entry);
    if ('refusal' in targets) {
      throw new Error(
        `cdkd state for ${plainOrNotShown(entry.logicalId)} (${plainOrNotShown(entry.resourceType)}) ` +
          `cannot be pre-deleted: ${targets.refusal}`
      );
    }
    const { policyName, roles, users, groups } = targets;

    const client = new IAMClient({ ...awsClientDefaults() });

    const deleteSafely = async (op: () => Promise<unknown>): Promise<void> => {
      try {
        await op();
      } catch (err) {
        if (err instanceof NoSuchEntityException) return;
        throw err;
      }
    };

    // Capture the live document before the delete, so every delete that ran has a journal entry to
    // restore.
    const capture = async (kind: 'role' | 'user' | 'group', principal: string): Promise<void> => {
      if (!journal) return;
      const document = await captureInlinePolicyDocument(
        client,
        kind,
        principal,
        policyName,
        entry.properties['PolicyDocument']
      );
      if (document === undefined) return;
      journal.push({ logicalId: entry.logicalId, kind, principal, policyName, document });
    };

    for (const roleName of roles) {
      await capture('role', roleName);
      await deleteSafely(() =>
        client.send(new DeleteRolePolicyCommand({ RoleName: roleName, PolicyName: policyName }))
      );
    }
    for (const userName of users) {
      await capture('user', userName);
      await deleteSafely(() =>
        client.send(new DeleteUserPolicyCommand({ UserName: userName, PolicyName: policyName }))
      );
    }
    for (const groupName of groups) {
      await capture('group', groupName);
      await deleteSafely(() =>
        client.send(new DeleteGroupPolicyCommand({ GroupName: groupName, PolicyName: policyName }))
      );
    }
  },
  'AWS::SQS::QueuePolicy': preDeleteResourcePolicy,
  'AWS::SNS::TopicPolicy': preDeleteResourcePolicy,
};

export function deletesBeforePhase2(resourceType: string): boolean {
  return !isResourcePolicyType(resourceType);
}

export function recreateSplit(recreate: readonly { resourceType: string }[]): {
  deleted: number;
  inPlace: number;
} {
  const deleted = recreate.filter((r) => deletesBeforePhase2(r.resourceType)).length;
  return { deleted, inPlace: recreate.length - deleted };
}

export function recreateHow(recreate: readonly { resourceType: string }[]): string {
  const { deleted, inPlace } = recreateSplit(recreate);
  if (inPlace === 0) return 'after cdkd deletes the AWS-side resource';
  if (deleted === 0) return 'in place, with nothing deleted first';
  return 'an IAM policy after cdkd deletes it, a queue or topic policy in place';
}

export function recreateSummary(recreate: readonly { resourceType: string }[]): string {
  const { deleted, inPlace } = recreateSplit(recreate);
  if (inPlace === 0) return `${deleted} pre-delete + re-CREATE`;
  return deleted === 0
    ? `${inPlace} re-CREATE`
    : `${recreate.length} re-CREATE (${deleted} pre-deleted first)`;
}

export function resumePreDeleteBlock(
  recreate: readonly {
    resourceType: string;
    physicalId?: string;
    properties?: Record<string, unknown>;
  }[]
): string {
  if (recreateSplit(recreate).deleted === 0) return '';
  return (
    `Before this stack's phase 2, delete its IMPORT-unsupported resources by hand, ` +
    `which phase 2 re-CREATEs:\n` +
    preDeleteManualCommands(recreate)
      .map((line) => `  ${line}\n`)
      .join('')
  );
}

export function preDeleteStepLine(entry: { logicalId: string; resourceType: string }): string {
  return deletesBeforePhase2(entry.resourceType)
    ? `Pre-deleting AWS resource for ${rowIdent(entry.logicalId)} ` +
        `(${rowIdent(entry.resourceType)}) so CFn can re-CREATE in phase 2...`
    : `Reading the policy of ${rowIdent(entry.logicalId)} (${rowIdent(entry.resourceType)}), ` +
        'which phase 2 replaces in place, so cdkd can put it back if phase 2 fails...';
}

export function recreateConfirmNote(
  recreate: readonly { resourceType: string }[],
  tail: string
): string {
  const { deleted, inPlace } = recreateSplit(recreate);
  return (
    (deleted > 0
      ? ` cdkd will also DELETE ${deleted} AWS resource(s) between phases so CFn can ` +
        `re-CREATE them in phase 2 (brief unavailability window — ${tail}).`
      : '') +
    (inPlace > 0
      ? ` Phase 2 will also re-CREATE ${inPlace} queue or topic policy(ies) in place, with ` +
        'nothing deleted first.'
      : '')
  );
}

export async function invokePreDeleteHandler(
  resourceType: string,
  entry: RecreateBeforePhase2Entry,
  journal?: PreDeleteJournal
): Promise<void> {
  const handler = PRE_DELETE_HANDLERS[resourceType];
  if (!handler) {
    throw new Error(`no pre-delete handler registered for ${resourceType}`);
  }
  await handler(entry, journal);
}

interface PolicyDetachTargets {
  policyName: string;
  roles: string[];
  users: string[];
  groups: string[];
}

/**
 * physicalId is the policy name or legacy `policyName:roleName`; the legacy role counts only if no
 * principal list is recorded.
 */
export function policyDetachTargets(
  entry: RecreateBeforePhase2Entry
): PolicyDetachTargets | { refusal: string } {
  const physicalId = typeof entry.physicalId === 'string' ? entry.physicalId : '';
  const policyName = physicalId.includes(':') ? physicalId.split(':')[0]! : physicalId;
  if (!policyName) {
    return { refusal: 'its physicalId names no policy' };
  }
  let allAbsent = true;
  const read = (key: 'Roles' | 'Users' | 'Groups'): string[] | { refusal: string } => {
    const recorded = readRecordedPrincipals(entry.properties[key]);
    if (recorded.kind === 'absent') return [];
    allAbsent = false;
    if (recorded.kind === 'malformed') {
      return {
        refusal:
          `its recorded properties.${key} is not a list of ${key.slice(0, -1).toLowerCase()} names ` +
          `(${recorded.detail})`,
      };
    }
    return recorded.names;
  };
  const roles = read('Roles');
  if ('refusal' in roles) return roles;
  const users = read('Users');
  if ('refusal' in users) return users;
  const groups = read('Groups');
  if ('refusal' in groups) return groups;
  const legacyRole = physicalId.includes(':') ? physicalId.split(':')[1] : undefined;
  if (allAbsent && legacyRole !== undefined && IAM_PRINCIPAL_NAME.test(legacyRole)) {
    return { policyName, roles: [legacyRole], users: [], groups: [] };
  }
  if (roles.length + users.length + groups.length === 0) {
    return {
      refusal:
        // Do not suggest `cdkd state refresh-observed`: it rewrites only `observedProperties`, not
        // `properties`.
        'no Roles/Users/Groups attachment is recorded (state may be from a pre-v0.74 cdkd ' +
        'binary), so there is nothing to remove it from; re-import the policy so its record ' +
        'carries the principals the template names',
    };
  }
  return { policyName, roles, users, groups };
}

const PRINCIPAL_KINDS = [
  {
    key: 'Roles',
    label: 'role',
    type: 'AWS::IAM::Role',
    pick: (t: PolicyDetachTargets) => t.roles,
  },
  {
    key: 'Users',
    label: 'user',
    type: 'AWS::IAM::User',
    pick: (t: PolicyDetachTargets) => t.users,
  },
  {
    key: 'Groups',
    label: 'group',
    type: 'AWS::IAM::Group',
    pick: (t: PolicyDetachTargets) => t.groups,
  },
] as const;

const MAX_DETACH_PRINCIPALS = 100;

interface PolicyTemplateBlock {
  blocked: string;
  /**
   * A record/template mismatch needs `deploy`: a re-import leaves the old attachment in AWS,
   * unmanaged.
   */
  remedy: 'deploy' | 'import' | 'manual';
  throughParameter?: boolean;
}

interface PolicyTemplatePass {
  unconfirmed: Array<{ kind: 'role' | 'user' | 'group'; name: string }>;
  nameUnconfirmed: boolean;
}

/**
 * A `Ref` must name a template resource: state can hold an entry keyed by a parameter's name,
 * which would confirm the wrong principal.
 */
export function policyTemplateCheck(
  targets: PolicyDetachTargets,
  templateProperties: unknown,
  recordedProperties: Record<string, unknown>,
  templateResources: Record<string, unknown>,
  stateResources: StackState['resources'],
  templateParameters: unknown,
  parameterValues: Record<string, string>
): PolicyTemplateBlock | PolicyTemplatePass {
  const declaredParameters =
    templateParameters &&
    typeof templateParameters === 'object' &&
    !Array.isArray(templateParameters)
      ? (templateParameters as Record<string, unknown>)
      : {};
  const parameterRef = (el: unknown): string[] | undefined => {
    const ref =
      el && typeof el === 'object' && !Array.isArray(el)
        ? (el as Record<string, unknown>)['Ref']
        : undefined;
    if (typeof ref !== 'string' || !Object.hasOwn(declaredParameters, ref)) return undefined;
    if (!Object.hasOwn(parameterValues, ref)) return undefined;
    const value = parameterValues[ref]!;
    const type = (declaredParameters[ref] as { Type?: unknown } | undefined)?.Type;
    // An SSM-typed parameter's value is the SSM parameter's name, not the value CloudFormation
    // substitutes.
    if (isSsmParameterType(type)) return undefined;
    const isList =
      typeof type === 'string' && (type === 'CommaDelimitedList' || type.startsWith('List<'));
    return isList ? value.split(',').map((v) => v.trim()) : [value];
  };
  const total = targets.roles.length + targets.users.length + targets.groups.length;
  if (total > MAX_DETACH_PRINCIPALS) {
    return {
      blocked:
        `its record removes the policy from ${total} principals, more than the plan lists ` +
        `(${MAX_DETACH_PRINCIPALS}); check the record and the template against AWS before ` +
        'exporting',
      // Never suggest deploy, destroy or removal here: each detaches the policy from every
      // recorded principal unreviewed.
      remedy: 'manual',
    };
  }
  const props =
    templateProperties &&
    typeof templateProperties === 'object' &&
    !Array.isArray(templateProperties)
      ? (templateProperties as Record<string, unknown>)
      : {};
  const namedByParameter = parameterRef(props['PolicyName']);
  const templateName =
    namedByParameter !== undefined && namedByParameter.length === 1
      ? namedByParameter[0]
      : props['PolicyName'];
  if (typeof templateName === 'string' && templateName !== targets.policyName) {
    if (recordedProperties['PolicyName'] === templateName) {
      return {
        blocked:
          `its physical id ${showRecordValue(targets.policyName)} is not the policy's name, ` +
          `which the record and the template both give as ${showRecordValue(templateName)}; ` +
          'the pre-delete would target a policy that does not exist and leave the real one ' +
          'attached',
        remedy: 'import',
      };
    }
    return {
      blocked:
        `its recorded policy name ${showRecordValue(targets.policyName)} is not the template's ` +
        `PolicyName ${showRecordValue(templateName)}, so phase 2 would create a differently ` +
        'named policy and the recorded one would be removed for good. This is typically a ' +
        'template change not yet deployed, and the deploy below removes the recorded policy ' +
        "too: run the 'Check first with:' diff and confirm it is a policy this app attached " +
        'before running the deploy',
      remedy: 'deploy',
      throughParameter: namedByParameter !== undefined,
    };
  }
  const unconfirmed: Array<{ kind: 'role' | 'user' | 'group'; name: string }> = [];
  const permanent: string[] = [];
  let permanentThroughParameter = false;
  for (const kind of PRINCIPAL_KINDS) {
    const declared = props[kind.key];
    const names = new Set<string>();
    let resolved = true;
    let usedParameter = false;
    if (declared !== undefined) {
      const wholeList = Array.isArray(declared) ? undefined : parameterRef(declared);
      if (wholeList !== undefined) {
        usedParameter = true;
        for (const n of wholeList) names.add(n);
      } else if (!Array.isArray(declared)) {
        resolved = false;
      } else {
        for (const el of declared) {
          if (typeof el === 'string') {
            names.add(el);
            continue;
          }
          const fromParameter = parameterRef(el);
          if (fromParameter !== undefined) {
            usedParameter = true;
            for (const n of fromParameter) names.add(n);
            continue;
          }
          const ref =
            el && typeof el === 'object' && !Array.isArray(el)
              ? (el as Record<string, unknown>)['Ref']
              : undefined;
          const templateTarget =
            typeof ref === 'string' && Object.hasOwn(templateResources, ref)
              ? (templateResources[ref] as { Type?: unknown } | undefined)
              : undefined;
          const recorded =
            templateTarget?.Type === kind.type &&
            typeof ref === 'string' &&
            Object.hasOwn(stateResources, ref)
              ? stateResources[ref]
              : undefined;
          if (recorded?.resourceType === kind.type && typeof recorded.physicalId === 'string') {
            names.add(recorded.physicalId);
          } else {
            resolved = false;
          }
        }
      }
    }
    for (const name of kind.pick(targets)) {
      if (names.has(name)) continue;
      if (resolved) {
        permanent.push(`${kind.label} ${showRecordValue(name)}`);
        if (usedParameter) permanentThroughParameter = true;
      } else unconfirmed.push({ kind: kind.label, name });
    }
  }
  if (permanent.length > 0) {
    return {
      blocked:
        `its record removes the policy from ${permanent.join(', ')}, which the template does ` +
        'not name, so phase 2 would not re-attach it there and the pre-delete would remove it ' +
        'for good. This is typically a template change not yet deployed, and the deploy below ' +
        "removes the policy from them too: run the 'Check first with:' diff and confirm they " +
        'are principals this app attached it to before running the deploy',
      remedy: 'deploy',
      throughParameter: permanentThroughParameter,
    };
  }
  return {
    unconfirmed,
    nameUnconfirmed: typeof templateName !== 'string',
  };
}

export function preDeleteListingLines(entry: RecreateBeforePhase2Entry): string[] {
  const head =
    `${rowIdent(entry.logicalId)} (${rowIdent(entry.resourceType)}) — physicalId: ` +
    recordValueOrNotShown(displayPhysicalId(entry.resourceType, entry.physicalId));
  if (isResourcePolicyType(entry.resourceType)) return [head, ...resourcePolicyListingLines(entry)];
  if (entry.resourceType !== 'AWS::IAM::Policy') return [head];
  const targets = policyDetachTargets(entry);
  if ('refusal' in targets) return [head, `  the pre-delete will refuse: ${targets.refusal}`];
  const parts: string[] = [];
  for (const [label, names] of [
    ['roles', targets.roles],
    ['users', targets.users],
    ['groups', targets.groups],
  ] as const) {
    if (names.length === 0) continue;
    parts.push(`${label}: ${names.map((v) => showRecordValue(v)).join(', ')}`);
  }
  const lines = [
    head,
    `  removes inline policy ${showRecordValue(targets.policyName)} from ${parts.join('; ')}`,
  ];
  if (entry.policyNameUnconfirmed) {
    lines.push(
      `  phase 2 cannot be confirmed to re-create it as ${showRecordValue(targets.policyName)}: ` +
        "the template's PolicyName is not a literal, so a differently named policy may replace " +
        'it and this one would be removed for good'
    );
  }
  if (entry.unconfirmedPrincipals && entry.unconfirmedPrincipals.length > 0) {
    lines.push(
      '  phase 2 cannot be confirmed to re-attach it to ' +
        entry.unconfirmedPrincipals.map((p) => `${p.kind} ${showRecordValue(p.name)}`).join(', ') +
        ': the template names its principals through a value cdkd cannot resolve'
    );
  }
  return lines;
}

/** Use quoted `commandHole` values: a shell reads a bare `<placeholder>` as a redirection. */
export function preDeleteManualCommands(
  entries: readonly {
    resourceType: string;
    physicalId?: string;
    properties?: Record<string, unknown>;
  }[]
): string[] {
  const lines: string[] = [];
  const kinds = new Set<'role' | 'user' | 'group'>();
  for (const e of entries) {
    if (e.resourceType !== 'AWS::IAM::Policy') continue;
    const targets = policyDetachTargets({
      logicalId: '',
      resourceType: e.resourceType,
      physicalId: e.physicalId ?? '',
      properties: e.properties ?? {},
    });
    if ('refusal' in targets) {
      kinds.add('role').add('user').add('group');
      continue;
    }
    if (targets.roles.length > 0) kinds.add('role');
    if (targets.users.length > 0) kinds.add('user');
    if (targets.groups.length > 0) kinds.add('group');
  }
  const iam = [
    ['role', 'delete-role-policy', '--role-name', 'RoleName'],
    ['user', 'delete-user-policy', '--user-name', 'UserName'],
    ['group', 'delete-group-policy', '--group-name', 'GroupName'],
  ] as const;
  for (const [kind, verb, principalFlag, hole] of iam) {
    if (!kinds.has(kind)) continue;
    lines.push(
      withPasteableAwsProfile(
        `aws iam ${verb} ${principalFlag} ${commandHole(hole)} --policy-name ${commandHole('PolicyName')}`
      )
    );
  }
  if (kinds.size > 0) {
    lines.push(
      '# run each iam line once per listed principal still attached: a partial pre-delete ' +
        'may already have removed some'
    );
  }
  return lines;
}
