import * as fs from 'node:fs';
import * as path from 'node:path';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { resolveAssemblyPath } from '../../utils/assembly-path.js';
import { displayIdent, displayStackName } from '../../utils/display-safe.js';
import { SynthesisError } from '../../utils/error-handler.js';
import {
  findNestedTemplateTreeDefect,
  renderNestedTemplateTreeDefect,
} from '../../utils/nested-template-cycle.js';

export interface NestedTemplatePreflightStack {
  stackName: string;
  nestedTemplates?: Readonly<Record<string, string>> | undefined;
}

/**
 * `markNonRetryable`: the template-controlled message must not reach the substring-matching retry
 * classifier.
 */
export function refuseMalformedNestedTemplateTrees(
  stacks: readonly NestedTemplatePreflightStack[]
): void {
  for (const stack of stacks) {
    if (!stack.nestedTemplates) continue;
    const defect = findNestedTemplateTreeDefect(stack.nestedTemplates);
    if (!defect) continue;
    throw markNonRetryable(
      new SynthesisError(
        renderNestedTemplateTreeDefect(
          defect,
          stack.stackName,
          'start the deploy; nothing has been published or provisioned'
        )
      )
    );
  }
}

export interface RemoteNestedStackPreflightStack extends NestedTemplatePreflightStack {
  template: unknown;
}

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';
const HOSTED_ROTATION_SUFFIX = 'HostedRotationLambda';
const MAX_RENDERED_OWNER_IDS = 8;

function resourceEntries(template: unknown): Array<[string, Record<string, unknown>]> {
  if (template === null || typeof template !== 'object') return [];
  const resources = (template as { Resources?: unknown }).Resources;
  if (resources === null || typeof resources !== 'object') return [];
  const out: Array<[string, Record<string, unknown>]> = [];
  for (const [id, row] of Object.entries(resources)) {
    if (row !== null && typeof row === 'object') out.push([id, row as Record<string, unknown>]);
  }
  return out;
}

function readTemplateFile(templatePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(templatePath, 'utf-8'));
  } catch {
    return undefined;
  }
}

function renderOwner(stackName: string, ancestorIds: readonly string[]): string {
  if (ancestorIds.length <= MAX_RENDERED_OWNER_IDS) {
    return displayStackName([stackName, ...ancestorIds].join('~'));
  }
  const keep = MAX_RENDERED_OWNER_IDS / 2;
  const head = displayStackName([stackName, ...ancestorIds.slice(0, keep)].join('~'));
  const tail = displayStackName(ancestorIds.slice(-keep).join('~'));
  return `${head}~...${ancestorIds.length - 2 * keep} more...~${tail}`;
}

function hostedRotationScheduleId(
  logicalId: string,
  rows: ReadonlyMap<string, Record<string, unknown>>
): string | undefined {
  if (!logicalId.endsWith(HOSTED_ROTATION_SUFFIX)) return undefined;
  const scheduleId = logicalId.slice(0, -HOSTED_ROTATION_SUFFIX.length);
  return rows.get(scheduleId)?.['Type'] === 'AWS::SecretsManager::RotationSchedule'
    ? scheduleId
    : undefined;
}

/**
 * Run after macro expansion (HostedRotation rows appear only then). Conditional rows are left to
 * the provider.
 */
export function refuseRemoteNestedStackRows(
  stacks: readonly RemoteNestedStackPreflightStack[],
  onConditionalRow?: (message: string) => void
): void {
  for (const stack of stacks) {
    const visited = new Set<string>();
    const check = (
      template: unknown,
      templateDir: string | undefined,
      ancestorIds: readonly string[]
    ): void => {
      const entries = resourceEntries(template);
      const rows = new Map(entries);
      for (const [logicalId, row] of entries) {
        if (row['Type'] !== NESTED_STACK_TYPE) continue;
        let childPath: string | undefined;
        if (templateDir === undefined) {
          const index = stack.nestedTemplates;
          const entry =
            index && Object.prototype.hasOwnProperty.call(index, logicalId)
              ? index[logicalId]
              : undefined;
          childPath = typeof entry === 'string' && entry.length > 0 ? entry : undefined;
        } else {
          const meta = row['Metadata'] as Record<string, unknown> | null | undefined;
          const assetPath = meta?.['aws:asset:path'];
          if (typeof assetPath === 'string' && assetPath.length > 0) {
            const resolved = resolveAssemblyPath(templateDir, assetPath);
            if (!resolved.contained) continue;
            childPath = resolved.path;
          }
        }
        if (row['Condition'] !== undefined) {
          // Not marked visited, so a later unconditional row still walks it.
          if (childPath === undefined) {
            onConditionalRow?.(conditionalRowNote(stack.stackName, ancestorIds, logicalId));
          }
          continue;
        }
        if (childPath !== undefined) {
          const key = path.resolve(childPath);
          if (visited.has(key)) continue;
          visited.add(key);
          check(readTemplateFile(childPath), path.dirname(childPath), [...ancestorIds, logicalId]);
          continue;
        }
        throw markNonRetryable(
          new SynthesisError(renderRemoteNestedStack(stack.stackName, ancestorIds, logicalId, rows))
        );
      }
    };
    check(stack.template, undefined, []);
  }
}

function renderRemoteNestedStack(
  stackName: string,
  ancestorIds: readonly string[],
  logicalId: string,
  rows: ReadonlyMap<string, Record<string, unknown>>
): string {
  const where =
    ancestorIds.length === 0
      ? `stack ${displayStackName(stackName)}`
      : `nested stack ${renderOwner(stackName, ancestorIds)} (under stack ${displayStackName(stackName)})`;
  const base =
    `${NESTED_STACK_TYPE} ${displayIdent(logicalId)} in ${where} has no template in the cloud ` +
    `assembly (no Metadata['aws:asset:path']), and cdkd deploys a nested stack only from the ` +
    `template file that metadata names.`;
  const scheduleId = hostedRotationScheduleId(logicalId, rows);
  const remedy =
    scheduleId !== undefined
      ? ` It is the nested stack the AWS::SecretsManager-2024-09-16 transform generates for the ` +
        `hosted rotation of AWS::SecretsManager::RotationSchedule ${displayIdent(scheduleId)} ` +
        `(a CDK HostedRotation.*), whose TemplateURL is a remote template. A nested stack with a ` +
        `remote TemplateURL is not supported. To deploy this stack with cdkd, rotate the secret ` +
        `with a function the app owns instead (addRotationSchedule's rotationLambda), or deploy ` +
        `it with the AWS CDK CLI.`
      : ` If it is a cdk.NestedStack synthesized with asset metadata disabled (the context ` +
        `aws:cdk:enable-asset-metadata set to false, or an assembly from cdk synth ` +
        `--no-asset-metadata), re-enable asset metadata and deploy again. If its TemplateURL is ` +
        `a remote template, that is not supported: deploy this stack with the AWS CDK CLI.`;
  return `${base}${remedy} Refusing to start the deploy; nothing has been published or provisioned.`;
}

function conditionalRowNote(
  stackName: string,
  ancestorIds: readonly string[],
  logicalId: string
): string {
  const where =
    ancestorIds.length === 0
      ? `stack ${displayStackName(stackName)}`
      : `nested stack ${renderOwner(stackName, ancestorIds)}`;
  return (
    `${NESTED_STACK_TYPE} ${displayIdent(logicalId)} in ${where} has no local template and a ` +
    `Condition; left to the deploy; a real deploy refuses it if the condition is true.`
  );
}
