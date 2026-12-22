/** CDK registers and stages nested-stack assets with the top-level stack, so children inherit both. */

import * as fs from 'node:fs';
import * as path from 'node:path';

import type { StackInfo } from '../synthesis/assembly-reader.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { resolveAssemblyPath } from '../utils/assembly-path.js';
import { safeMsg } from '../utils/display-safe.js';
import { getLogger } from '../utils/logger.js';
import {
  MAX_NESTING_DEPTH,
  isAbsoluteAssetPath,
  listNestedTemplateRows,
} from '../utils/nested-template-cycle.js';
import { nullPrototypeRecord } from '../utils/own-keys.js';

const expanded = new WeakMap<readonly StackInfo[], readonly StackInfo[]>();

export function withNestedStacks(stacks: readonly StackInfo[]): readonly StackInfo[] {
  const cached = expanded.get(stacks);
  if (cached !== undefined) return cached;
  const all: StackInfo[] = [];
  for (const stack of stacks) {
    all.push(stack);
    collectChildren(stack, stack.nestedTemplates, new Set(), 1, all);
  }
  expanded.set(stacks, all);
  return all;
}

function collectChildren(
  parent: StackInfo,
  nestedTemplates: Readonly<Record<string, string>> | undefined,
  ancestors: ReadonlySet<string>,
  depth: number,
  out: StackInfo[]
): void {
  if (nestedTemplates === undefined || depth > MAX_NESTING_DEPTH) return;
  for (const [logicalId, templatePath] of Object.entries(nestedTemplates)) {
    if (ancestors.has(templatePath)) continue;
    const child = readNestedTemplate(templatePath);
    if (child === undefined) continue;
    const childStack: StackInfo = {
      ...parent,
      stackName: `${parent.stackName}~${logicalId}`,
      displayName: `${parent.displayName}/${logicalId}`,
      template: child.template,
      nestedTemplates: child.nestedTemplates,
      messages: [],
    };
    out.push(childStack);
    collectChildren(
      childStack,
      child.nestedTemplates,
      new Set([...ancestors, templatePath]),
      depth + 1,
      out
    );
  }
}

function readNestedTemplate(
  templatePath: string
): { template: CloudFormationTemplate; nestedTemplates: Record<string, string> } | undefined {
  let template: CloudFormationTemplate;
  try {
    template = JSON.parse(fs.readFileSync(templatePath, 'utf-8')) as CloudFormationTemplate;
  } catch (err) {
    getLogger().debug(
      safeMsg`Nested template ${templatePath} not read for local custom resources: ${err instanceof Error ? err.message : String(err)}`
    );
    return undefined;
  }
  if (template === null || typeof template !== 'object') return undefined;
  const dir = path.dirname(templatePath);
  const nestedTemplates = nullPrototypeRecord<string>();
  for (const { logicalId, assetPath } of listNestedTemplateRows(template)) {
    if (isAbsoluteAssetPath(assetPath)) continue;
    const resolved = resolveAssemblyPath(dir, assetPath);
    if (!resolved.contained) continue;
    nestedTemplates[logicalId] = resolved.path;
  }
  return { template, nestedTemplates };
}
