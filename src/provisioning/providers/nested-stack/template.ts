import * as fs from 'node:fs';
import * as path from 'node:path';
import type { NestedStackProvider } from '../nested-stack-provider.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { NestedStackProviderContext } from '../../nested-stack-context.js';
import {
  rewriteTemplateAssetReferences,
  type AssetRedirectMap,
} from '../../../assets/asset-redirect.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { displayIdent } from '../../../utils/display-safe.js';
import {
  describeFileReadFailure,
  displayAssemblyPath,
  renderAssemblyPathEscape,
  resolveAssemblyPath,
} from '../../../utils/assembly-path.js';
import {
  findNestedTemplateTreeDefect,
  isAbsoluteAssetPath,
  listNestedTemplateRows,
  renderNestedTemplateTreeDefect,
} from '../../../utils/nested-template-cycle.js';

export function isAbsoluteCrossPlatform(p: string): boolean {
  return isAbsoluteAssetPath(p);
}

export function refuseMalformedNestedTemplateTree(
  this: NestedStackProvider,
  ctx: NestedStackProviderContext,
  logicalId: string,
  childTemplatePath: string
): void {
  const defect = findNestedTemplateTreeDefect({ [logicalId]: childTemplatePath });
  if (!defect) return;
  throw markNonRetryable(
    new Error(
      `NestedStackProvider: ${renderNestedTemplateTreeDefect(
        defect,
        ctx.parentStackName,
        'deploy any level of it'
      )}`
    )
  );
}

export function extractParameters(
  this: NestedStackProvider,
  properties: Record<string, unknown>
): Record<string, string> {
  const params = properties['Parameters'];
  if (!params || typeof params !== 'object' || Array.isArray(params)) return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(params as Record<string, unknown>)) {
    // Arrays come from list-typed Refs and are comma-joined as CloudFormation does; check each
    // element so intrinsics never stringify.
    if (typeof v === 'string') {
      result[k] = v;
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      result[k] = String(v);
    } else if (Array.isArray(v)) {
      const badIndex = v.findIndex(
        (e) => typeof e !== 'string' && typeof e !== 'number' && typeof e !== 'boolean'
      );
      if (badIndex !== -1) this.refuseNonScalarParameter(k, v[badIndex], ` element [${badIndex}]`);
      result[k] = v.map((e) => String(e)).join(',');
    } else {
      this.refuseNonScalarParameter(k, v, '');
    }
  }
  return result;
}

export function refuseNonScalarParameter(
  this: NestedStackProvider,
  k: string,
  offender: unknown,
  where: string
): never {
  throw markNonRetryable(
    new Error(
      `NestedStackProvider: child Parameter ${displayIdent(k)}${where} resolved to a non-scalar value ` +
        `(type=${offender === null ? 'null' : typeof offender}). Parameters must be scalars ` +
        `(string / number / boolean), or an ARRAY of them from a list-typed parameter, by ` +
        `the time they reach the provider — an unresolved intrinsic here means ` +
        `IntrinsicFunctionResolver upstream did not handle the value, which ` +
        `is a bug. Surface the unresolved input rather than silently coercing to ` +
        `'[object Object]'.`
    )
  );
}

/**
 * Index grandchild templates BEFORE the asset rewrite, which can alter aws:asset:path and bypass
 * the tree validation.
 */
export function readChildTemplate(
  this: NestedStackProvider,
  templatePath: string,
  assetRedirect?: AssetRedirectMap
): { template: CloudFormationTemplate; grandchildTemplates: Record<string, string> } {
  let raw: string;
  try {
    raw = fs.readFileSync(templatePath, 'utf-8');
  } catch (err) {
    throw new Error(
      `Failed to read nested template at ${displayAssemblyPath(templatePath)}: ${describeFileReadFailure(err, templatePath)}`
    );
  }
  let template: CloudFormationTemplate;
  try {
    template = JSON.parse(raw) as CloudFormationTemplate;
  } catch (err) {
    throw markNonRetryable(
      new Error(
        `Failed to parse nested template at ${displayAssemblyPath(templatePath)}: ${describeFileReadFailure(err, templatePath)}`
      )
    );
  }
  const grandchildTemplates = this.indexGrandchildTemplates(template, templatePath);
  if (assetRedirect) {
    const n = rewriteTemplateAssetReferences(template, assetRedirect);
    if (n > 0) {
      this.logger.debug(
        `Rewrote ${n} asset reference(s) to cdkd asset storage in nested template ${displayAssemblyPath(templatePath)}`
      );
    }
  }
  return { template, grandchildTemplates };
}

export function indexGrandchildTemplates(
  this: NestedStackProvider,
  childTemplate: CloudFormationTemplate,
  childTemplatePath: string
): Record<string, string> {
  const dir = path.dirname(childTemplatePath);
  // Null prototype: a logical id such as __proto__ would otherwise be lost.
  const result = Object.create(null) as Record<string, string>;
  // Must follow exactly the rows the pre-deploy tree validation walks, hence the shared
  // listNestedTemplateRows.
  for (const { logicalId: grandLogicalId, assetPath } of listNestedTemplateRows(childTemplate)) {
    if (isAbsoluteCrossPlatform(assetPath)) {
      throw markNonRetryable(
        new Error(
          `NestedStackProvider: nested-stack ${displayIdent(grandLogicalId)} has ` +
            `Metadata['aws:asset:path']=${displayAssemblyPath(assetPath)} which is absolute. ` +
            `CDK emits relative asset paths for nested templates; an absolute path ` +
            `indicates the synth output was hand-modified or generated by a non-CDK ` +
            `toolchain. Refusing to load.`
        )
      );
    }
    const resolved = resolveAssemblyPath(dir, assetPath);
    if (!resolved.contained) {
      throw markNonRetryable(
        new Error(
          `NestedStackProvider: nested-stack ${displayIdent(grandLogicalId)} has ` +
            `Metadata['aws:asset:path']=${displayAssemblyPath(assetPath)} which ` +
            `${renderAssemblyPathEscape(resolved, dir)}`
        )
      );
    }
    result[grandLogicalId] = resolved.path;
  }
  return result;
}
