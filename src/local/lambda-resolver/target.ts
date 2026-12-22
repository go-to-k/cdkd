import type { StackInfo } from '../../synthesis/assembly-reader.js';
import { withNestedDescendants } from 'cdk-local/internal';
import type { TemplateResource } from '../../types/resource.js';
import { buildCdkPathIndex, resolveCdkPathToLogicalIds } from '../../cli/cdk-path.js';
import {
  describeStack,
  renderAmbiguousTargetStack,
  selectTargetStack,
} from '../../cli/stack-matcher.js';
import { LocalInvokeResolutionError, type ResolvedLambda } from './types.js';
import { extractLambdaProperties } from './properties.js';

export interface ParsedTarget {
  stackPattern: string | null;
  pathOrId: string;
  isPath: boolean;
}

export function parseTarget(target: string): ParsedTarget {
  if (typeof target !== 'string' || target.length === 0) {
    throw new LocalInvokeResolutionError(
      "Empty target. Pass a CDK display path (e.g. 'MyStack/MyApi/Handler') or stack-qualified logical ID (e.g. 'MyStack:MyApiHandler1234ABCD')."
    );
  }

  const colonIdx = target.indexOf(':');
  const slashIdx = target.indexOf('/');
  if (colonIdx > 0 && (slashIdx === -1 || colonIdx < slashIdx)) {
    const stackPattern = target.substring(0, colonIdx);
    const pathOrId = target.substring(colonIdx + 1);
    if (pathOrId.length === 0) {
      throw new LocalInvokeResolutionError(`Target '${target}' has no logical ID after ':'.`);
    }
    return { stackPattern, pathOrId, isPath: pathOrId.includes('/') };
  }

  if (slashIdx > 0) {
    return { stackPattern: target.substring(0, slashIdx), pathOrId: target, isPath: true };
  }

  return { stackPattern: null, pathOrId: target, isPath: false };
}

export function resolveLambdaTarget(target: string, stacks: StackInfo[]): ResolvedLambda {
  if (stacks.length === 0) {
    throw new LocalInvokeResolutionError('No stacks found in the synthesized assembly.');
  }

  const parsed = parseTarget(target);
  const stack = pickStack(parsed, stacks, target);

  const template = stack.template;
  const resources = template.Resources ?? {};
  const listed = resourcesWithNestedStacks(stack, stacks);

  let match: { logicalId: string; resource: TemplateResource } | undefined;

  if (parsed.isPath) {
    const index = buildCdkPathIndex(template);
    const resolvedPaths = resolveCdkPathToLogicalIds(parsed.pathOrId, index);

    const lambdaMatches = resolvedPaths.filter(
      ({ logicalId }) => resources[logicalId]?.Type === 'AWS::Lambda::Function'
    );

    if (lambdaMatches.length === 0) {
      throw notFoundError(target, stack, listed);
    }
    if (lambdaMatches.length > 1) {
      throw new LocalInvokeResolutionError(
        `Target '${target}' matches ${lambdaMatches.length} Lambda functions in ${stack.stackName}: ` +
          lambdaMatches.map((m) => m.logicalId).join(', ') +
          '. Refine the path or use the stack:LogicalId form.'
      );
    }
    const m = lambdaMatches[0]!;
    match = { logicalId: m.logicalId, resource: resources[m.logicalId]! };
  } else {
    const resource = resources[parsed.pathOrId];
    if (!resource) {
      throw notFoundError(target, stack, listed);
    }
    match = { logicalId: parsed.pathOrId, resource };
  }

  const { logicalId, resource } = match;

  if (resource.Type !== 'AWS::Lambda::Function') {
    if (resource.Type.startsWith('Custom::')) {
      throw new LocalInvokeResolutionError(
        `Resource '${logicalId}' in ${stack.stackName} is a Custom Resource (${resource.Type}), not a Lambda function. ` +
          `Custom Resources are invoked by the deploy framework, not by users. ` +
          `If you want to test the underlying handler, target the ServiceToken Lambda directly.`
      );
    }
    throw new LocalInvokeResolutionError(
      `Resource '${logicalId}' in ${stack.stackName} is ${resource.Type}, not a Lambda function. ` +
        `cdkd local invoke only works on AWS::Lambda::Function resources in v1.`
    );
  }

  return extractLambdaProperties(stack, logicalId, resource, resources);
}

function pickStack(parsed: ParsedTarget, stacks: StackInfo[], target: string): StackInfo {
  // A path target's stack is the longest display-path prefix, not the first segment (a Stage id
  // for Stage stacks).
  const selection = selectTargetStack(parsed, target, stacks);
  switch (selection.kind) {
    case 'found':
      return selection.stack;
    case 'no-prefix':
      throw new LocalInvokeResolutionError(
        `Multiple stacks in app, target '${parsed.pathOrId}' is missing a stack prefix. ` +
          `Use 'StackName:${parsed.pathOrId}' or 'StackName/...' (path form). ` +
          `Available stacks: ${stacks.map(describeStack).join(', ')}.`
      );
    case 'not-found':
      throw new LocalInvokeResolutionError(
        `Stack '${selection.pattern}' not found. ` +
          `Available stacks: ${stacks.map(describeStack).join(', ')}.`
      );
    case 'ambiguous':
      throw new LocalInvokeResolutionError(
        renderAmbiguousTargetStack(selection.pattern, selection.matched)
      );
  }
}

function notFoundError(
  target: string,
  stack: StackInfo,
  resources: Record<string, TemplateResource>
): LocalInvokeResolutionError {
  const lambdas: { displayPath: string; logicalId: string }[] = [];
  for (const [logicalId, resource] of Object.entries(resources)) {
    if (resource.Type !== 'AWS::Lambda::Function') continue;
    const meta = resource.Metadata;
    const cdkPath = typeof meta?.['aws:cdk:path'] === 'string' ? meta['aws:cdk:path'] : '';
    lambdas.push({ displayPath: cdkPath || logicalId, logicalId });
  }

  let msg = `target '${target}' did not match any Lambda function in ${stack.stackName}.\n\n`;
  if (lambdas.length === 0) {
    msg += `Stack ${stack.stackName} has no Lambda functions.`;
  } else {
    const width = Math.max(...lambdas.map((l) => l.displayPath.length));
    msg += `Available Lambda functions in ${stack.stackName}:\n`;
    for (const l of lambdas) {
      msg += `  ${l.displayPath.padEnd(width)}  (${l.logicalId})\n`;
    }
  }
  return new LocalInvokeResolutionError(msg.trimEnd());
}

function resourcesWithNestedStacks(
  stack: StackInfo,
  stacks: StackInfo[]
): Record<string, TemplateResource> {
  const merged: Record<string, TemplateResource> = Object.create(null) as Record<
    string,
    TemplateResource
  >;
  const descendants = withNestedDescendants([stack], stacks);
  const owners = new Map<string, StackInfo[]>();
  for (const s of descendants) {
    for (const logicalId of Object.keys(s.template.Resources ?? {})) {
      const list = owners.get(logicalId);
      if (list) list.push(s);
      else owners.set(logicalId, [s]);
    }
  }
  for (const s of descendants) {
    for (const [logicalId, resource] of Object.entries(s.template.Resources ?? {})) {
      const shared = owners.get(logicalId)!;
      const bare = s === stack || shared.length === 1;
      merged[bare ? logicalId : `${s.stackName}:${logicalId}`] = resource;
    }
  }
  return merged;
}
