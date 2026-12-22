import type {
  ProjectVisibilityType,
  PullRequestBuildApproverRole,
  PullRequestBuildCommentApproval,
  PullRequestBuildPolicy,
  ScopeConfiguration,
  WebhookBuildType,
  WebhookFilter,
  WebhookFilterType,
  WebhookScopeType,
} from '@aws-sdk/client-codebuild';
import { coerceCfnBoolean } from '../../config-shape.js';
import { maskDeep, type MaskerFn } from '../../masked-retry-logger.js';

export const DEFAULT_PROJECT_VISIBILITY = 'PRIVATE';

/**
 * CloudFormation resets a removed `EncryptionKey` to this. `UpdateProject` refuses `''`, and
 * omitting it keeps the old key.
 */
export const DEFAULT_ENCRYPTION_KEY = 'alias/aws/s3';

export type VisibilityRead =
  | { kind: 'usable'; visibility: ProjectVisibilityType; resourceAccessRole?: string }
  | { kind: 'unusable'; reason: string };

export function readVisibility(
  properties: Record<string, unknown>,
  mask: MaskerFn
): VisibilityRead {
  const visibility = properties['Visibility'];
  const role = properties['ResourceAccessRole'];
  const refuse = (key: string, value: unknown): VisibilityRead => ({
    kind: 'unusable',
    reason:
      `AWS::CodeBuild::Project ${key} must be a non-empty string, got ` +
      `${JSON.stringify(maskDeep(value, mask))}`,
  });
  if (visibility != null && (typeof visibility !== 'string' || visibility.trim() === '')) {
    return refuse('Visibility', visibility);
  }
  // `''` is the readback's "no role" placeholder; AWS would refuse whitespace only after
  // `CreateProject`.
  if (role != null && (typeof role !== 'string' || (role !== '' && role.trim() === ''))) {
    return refuse('ResourceAccessRole', role);
  }
  return {
    kind: 'usable',
    visibility: ((visibility as string | undefined) ??
      DEFAULT_PROJECT_VISIBILITY) as ProjectVisibilityType,
    ...(typeof role === 'string' && role !== '' && { resourceAccessRole: role }),
  };
}

/**
 * CloudFormation sends this on every `UpdateWebhook` with no declared `BuildType`; `CreateWebhook`
 * carries it only when declared.
 */
export const DEFAULT_WEBHOOK_BUILD_TYPE: WebhookBuildType = 'BUILD';

export const NEW_PROJECT_WEBHOOK_ATTEMPTS = 4;
export const NEW_PROJECT_WEBHOOK_RETRY_BASE_MS = 2000;

const DEFAULT_WEBHOOK_SOURCE_LOCATION = 'CODEBUILD_DEFAULT_WEBHOOK_SOURCE_LOCATION';

const DEFAULT_WEBHOOK_SCOPE: WebhookScopeType = 'GITHUB_ORGANIZATION';

/** `unmanaged` (no `Webhook`) keeps a live webhook, as CloudFormation does. */
export type TriggersRead =
  | { kind: 'unmanaged' | 'disabled' }
  | {
      kind: 'enabled';
      filterGroups?: WebhookFilter[][];
      buildType?: WebhookBuildType;
      scopeConfiguration?: ScopeConfiguration;
      pullRequestBuildPolicy?: PullRequestBuildPolicy;
    }
  | { kind: 'unusable'; reason: string };

/**
 * `OAuthProviderException` here can be IAM propagation on the service role, not the caller's
 * credentials: restate it so it retries.
 */
export function relayedConnectionRace(error: unknown, detail: string): string {
  if (!(error instanceof Error) || error.name !== 'OAuthProviderException') return '';
  if (detail.includes('security token included in the request is invalid')) {
    return ' (The security token included in the request is invalid. (Service: CodeBuild))';
  }
  if (detail.includes('not authorized to access connection')) {
    return (
      ' (The service role is not authorized to perform access to the connection ' +
      'Source.Auth names)'
    );
  }
  return '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readTriggers(properties: Record<string, unknown>, mask: MaskerFn): TriggersRead {
  const triggers = properties['Triggers'];
  if (triggers == null) return { kind: 'unmanaged' };
  const refuse = (key: string, expected: string, value: unknown): TriggersRead => ({
    kind: 'unusable',
    reason:
      `AWS::CodeBuild::Project ${key} must be ${expected}, got ` +
      `${JSON.stringify(maskDeep(value, mask))}`,
  });
  if (!isRecord(triggers)) return refuse('Triggers', 'an object', triggers);

  const declared = triggers['Webhook'];
  const webhook = declared == null ? undefined : coerceCfnBoolean(declared);
  if (declared != null && webhook === undefined) {
    return refuse('Triggers.Webhook', 'a boolean', declared);
  }
  const groups = triggers['FilterGroups'];
  const buildType = triggers['BuildType'];

  if (webhook !== true) {
    // cfn-verdict: codebuild-webhook-triggers (dated in scripts/cfn-verdicts.ts, #8006)
    for (const [key, value, noun] of [
      ['FilterGroups', groups, 'filter groups'],
      ['BuildType', buildType, 'build type'],
    ] as const) {
      if (value != null) {
        return {
          kind: 'unusable',
          reason: `AWS::CodeBuild::Project Triggers.${key}: cannot specify ${noun} when webhook is disabled`,
        };
      }
    }
    return { kind: webhook === false ? 'disabled' : 'unmanaged' };
  }

  if (buildType != null && typeof buildType !== 'string') {
    return refuse('Triggers.BuildType', 'a string', buildType);
  }
  let filterGroups: WebhookFilter[][] | undefined;
  if (groups != null) {
    if (!Array.isArray(groups) || !groups.every(Array.isArray)) {
      return refuse('Triggers.FilterGroups', 'a list of filter lists', groups);
    }
    const rows = groups as unknown[][];
    if (!rows.every((group) => group.every(isRecord))) {
      return refuse('Triggers.FilterGroups', 'a list of filter lists', groups);
    }
    filterGroups = (rows as Record<string, unknown>[][]).map((group) =>
      group.map((filter) => {
        const excluded = filter['ExcludeMatchedPattern'];
        return {
          type: filter['Type'] as WebhookFilterType,
          pattern: filter['Pattern'] as string,
          ...(excluded != null && {
            excludeMatchedPattern: coerceCfnBoolean(excluded) ?? (excluded as boolean),
          }),
        };
      })
    );
  }

  const policy = triggers['PullRequestBuildPolicy'];
  if (policy != null && !isRecord(policy)) {
    return refuse('Triggers.PullRequestBuildPolicy', 'an object', policy);
  }
  const scope = triggers['ScopeConfiguration'];
  if (scope != null && !isRecord(scope)) {
    return refuse('Triggers.ScopeConfiguration', 'an object', scope);
  }
  if (scope != null) {
    const source = properties['Source'];
    if (!isRecord(source) || source['Location'] !== DEFAULT_WEBHOOK_SOURCE_LOCATION) {
      return {
        kind: 'unusable',
        reason:
          'AWS::CodeBuild::Project Triggers.ScopeConfiguration: cannot specify ' +
          `a scope when the project source location is not ${DEFAULT_WEBHOOK_SOURCE_LOCATION}`,
      };
    }
  }

  return {
    kind: 'enabled',
    ...(filterGroups !== undefined && { filterGroups }),
    ...(buildType != null && { buildType: buildType as WebhookBuildType }),
    ...(scope != null && {
      scopeConfiguration: {
        name: scope['Name'] as string,
        scope: (scope['Scope'] as WebhookScopeType | undefined) ?? DEFAULT_WEBHOOK_SCOPE,
        ...(scope['Domain'] != null && { domain: scope['Domain'] as string }),
      },
    }),
    ...(policy != null && {
      pullRequestBuildPolicy: {
        requiresCommentApproval: policy[
          'RequiresCommentApproval'
        ] as PullRequestBuildCommentApproval,
        ...(policy['ApproverRoles'] != null && {
          approverRoles: policy['ApproverRoles'] as PullRequestBuildApproverRole[],
        }),
      },
    }),
  };
}
