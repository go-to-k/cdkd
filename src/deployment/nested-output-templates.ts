import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveAssemblyPath } from '../utils/assembly-path.js';
import {
  isAbsoluteAssetPath,
  listNestedTemplateRows,
  templateIdentity,
} from '../utils/nested-template-cycle.js';
import { getCurrentNestedStackContext } from '../provisioning/nested-stack-context.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { OwnStack } from './nested-output-spelling.js';
import type { ChildTemplateLoader, NestedTemplate } from './masked-property-fingerprints.js';

export function childTemplateLoader(
  nestedTemplates: Readonly<Record<string, string>> | undefined
): ChildTemplateLoader | undefined {
  if (nestedTemplates === undefined) return undefined;
  const read = new Map<string, NestedTemplate | undefined>();
  const loaderOver =
    (index: Readonly<Record<string, string>>): ChildTemplateLoader =>
    (logicalId) => {
      const templatePath: unknown = index[logicalId];
      if (typeof templatePath !== 'string') return undefined;
      const key = path.resolve(templatePath);
      if (read.has(key)) return read.get(key);
      let entry: NestedTemplate | undefined;
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(templatePath, 'utf-8'));
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          entry = {
            template: parsed as CloudFormationTemplate,
            identity: templateIdentity(templatePath),
            childTemplate: loaderOver(childIndex(parsed, templatePath)),
          };
        }
      } catch {
        entry = undefined;
      }
      read.set(key, entry);
      return entry;
    };
  return loaderOver(nestedTemplates);
}

function childIndex(template: unknown, templatePath: string): Record<string, string> {
  const dir = path.dirname(templatePath);
  // Null-prototype: a logical id is a template key.
  const index = Object.create(null) as Record<string, string>;
  for (const { logicalId, assetPath } of listNestedTemplateRows(template)) {
    if (isAbsoluteAssetPath(assetPath)) continue;
    const resolved = resolveAssemblyPath(dir, assetPath);
    if (resolved.contained) index[logicalId] = resolved.path;
  }
  return index;
}

const loaders = new WeakMap<object, ChildTemplateLoader | undefined>();

/** The stack being deployed, its nested templates read when needed and once per deploy. */
export function ownStackOf(
  template: CloudFormationTemplate,
  inherited: OwnStack['inherited'],
  parameters: OwnStack['parameters']
): OwnStack {
  const templates = getCurrentNestedStackContext()?.nestedTemplates;
  if (templates !== undefined && !loaders.has(templates)) {
    loaders.set(templates, childTemplateLoader(templates));
  }
  const loader = templates === undefined ? undefined : loaders.get(templates);
  return {
    template,
    childTemplate: (logicalId) => loader?.(logicalId),
    inherited,
    parameters,
  };
}
