import { existsSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { StackInfo } from '../../synthesis/assembly-reader.js';
import type { TemplateResource } from '../../types/resource.js';
import {
  absoluteAssemblyPathEscape,
  displayAssemblyPath,
  renderAssemblyPathEscape,
  resolveAssemblyPath,
} from '../../utils/assembly-path.js';
import { displayIdent } from '../../utils/display-safe.js';
import { getLogger } from '../../utils/logger.js';
import { plainOrDescribed } from '../../utils/pasteable-command.js';
import { LocalInvokeResolutionError } from './types.js';

export interface AssetCodeResolveOptions {
  manifestDir: string;
  assetPath: string;
  wrapError: (message: string) => Error;
  assetOutdir: string;
  logicalId: string;
}

/**
 * Absolute paths are accepted on purpose (`cdk synth --no-staging` emits them); only escaping
 * relative ones are refused.
 */
export function resolveAssetCodeDirectory(opts: AssetCodeResolveOptions): string {
  const { manifestDir, assetPath, wrapError, assetOutdir, logicalId } = opts;
  if (isAbsolute(assetPath)) {
    const absolute = resolve(assetPath);
    const escape = absoluteAssemblyPathEscape(assetOutdir, absolute);
    if (escape !== undefined) {
      // cdkd-raw-beside-safe: every RENDERED operand is a `displaySafe(...)`
      // or `displayAssemblyPath(...)` call. What the fence reads as a raw
      // neighbour is `escape.escape === 'symlink'`, a DISCRIMINANT comparison
      // choosing between two of this file's literals — it selects text, it
      // does not render a value.
      getLogger().warn(
        `Lambda ${displayIdent(logicalId)} has an absolute ` +
          `Metadata['aws:asset:path'] pointing outside the assembly: ` +
          `${displayAssemblyPath(absolute)}` +
          (escape.escape === 'symlink'
            ? ` (through a symbolic link to ${displayAssemblyPath(escape.realPath)})`
            : '') +
          `. cdkd will bind-mount that directory into the container read-only, where ` +
          `the code in this assembly can read it. This is what ` +
          `cdk synth --no-staging emits, and is expected for it; if you did not ` +
          `synthesize with that flag, treat this assembly as untrusted.`
      );
    }
    return absolute;
  }
  // Contain within the app outdir, not `manifestDir`: cdk.Stage assets are `../asset.<hash>`.
  const resolved = resolveAssemblyPath(manifestDir, assetPath, {
    containWithin: assetOutdir,
  });
  // Naming the bound itself is valid here since the value is a directory; the shared helper's
  // refusal is meant for files.
  if (
    !resolved.contained &&
    resolved.escape === 'lexical' &&
    resolved.path === resolve(assetOutdir)
  ) {
    return resolved.path;
  }
  if (!resolved.contained) {
    // cdkd-raw-beside-safe: `renderAssemblyPathEscape` is a safe RENDERER, not
    // a value — it renders every path through `displayAssemblyPath` and the
    // rest of its text is this file's own literal.
    throw wrapError(
      `Lambda ${displayIdent(logicalId)} has ` +
        `Metadata['aws:asset:path']=${displayAssemblyPath(assetPath)} which ` +
        `${renderAssemblyPathEscape(resolved, assetOutdir, 'mount it')}`
    );
  }
  return resolved.path;
}

/**
 * Fall back to `assetOutdir` before cwd: a cwd base lies outside the bound, so every asset path
 * would be refused.
 */
export function assetPathDirs(stack: Pick<StackInfo, 'assetManifestPath' | 'assetOutdir'>): {
  manifestDir: string;
  assetOutdir: string;
} {
  const manifestDir = stack.assetManifestPath
    ? dirname(stack.assetManifestPath)
    : (stack.assetOutdir ?? process.cwd());
  return { manifestDir, assetOutdir: stack.assetOutdir ?? manifestDir };
}

export function resolveAssetCodePath(
  stack: StackInfo,
  logicalId: string,
  resource: TemplateResource,
  options: { acceptZipFile?: boolean } = {}
): string {
  const meta = resource.Metadata;
  const assetPath = meta?.['aws:asset:path'];
  if (typeof assetPath !== 'string' || assetPath.length === 0) {
    throw new LocalInvokeResolutionError(
      `Lambda ${plainOrDescribed(logicalId, 'logical id')} has no Metadata['aws:asset:path']. ` +
        'cdkd local invoke needs this hint to find the local asset directory. ' +
        "Re-synthesize the app (without `--output '<stale-dir>'`) and retry."
    );
  }

  const { manifestDir, assetOutdir } = assetPathDirs(stack);
  const abs = resolveAssetCodeDirectory({
    manifestDir,
    assetPath,
    wrapError: (message) => new LocalInvokeResolutionError(message),
    assetOutdir,
    logicalId,
  });
  if (
    options.acceptZipFile === true &&
    abs.toLowerCase().endsWith('.zip') &&
    existsSync(abs) &&
    statSync(abs).isFile()
  ) {
    return abs;
  }
  if (!existsSync(abs) || !statSync(abs).isDirectory()) {
    throw new LocalInvokeResolutionError(
      `Lambda ${displayIdent(logicalId)} asset directory ${displayAssemblyPath(abs)} does not exist ` +
        'or is not a directory. Re-synthesize the app and retry.'
    );
  }
  return abs;
}
