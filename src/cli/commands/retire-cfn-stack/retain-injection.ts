import { CloudFormationClient, GetTemplateCommand } from '@aws-sdk/client-cloudformation';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { uploadCfnTemplate, type CfnUploadS3ClientOpts } from '../../upload-cfn-template.js';
import {
  detectTemplateFormat,
  parseCfnTemplate,
  stringifyCfnTemplate,
  type TemplateFormat,
} from '../../yaml-cfn.js';
import {
  NESTED_STACK_RESOURCE_TYPE,
  type CfnStackResourceTree,
  TEMPLATE_URL_LIMIT,
  type RetireCloudFormationStackOptions,
} from './types.js';

export async function uploadTemplateForUpdateStack(args: {
  bucket: string;
  body: string;
  cfnStackName: string;
  format?: TemplateFormat;
  s3ClientOpts?: RetireCloudFormationStackOptions['s3ClientOpts'];
}): Promise<{ url: string; cleanup: () => Promise<void> }> {
  return uploadCfnTemplate({
    bucket: args.bucket,
    body: args.body,
    stackName: args.cfnStackName,
    ...(args.format && { format: args.format }),
    ...(args.s3ClientOpts && { s3ClientOpts: args.s3ClientOpts }),
  });
}

export function injectRetainPolicies(
  templateBody: string,
  cfnStackName: string
): { body: string; modified: boolean; format: TemplateFormat } {
  const format = detectTemplateFormat(templateBody);
  let parsed: Record<string, unknown>;
  try {
    parsed = parseCfnTemplate(templateBody);
  } catch (err) {
    throw new Error(
      `Template for '${cfnStackName}' is not a valid CloudFormation template. ` +
        `cdkd's --migrate-from-cloudformation flow supports both JSON and YAML templates ` +
        `(YAML via a CFn-aware codec that preserves !Ref / !GetAtt / !Sub shorthand). ` +
        `Cause: ${describeAwsFailure(err).detail}`
    );
  }
  if (
    !('Resources' in parsed) ||
    typeof parsed['Resources'] !== 'object' ||
    parsed['Resources'] === null ||
    Array.isArray(parsed['Resources'])
  ) {
    throw new Error(
      `Template for '${cfnStackName}' has no Resources section — refusing to retire.`
    );
  }

  const modified = injectRetainPoliciesOnParsedResources(
    parsed['Resources'] as Record<string, unknown>
  );
  return { body: stringifyCfnTemplate(parsed, format), modified, format };
}

export function templateContainsNestedStackRows(templateBody: string): boolean {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseCfnTemplate(templateBody);
  } catch {
    return false;
  }
  const resources = parsed['Resources'];
  if (!resources || typeof resources !== 'object' || Array.isArray(resources)) return false;
  for (const resource of Object.values(resources as Record<string, unknown>)) {
    if (!resource || typeof resource !== 'object' || Array.isArray(resource)) continue;
    if ((resource as Record<string, unknown>)['Type'] === NESTED_STACK_RESOURCE_TYPE) {
      return true;
    }
  }
  return false;
}

/**
 * Never put Retain on nested-stack rows: DeleteStack would not cascade and would strand the child
 * stack records.
 */
function injectRetainPoliciesOnParsedResources(resources: Record<string, unknown>): boolean {
  let modified = false;
  for (const [, resource] of Object.entries(resources)) {
    if (!resource || typeof resource !== 'object' || Array.isArray(resource)) continue;
    const r = resource as Record<string, unknown>;
    if (r['Type'] === NESTED_STACK_RESOURCE_TYPE) continue;
    if (r['DeletionPolicy'] !== 'Retain') {
      r['DeletionPolicy'] = 'Retain';
      modified = true;
    }
    if (r['UpdateReplacePolicy'] !== 'Retain') {
      r['UpdateReplacePolicy'] = 'Retain';
      modified = true;
    }
  }
  return modified;
}

export async function injectRetainPoliciesRecursive(
  rootTemplateBody: string,
  rootCfnStackName: string,
  rootTree: CfnStackResourceTree,
  deps: {
    cfnClient: CloudFormationClient;
    stateBucket: string;
    s3ClientOpts?: CfnUploadS3ClientOpts;
  }
): Promise<{
  body: string;
  modified: boolean;
  format: TemplateFormat;
  cleanups: (() => Promise<void>)[];
}> {
  const cleanups: (() => Promise<void>)[] = [];
  try {
    const result = await injectRetainPoliciesRecursiveInternal(
      rootTemplateBody,
      rootCfnStackName,
      rootTree,
      deps,
      cleanups
    );
    return { ...result, cleanups };
  } catch (err) {
    throw new RecursiveRetainInjectionError(
      describeAwsFailure(err).detail,
      cleanups,
      err instanceof Error ? err : undefined
    );
  }
}

export class RecursiveRetainInjectionError extends Error {
  readonly cleanups: (() => Promise<void>)[];
  override readonly cause?: Error;
  constructor(message: string, cleanups: (() => Promise<void>)[], cause?: Error) {
    super(message);
    this.name = 'RecursiveRetainInjectionError';
    this.cleanups = cleanups;
    if (cause) this.cause = cause;
  }
}

async function injectRetainPoliciesRecursiveInternal(
  templateBody: string,
  cfnStackName: string,
  tree: CfnStackResourceTree,
  deps: {
    cfnClient: CloudFormationClient;
    stateBucket: string;
    s3ClientOpts?: CfnUploadS3ClientOpts;
  },
  cleanups: (() => Promise<void>)[]
): Promise<{ body: string; modified: boolean; format: TemplateFormat }> {
  const format = detectTemplateFormat(templateBody);
  let parsed: Record<string, unknown>;
  try {
    parsed = parseCfnTemplate(templateBody);
  } catch (err) {
    throw new Error(
      `Template for '${cfnStackName}' is not a valid CloudFormation template. ` +
        `cdkd's --migrate-from-cloudformation flow supports both JSON and YAML templates ` +
        `(YAML via a CFn-aware codec that preserves !Ref / !GetAtt / !Sub shorthand). ` +
        `Cause: ${describeAwsFailure(err).detail}`
    );
  }
  if (
    !('Resources' in parsed) ||
    typeof parsed['Resources'] !== 'object' ||
    parsed['Resources'] === null ||
    Array.isArray(parsed['Resources'])
  ) {
    throw new Error(
      `Template for '${cfnStackName}' has no Resources section — refusing to retire.`
    );
  }
  const resources = parsed['Resources'] as Record<string, unknown>;
  let modified = false;

  for (const [logicalId, resource] of Object.entries(resources)) {
    if (!resource || typeof resource !== 'object' || Array.isArray(resource)) continue;
    const r = resource as Record<string, unknown>;
    if (r['Type'] !== NESTED_STACK_RESOURCE_TYPE) continue;

    const childNode = tree.nested.get(logicalId);
    if (!childNode) {
      throw new Error(
        `Template for '${cfnStackName}' has nested-stack '${logicalId}' (Type: ` +
          `${NESTED_STACK_RESOURCE_TYPE}) but the CloudFormation resource tree has no ` +
          `matching child entry. AWS may have removed the child since DescribeStackResources ` +
          `ran, or the template was hand-edited mid-flight — re-run ${proseQuoted(cdkdRemedy('cdkd import', '--migrate-from-cloudformation'), '`')} ` +
          `to refresh.`
      );
    }

    const childTpl = await deps.cfnClient.send(
      new GetTemplateCommand({ StackName: childNode.physicalId, TemplateStage: 'Original' })
    );
    if (!childTpl.TemplateBody) {
      throw new Error(
        `GetTemplate returned no body for nested stack '${logicalId}' ` +
          `(physicalId='${childNode.physicalId}', parent='${cfnStackName}').`
      );
    }

    const childResult = await injectRetainPoliciesRecursiveInternal(
      childTpl.TemplateBody,
      childNode.stackName,
      childNode,
      deps,
      cleanups
    );

    if (childResult.modified) {
      if (childResult.body.length > TEMPLATE_URL_LIMIT) {
        throw new Error(
          `Modified nested-stack template for '${logicalId}' is ${childResult.body.length} ` +
            `bytes, exceeds the CloudFormation TemplateURL limit (${TEMPLATE_URL_LIMIT}). ` +
            `cdkd state has not been written; shrink the child template and retry, or ` +
            `retire the stack manually: (1) UpdateStack with Retain policies on the ` +
            `parent and each child, (2) cdkd import, (3) DeleteStack on the parent.`
        );
      }
      const uploaded = await uploadCfnTemplate({
        bucket: deps.stateBucket,
        body: childResult.body,
        stackName: `${cfnStackName}__nested__${logicalId}`,
        format: childResult.format,
        ...(deps.s3ClientOpts && { s3ClientOpts: deps.s3ClientOpts }),
      });
      cleanups.push(uploaded.cleanup);

      const propsRaw = r['Properties'];
      const props =
        propsRaw && typeof propsRaw === 'object' && !Array.isArray(propsRaw)
          ? (propsRaw as Record<string, unknown>)
          : ((r['Properties'] = {}) as Record<string, unknown>);
      props['TemplateURL'] = uploaded.url;
      modified = true;
    }
  }

  if (injectRetainPoliciesOnParsedResources(resources)) {
    modified = true;
  }

  return { body: stringifyCfnTemplate(parsed, format), modified, format };
}
