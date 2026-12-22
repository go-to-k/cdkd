import { awsClientDefaults } from '../utils/aws-client-defaults.js';
import { displayIdent, ROLE_ARN_MAX_CODE_POINTS, safeMsg } from '../utils/display-safe.js';
import { describeLocalAwsFailureForWarn } from '../utils/local-aws-failure.js';
import { getLogger } from '../utils/logger.js';
import { parseIamRoleArn, sendableAssumeRoleCommand } from '../utils/role-arn.js';
import { mixedModeEmulatorOverride } from './local-aws-wiring.js';

/** NONE */

export interface EmulatedRoleCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

export const SESSION_POLICY_MAX_CHARS = 2048;
export const SESSION_POLICY_MAX_ARNS = 10;

/**
 * Deny-all for a role with no policies: without a session policy, AssumeRole grants the via-role's
 * full permissions.
 */
const DENY_ALL_POLICY =
  '{"Version":"2012-10-17","Statement":[{"Effect":"Deny","Action":"*","Resource":"*"}]}';

export interface RolePolicies {
  inline: unknown[];
  managedArns: string[];
  /**
   * STS unions inline and managed session policies, so a boundary cannot be one of them; a role
   * with a boundary is refused.
   */
  permissionsBoundaryArn?: string | undefined;
}

export type SessionPolicyPlan =
  | { ok: true; policy: string; policyArns: string[] }
  | { ok: false; reason: string };

export function buildSessionPolicy(policies: RolePolicies): SessionPolicyPlan {
  const { inline, managedArns } = policies;
  if (managedArns.length > SESSION_POLICY_MAX_ARNS) {
    return {
      ok: false,
      reason: `the role has ${managedArns.length} managed policies, more than the ${SESSION_POLICY_MAX_ARNS} STS accepts as session policies`,
    };
  }
  let policy: string;
  if (inline.length === 0) {
    policy = managedArns.length === 0 ? DENY_ALL_POLICY : '';
  } else {
    const versions = new Set<string>();
    const statements: unknown[] = [];
    for (const doc of inline) {
      if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
        return { ok: false, reason: 'an inline policy of the role is not a JSON object' };
      }
      const record = doc as Record<string, unknown>;
      versions.add(typeof record['Version'] === 'string' ? record['Version'] : '');
      const raw = record['Statement'];
      for (const statement of Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]) {
        if (statement !== null && typeof statement === 'object' && !Array.isArray(statement)) {
          const { Sid: _sid, ...rest } = statement as Record<string, unknown>;
          statements.push(rest);
        } else {
          statements.push(statement);
        }
      }
    }
    if (versions.size > 1) {
      return {
        ok: false,
        reason:
          'the inline policies of the role use different policy Version values and cannot be combined into one session policy',
      };
    }
    const [version] = [...versions];
    policy =
      statements.length === 0
        ? // An empty `Statement` is refused or, with no managed ARN, means no session policy (the
          // via role's full permissions).
          managedArns.length === 0
          ? DENY_ALL_POLICY
          : ''
        : JSON.stringify({
            ...(version !== undefined && version !== '' && { Version: version }),
            Statement: statements,
          });
  }
  const chars = policy.length + managedArns.reduce((sum, arn) => sum + arn.length, 0);
  if (chars > SESSION_POLICY_MAX_CHARS) {
    return {
      ok: false,
      reason: `the role's policies take ${chars} characters as session policies, more than the ${SESSION_POLICY_MAX_CHARS} STS accepts`,
    };
  }
  return { ok: true, policy, policyArns: managedArns };
}

export function isIamUserArn(arn: string | undefined): boolean {
  return arn !== undefined && /^arn:[^:]+:iam::\d{12}:user\//.test(arn);
}

/**
 * Match by name only: a bare 403 also means broken caller credentials, which emulation must not
 * hide.
 */
export function isAssumeRoleAccessDenied(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === 'AccessDenied';
}

function roleNameOf(roleArn: string): string {
  const resource = roleArn.split(':').slice(5).join(':');
  return resource.slice(resource.lastIndexOf('/') + 1);
}

const noticedRoles = new Set<string>();
const failedRoles = new Set<string>();

export interface EmulateRoleArgs {
  roleArn: string;
  region: string | undefined;
  realAws: boolean;
  emulateRoleVia?: string;
  flag: string;
  sessionNamePrefix: string;
}

/** Never print the credentials; render AWS failures through `describeLocalAwsFailureForWarn`. */
export async function emulateRoleAfterDeniedAssume(
  err: unknown,
  args: EmulateRoleArgs
): Promise<EmulatedRoleCredentials | undefined> {
  if (!isAssumeRoleAccessDenied(err)) return undefined;
  // Must not throw: on `undefined` the call site reports the original AssumeRole refusal.
  try {
    return await emulate(args);
  } catch (unexpected) {
    if (failedRoles.has(args.roleArn)) return undefined;
    failedRoles.add(args.roleArn);
    // cdkd-raw-beside-safe: `args.flag` is a caller LITERAL (the flag's own name).
    getLogger().warn(
      safeMsg`${args.flag}: emulating the role's permissions failed: ${describeLocalAwsFailureForWarn(unexpected, 'role permission emulation')}.`
    );
    return undefined;
  }
}

async function emulate(args: EmulateRoleArgs): Promise<EmulatedRoleCredentials | undefined> {
  const logger = getLogger();
  const shownRole = displayIdent(args.roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS });
  const cannot = (reason: string): undefined => {
    if (failedRoles.has(args.roleArn)) return undefined;
    failedRoles.add(args.roleArn);
    // cdkd-raw-beside-safe: `args.flag` is a caller LITERAL (the flag's own
    // name), and `reason` is cdkd's own text with any AWS failure already
    // rendered by `describeLocalAwsFailureForWarn`; `safeMsg` flattens both.
    logger.warn(
      safeMsg`${args.flag}: AssumeRole(${shownRole}) was refused, and cdkd cannot emulate the role's permissions instead: ${reason}.`
    );
    return undefined;
  };

  // AWS Emulator evaluates IAM policies only on IAM and STS calls, so GetFederationToken session
  // policies would deny nothing there.
  if (
    args.emulateRoleVia === undefined &&
    !args.realAws &&
    mixedModeEmulatorOverride() !== undefined
  ) {
    return cannot(
      'AWS Emulator checks IAM policies only on IAM and STS calls, so session policies there would not ' +
        "show a missing permission. To run as the role, let the role's trust policy allow the emulator's " +
        'identity, for example the account root (arn:aws:iam::000000000000:root), and redeploy; run under ' +
        'the role on real AWS to find a missing permission'
    );
  }

  const { STSClient, GetCallerIdentityCommand, GetFederationTokenCommand } =
    await import('@aws-sdk/client-sts');
  // Use the caller's identity (`ignoreAssumedRole`): emulated credentials must never derive from a
  // `--role-arn` deploy role.
  const sts = new STSClient({
    ...awsClientDefaults({ ignoreAssumedRole: true, realAws: args.realAws }),
    ...(args.region && { region: args.region }),
  });
  try {
    let callerArn: string | undefined;
    try {
      callerArn = (await sts.send(new GetCallerIdentityCommand({}))).Arn;
    } catch (idErr) {
      return cannot(describeLocalAwsFailureForWarn(idErr, 'STS GetCallerIdentity'));
    }
    // IAM is read by role name in the caller's account, so another account's role would resolve to
    // a same-named local one.
    const roleAccount = parseIamRoleArn(args.roleArn)?.accountId;
    if (roleAccount === undefined || roleAccount !== callerArn?.split(':')[4]) {
      return cannot("the role is not in your credentials' account, so its policies cannot be read");
    }
    if (args.emulateRoleVia === undefined && !isIamUserArn(callerArn)) {
      return cannot(
        'your credentials are not an IAM user, and only an IAM user can call sts:GetFederationToken. ' +
          "Pass --emulate-role-via <arn> naming a role you can assume, and cdkd assumes it with the role's policies as session policies"
      );
    }

    let policies: RolePolicies;
    try {
      policies = await readRolePolicies(args);
    } catch (readErr) {
      return cannot(
        `reading the role's policies failed (it needs iam:GetRole, iam:ListRolePolicies, iam:GetRolePolicy and iam:ListAttachedRolePolicies): ${describeLocalAwsFailureForWarn(readErr, 'IAM role policy read')}`
      );
    }
    if (policies.permissionsBoundaryArn !== undefined) {
      return cannot(
        `the role has a permissions boundary (${displayIdent(policies.permissionsBoundaryArn)}), which session policies cannot reproduce, so the emulation could allow what the role cannot`
      );
    }
    const plan = buildSessionPolicy(policies);
    if (!plan.ok) return cannot(plan.reason);

    const sessionPolicies = {
      ...(plan.policy !== '' && { Policy: plan.policy }),
      ...(plan.policyArns.length > 0 && { PolicyArns: plan.policyArns.map((arn) => ({ arn })) }),
    };
    let via: string;
    let response;
    try {
      if (args.emulateRoleVia !== undefined) {
        via = `AssumeRole of --emulate-role-via ${displayIdent(args.emulateRoleVia, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })}`;
        response = await sts.send(
          sendableAssumeRoleCommand({
            RoleArn: args.emulateRoleVia,
            RoleSessionName: `${args.sessionNamePrefix}-emulate-${Date.now()}`,
            DurationSeconds: 3600,
            ...sessionPolicies,
          })
        );
      } else {
        via = 'sts:GetFederationToken';
        response = await sts.send(
          new GetFederationTokenCommand({
            Name: `cdkd-${Date.now()}`,
            DurationSeconds: 3600,
            ...sessionPolicies,
          })
        );
      }
    } catch (stsErr) {
      const stsName = (stsErr as { name?: unknown } | null)?.name;
      if (stsName === 'PackedPolicyTooLargeException' || stsName === 'PackedPolicyTooLarge') {
        return cannot(
          "the role's policies are larger than STS accepts as session policies (PackedPolicyTooLarge)"
        );
      }
      const rendered = describeLocalAwsFailureForWarn(stsErr, 'STS session-policy credentials');
      return cannot(
        args.emulateRoleVia === undefined
          ? `${rendered}. Temporary IAM user credentials (GetSessionToken / MFA) cannot call sts:GetFederationToken; pass --emulate-role-via <arn> naming a role you can assume instead`
          : rendered
      );
    }
    const creds = response.Credentials;
    if (!creds?.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken) {
      return cannot('STS returned no usable credentials');
    }
    if (!noticedRoles.has(args.roleArn)) {
      noticedRoles.add(args.roleArn);
      const count = policies.inline.length + policies.managedArns.length;
      const who = args.emulateRoleVia !== undefined ? 'that role' : 'you';
      const federationNote =
        args.emulateRoleVia === undefined
          ? ' A GetFederationToken session cannot call IAM, nor STS except GetCallerIdentity.'
          : '';
      const emulatorNote =
        !args.realAws && mixedModeEmulatorOverride() !== undefined
          ? ' AWS Emulator checks IAM policies only on IAM and STS calls, so it does not enforce these session policies on other services: run under the role on real AWS to find a missing permission.'
          : '';
      // cdkd-raw-beside-safe: `args.flag` is a caller LITERAL, `via` embeds
      // the only user value through `displayIdent`, and the rest are counts
      // and cdkd's literals.
      logger.warn(
        safeMsg`${args.flag}: AssumeRole(${shownRole}) was refused (the role's trust policy does not allow you), so cdkd EMULATES its permissions: credentials from ${via} with the role's ${policies.inline.length} inline and ${policies.managedArns.length} managed ${count === 1 ? 'policy' : 'policies'} as session policies, which allow only what both ${who} and the role allow. This is an APPROXIMATION: resource-based policies, KMS key policies and aws:PrincipalArn conditions that name the role see a different principal, and the role's session tags are not reproduced. Policy variables such as aws:username and aws:userid take this session's values, not the role's (a role session has no aws:username).${federationNote}${emulatorNote}`
      );
    }
    return {
      accessKeyId: creds.AccessKeyId,
      secretAccessKey: creds.SecretAccessKey,
      sessionToken: creds.SessionToken,
    };
  } finally {
    sts.destroy();
  }
}

export async function readRolePolicies(args: {
  roleArn: string;
  region: string | undefined;
  realAws: boolean;
}): Promise<RolePolicies> {
  const {
    IAMClient,
    GetRoleCommand,
    ListRolePoliciesCommand,
    GetRolePolicyCommand,
    ListAttachedRolePoliciesCommand,
  } = await import('@aws-sdk/client-iam');
  const iam = new IAMClient({
    ...awsClientDefaults({ ignoreAssumedRole: true, realAws: args.realAws }),
    ...(args.region && { region: args.region }),
  });
  const RoleName = roleNameOf(args.roleArn);
  try {
    const role = await iam.send(new GetRoleCommand({ RoleName }));
    const permissionsBoundaryArn = role.Role?.PermissionsBoundary?.PermissionsBoundaryArn;
    const names: string[] = [];
    let marker: string | undefined;
    do {
      const page = await iam.send(
        new ListRolePoliciesCommand({ RoleName, ...(marker && { Marker: marker }) })
      );
      names.push(...(page.PolicyNames ?? []));
      marker = page.IsTruncated ? page.Marker : undefined;
    } while (marker);
    const inline: unknown[] = [];
    for (const PolicyName of names) {
      const got = await iam.send(new GetRolePolicyCommand({ RoleName, PolicyName }));
      let doc: unknown;
      try {
        doc = JSON.parse(decodeURIComponent(got.PolicyDocument ?? '{}'));
      } catch {
        // Fixed text: a SyntaxError message quotes part of the document, which would reach the
        // --verbose log.
        throw new Error('an inline policy document of the role is not valid JSON');
      }
      inline.push(doc);
    }
    const managedArns: string[] = [];
    let attachedMarker: string | undefined;
    do {
      const page = await iam.send(
        new ListAttachedRolePoliciesCommand({
          RoleName,
          ...(attachedMarker && { Marker: attachedMarker }),
        })
      );
      for (const attached of page.AttachedPolicies ?? []) {
        if (attached.PolicyArn) managedArns.push(attached.PolicyArn);
      }
      attachedMarker = page.IsTruncated ? page.Marker : undefined;
    } while (attachedMarker);
    return {
      inline,
      managedArns,
      ...(permissionsBoundaryArn !== undefined && { permissionsBoundaryArn }),
    };
  } finally {
    iam.destroy();
  }
}
