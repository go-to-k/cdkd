import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  isTemplateCdkdDeploysItself,
  parseAssetManifestBody,
  resolveFileAssetSourcePath,
} from '../assets/asset-manifest-loader.js';
import { defineOwnKey } from '../utils/own-keys.js';
import type { AssetManifest, FileAssetSource } from '../types/assets.js';
import type { StackInfo } from './assembly-reader.js';

const INCLUDE = 'AWS::Include';

/** Returns the local source of the file asset an `s3://` location names, or undefined. */
export type IncludeAssetLookup = (location: string) => string | undefined;

type AssetOwner = Pick<StackInfo, 'assetManifestPath' | 'assetOutdir'>;

/**
 * Macros are expanded before assets are published, so a snippet that is itself a file asset of the
 * app has to be read from the cloud assembly. Another stack may own the asset: `stacks` is searched
 * in order.
 */
export function includeAssetLookup(stacks: Iterable<AssetOwner>): IncludeAssetLookup {
  const lookups = [...stacks].map(stackAssetLookup);
  return (location) => {
    for (const lookup of lookups) {
      const sourcePath = lookup(location);
      if (sourcePath !== undefined) return sourcePath;
    }
    return undefined;
  };
}

function stackAssetLookup(stack: AssetOwner): IncludeAssetLookup {
  const manifestPath = stack.assetManifestPath;
  if (manifestPath === undefined || !existsSync(manifestPath)) return () => undefined;
  let manifest: AssetManifest | undefined;
  return (location) => {
    manifest ??= parseAssetManifestBody(readFileSync(manifestPath, 'utf-8'), manifestPath);
    for (const asset of Object.values(manifest.files ?? {})) {
      const named = Object.values(asset.destinations).some(
        (d) => `s3://${d.bucketName}/${d.objectKey}` === location
      );
      // An `executable` source has no path.
      const { path, packaging } = asset.source as Partial<FileAssetSource>;
      if (!named || path === undefined || packaging === 'zip') continue;
      if (isTemplateCdkdDeploysItself(path, manifestPath)) continue;
      const manifestDir = dirname(manifestPath);
      return resolveFileAssetSourcePath(manifestDir, asset, {
        assetOutdir: stack.assetOutdir ?? manifestDir,
        sink: 'upload it for macro expansion',
      });
    }
    return undefined;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The text with its pseudo parameters written `${AWS::X}`, as the asset manifest writes them. */
function locationText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!isRecord(value) || Object.keys(value).length !== 1) return undefined;
  const sub = value['Fn::Sub'];
  if (typeof sub === 'string') return sub;
  if (Array.isArray(sub) && typeof sub[0] === 'string' && isRecord(sub[1])) {
    const variables = sub[1];
    let known = true;
    const text = sub[0].replace(/\$\{([^!}][^}]*)\}/g, (whole, name: string) => {
      if (!Object.hasOwn(variables, name)) return whole;
      const part = locationText(variables[name]);
      if (part === undefined) known = false;
      return part ?? whole;
    });
    return known ? text : undefined;
  }
  if (typeof value['Ref'] === 'string') return '${' + value['Ref'] + '}';
  const join = value['Fn::Join'];
  if (!Array.isArray(join) || typeof join[0] !== 'string' || !Array.isArray(join[1])) {
    return undefined;
  }
  const parts = (join[1] as unknown[]).map(locationText);
  return parts.includes(undefined) ? undefined : parts.join(join[0]);
}

/**
 * A copy of `template` whose `AWS::Include` locations naming a local file asset point at what
 * `stage` returns; `undefined` keeps the location. The input is returned as is when none changed.
 */
export async function stageIncludeSnippets(
  template: unknown,
  lookup: IncludeAssetLookup,
  stage: (sourcePath: string) => Promise<string | undefined>
): Promise<unknown> {
  if (!isRecord(template)) return template;
  const staged = new Map<string, string | undefined>();

  const restage = async (transform: unknown): Promise<unknown> => {
    if (!isRecord(transform) || transform['Name'] !== INCLUDE) return transform;
    const parameters = transform['Parameters'];
    if (!isRecord(parameters)) return transform;
    const location = locationText(parameters['Location']);
    const sourcePath = location === undefined ? undefined : lookup(location);
    if (sourcePath === undefined) return transform;
    if (!staged.has(sourcePath)) staged.set(sourcePath, await stage(sourcePath));
    const target = staged.get(sourcePath);
    if (target === undefined) return transform;
    return { ...transform, Parameters: { ...parameters, Location: target } };
  };

  const walk = async (node: unknown): Promise<unknown> => {
    if (Array.isArray(node)) {
      const items: unknown[] = [];
      for (const item of node) items.push(await walk(item));
      return items;
    }
    if (!isRecord(node)) return node;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      const next = key === 'Fn::Transform' ? await restage(value) : await walk(value);
      defineOwnKey(out, key, next);
    }
    return out;
  };

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(template)) {
    let next: unknown;
    if (key === 'Transform') {
      if (Array.isArray(value)) {
        const entries: unknown[] = [];
        for (const entry of value) entries.push(await restage(entry));
        next = entries;
      } else {
        next = await restage(value);
      }
    } else {
      next = await walk(value);
    }
    defineOwnKey(out, key, next);
  }
  return [...staged.values()].some((target) => target !== undefined) ? out : template;
}
