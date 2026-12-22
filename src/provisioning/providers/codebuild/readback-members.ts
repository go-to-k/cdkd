import type { RegistryCredential, SourceAuth, Webhook } from '@aws-sdk/client-codebuild';
import { readUnlessReported } from '../../reported-mode.js';

/** An OAUTH `resource` is not an ARN: never read it into the bag or the observed baseline. */
export function cfnSourceAuth(auth: SourceAuth | undefined): Record<string, unknown> | undefined {
  if (auth === undefined) return undefined;
  const out: Record<string, unknown> = {};
  if (auth.type !== undefined) out['Type'] = auth.type;
  if (auth.resource !== undefined && readUnlessReported(auth.type, 'OAUTH')) {
    out['Resource'] = auth.resource;
  }
  return out;
}

export function cfnRegistryCredential(
  credential: RegistryCredential | undefined
): Record<string, unknown> | undefined {
  if (credential === undefined) return undefined;
  const out: Record<string, unknown> = {};
  if (credential.credential !== undefined) out['Credential'] = credential.credential;
  if (credential.credentialProvider !== undefined) {
    out['CredentialProvider'] = credential.credentialProvider;
  }
  return out;
}

export function cfnTriggers(webhook: Webhook | undefined): Record<string, unknown> {
  if (webhook == null) return { Webhook: false };
  const out: Record<string, unknown> = { Webhook: true };
  if (webhook.filterGroups !== undefined) {
    out['FilterGroups'] = webhook.filterGroups.map((group) =>
      group.map((filter) => {
        const row: Record<string, unknown> = {};
        if (filter.type !== undefined) row['Type'] = filter.type;
        if (filter.pattern !== undefined) row['Pattern'] = filter.pattern;
        if (filter.excludeMatchedPattern !== undefined) {
          row['ExcludeMatchedPattern'] = filter.excludeMatchedPattern;
        }
        return row;
      })
    );
  }
  if (webhook.buildType !== undefined) out['BuildType'] = webhook.buildType;
  const scope = webhook.scopeConfiguration;
  if (scope !== undefined) {
    const row: Record<string, unknown> = {};
    if (scope.name !== undefined) row['Name'] = scope.name;
    if (scope.domain !== undefined) row['Domain'] = scope.domain;
    if (scope.scope !== undefined) row['Scope'] = scope.scope;
    out['ScopeConfiguration'] = row;
  }
  const policy = webhook.pullRequestBuildPolicy;
  if (policy !== undefined) {
    const row: Record<string, unknown> = {};
    if (policy.requiresCommentApproval !== undefined) {
      row['RequiresCommentApproval'] = policy.requiresCommentApproval;
    }
    if (policy.approverRoles !== undefined) row['ApproverRoles'] = policy.approverRoles;
    out['PullRequestBuildPolicy'] = row;
  }
  return out;
}
