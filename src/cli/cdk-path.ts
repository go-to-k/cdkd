import type { CloudFormationTemplate, TemplateResource } from '../types/resource.js';

export function readCdkPath(resource: TemplateResource): string {
  const meta = resource.Metadata;
  if (!meta) return '';
  const v = (meta as { 'aws:cdk:path'?: unknown })['aws:cdk:path'];
  return typeof v === 'string' ? v : '';
}

export function readCdkPathOrUndefined(resource: TemplateResource): string | undefined {
  const path = readCdkPath(resource);
  return path === '' ? undefined : path;
}

export function buildCdkPathIndex(template: CloudFormationTemplate): Map<string, string> {
  const index = new Map<string, string>();
  for (const [logicalId, resource] of Object.entries(template.Resources)) {
    if (resource.Type === 'AWS::CDK::Metadata') continue;
    const path = readCdkPath(resource);
    if (path) index.set(path, logicalId);
  }
  return index;
}

/** The trailing slash keeps `MyStack/MyBucket` from matching `MyStack/MyBucketBackup`. */
export function resolveCdkPathToLogicalIds(
  input: string,
  index: Map<string, string>
): { logicalId: string; cdkPath: string }[] {
  const seen = new Map<string, string>();
  const prefix = `${input}/`;
  for (const [path, logicalId] of index) {
    if (path === input || path.startsWith(prefix)) {
      if (!seen.has(logicalId)) seen.set(logicalId, path);
    }
  }
  return [...seen.entries()].map(([logicalId, cdkPath]) => ({ logicalId, cdkPath }));
}

export interface ConstructPathStack {
  stackName: string;
  displayName?: string;
}

/** Longest prefix wins (Stages nest); on a tie `displayName` beats `stackName`. */
export function stackForConstructPath<T extends ConstructPathStack>(
  path: string,
  stacks: readonly T[]
): T | undefined {
  let best: T | undefined;
  let bestRank = -1;
  for (const s of stacks) {
    const names: Array<[string | undefined, number]> = [
      [s.displayName, 1],
      [s.stackName, 0],
    ];
    for (const [name, preference] of names) {
      if (typeof name !== 'string' || name.length === 0) continue;
      if (!path.startsWith(`${name}/`)) continue;
      const rank = name.length * 2 + preference;
      if (rank > bestRank) {
        best = s;
        bestRank = rank;
      }
    }
  }
  return best;
}

/** `pathOrId === target` means path form; a `Stack:LogicalId` target must use the stack it names. */
export function stackForPathFormTarget<T extends ConstructPathStack>(
  parsed: { isPath: boolean; pathOrId: string },
  target: string,
  stacks: readonly T[]
): T | undefined {
  if (!parsed.isPath || parsed.pathOrId !== target) return undefined;
  return stackForConstructPath(parsed.pathOrId, stacks);
}
