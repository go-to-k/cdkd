import type { RegistryCredential, SourceAuth, Webhook } from '@aws-sdk/client-codebuild';
import { readUnlessReported } from '../../reported-mode.js';

/**
 * `BatchGetProjects` members the read once left out and drift declared
 * unreadable (go-to-k/cdkd#8510), in the CloudFormation shape. Measured on
 * throwaway projects (us-east-1, 2026-12-17): each comes back as it was sent.
 */

/**
 * A source's `auth` as CloudFormation's `Source.Auth`. `resource` is echoed
 * verbatim: a CodeStar / CodeConnections connection ARN, or the Secrets
 * Manager secret ARN (`CreateProject` refuses a secret NAME here). An `OAUTH`
 * auth uses the account's stored credential; its read was not measured (it
 * needs an account-level OAuth connection), so its `resource`, which is no
 * ARN, is never read into the bag (nor stored in an observed baseline), and
 * drift compares its `Type` only (`withoutOAuthResource` strips a template's).
 */
export function cfnSourceAuth(auth: SourceAuth | undefined): Record<string, unknown> | undefined {
  if (auth === undefined) return undefined;
  const out: Record<string, unknown> = {};
  if (auth.type !== undefined) out['Type'] = auth.type;
  if (auth.resource !== undefined && readUnlessReported(auth.type, 'OAUTH')) {
    out['Resource'] = auth.resource;
  }
  return out;
}

/**
 * `environment.registryCredential` as `Environment.RegistryCredential`. The
 * credential is the secret's ARN or NAME, read back exactly as sent (measured
 * both), never the secret's value.
 */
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

/**
 * `project.webhook` as CloudFormation's `Triggers`; `{ Webhook: false }` when
 * the project has none, which is what `Webhook: false` deploys and lets an
 * out-of-band webhook show against a baseline that recorded none.
 *
 * Members only from CloudFormation's `ProjectTriggers`: the answer's
 * `payloadUrl`, `url`, `status` and `manualCreation` are not configuration,
 * and `BatchGetProjects` returns no `secret` (measured; only `CreateWebhook`'s
 * own answer carries one). As measured, `CreateWebhook` fills
 * `excludeMatchedPattern: false` on every filter and a
 * `pullRequestBuildPolicy` of `ALL_PULL_REQUESTS` with the write, maintain and
 * admin roles, and leaves `buildType` and `filterGroups` out when none is
 * sent; `UpdateWebhook` with `filterGroups: []` reads back `[]`.
 * `canonicalizeTriggers` (drift.ts) folds the defaults that mean the same.
 */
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
