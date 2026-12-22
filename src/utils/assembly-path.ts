import * as fs from 'node:fs';
import * as path from 'node:path';
import { describeAwsFailure } from './aws-failure-text.js';
import { displaySafe } from './display-safe.js';

export type ResolvedAssemblyPath =
  | {
      readonly contained: true;
      readonly path: string;
    }
  | {
      readonly contained: false;
      readonly escape: 'lexical';
      readonly path: string;
    }
  | {
      readonly contained: false;
      readonly escape: 'symlink';
      readonly path: string;
      readonly realPath: string;
    };

function isInside(base: string, candidate: string): boolean {
  const rel = path.relative(base, candidate);
  if (rel === '' || rel === '..') return false;
  if (rel.startsWith(`..${path.sep}`)) return false;
  return !path.isAbsolute(rel);
}

/**
 * Keep .native: the JS realpathSync folds `..` lexically (can report escapes as contained) and can
 * spin on macOS.
 */
function tryRealpath(p: string): string | undefined {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return undefined;
  }
}

function tryReadlink(p: string): string | undefined {
  try {
    return fs.readlinkSync(p);
  } catch {
    return undefined;
  }
}

const MAX_LINK_HOPS = 40;

const MAX_PATH_COMPONENTS = 1000;

/**
 * Follows dangling links, which writes follow. Inexact for unresolved paths: writes into a
 * pre-existing dir also need lstat.
 */
function resolveThroughLinks(target: string, hops = 0, climbs = 0): string | undefined {
  const direct = tryRealpath(target);
  if (direct !== undefined) return direct;
  if (hops >= MAX_LINK_HOPS) return undefined;
  if (climbs >= MAX_PATH_COMPONENTS) return undefined;

  const parent = path.dirname(target);
  if (parent === target) return undefined;

  // Climbing does not count as a hop: `hops` bounds only the link chain.
  const realParent = resolveThroughLinks(parent, hops, climbs + 1);
  if (realParent === undefined) return undefined;

  const link = tryReadlink(target);
  if (link === undefined) {
    return path.join(realParent, path.basename(target));
  }
  // Resolve against realParent, not dirname(target): a leading `..` in the link folds from the
  // link's real directory.
  return resolveThroughLinks(path.resolve(realParent, link), hops + 1, climbs);
}

export function resolveAssemblyPath(
  dir: string,
  candidate: string,
  options?: {
    /**
     * Widens only the containment root. Never pass an assembly-supplied value or a parent of the
     * assembly root.
     */
    containWithin?: string;
  }
): ResolvedAssemblyPath {
  const base = path.resolve(dir);
  const bound = options?.containWithin === undefined ? base : path.resolve(options.containWithin);
  const joined = path.resolve(path.join(base, candidate));

  if (!isInside(bound, joined)) {
    return { contained: false, escape: 'lexical', path: joined };
  }

  const realBase = resolveThroughLinks(bound);
  if (realBase !== undefined) {
    const realTarget = resolveThroughLinks(joined);
    if (realTarget !== undefined && !isInside(realBase, realTarget)) {
      return { contained: false, escape: 'symlink', path: joined, realPath: realTarget };
    }
  }

  return { contained: true, path: joined };
}

export function absoluteAssemblyPathEscape(
  bound: string,
  absolutePath: string
): Extract<ResolvedAssemblyPath, { contained: false }> | undefined {
  const resolvedBound = path.resolve(bound);
  const target = path.resolve(absolutePath);
  const realBound = resolveThroughLinks(resolvedBound);
  const realTarget = resolveThroughLinks(target);

  if (!isInside(resolvedBound, target) && target !== resolvedBound) {
    // Exonerate two spellings of one directory (macOS /var vs /private/var) before reporting a
    // lexical escape.
    if (
      realBound === undefined ||
      realTarget === undefined ||
      (!isInside(realBound, realTarget) && realTarget !== realBound)
    ) {
      return { contained: false, escape: 'lexical', path: target };
    }
    return undefined;
  }

  if (realBound !== undefined) {
    if (realTarget !== undefined && !isInside(realBound, realTarget) && realTarget !== realBound) {
      return { contained: false, escape: 'symlink', path: target, realPath: realTarget };
    }
  }
  return undefined;
}

export function namesTheSameDirectory(bound: string, candidate: string): boolean {
  const resolvedBound = path.resolve(bound);
  const target = path.resolve(candidate);
  if (target === resolvedBound) return true;

  const realBound = resolveThroughLinks(resolvedBound);
  const realTarget = resolveThroughLinks(target);
  return realBound !== undefined && realTarget !== undefined && realBound === realTarget;
}

export function assemblyPathEscape(
  base: string,
  bound: string,
  candidate: string
): Extract<ResolvedAssemblyPath, { contained: false }> | undefined {
  if (path.isAbsolute(candidate)) {
    return absoluteAssemblyPathEscape(bound, candidate);
  }
  const resolved = resolveAssemblyPath(base, candidate, { containWithin: bound });
  if (resolved.contained || namesTheSameDirectory(bound, resolved.path)) return undefined;
  return resolved;
}

const VISIBLE_LETTER = new RegExp(
  String.raw`^(?![\p{Default_Ignorable_Code_Point}\u02b0-\u02ff\u0374\u0559\u07f4\u07f5\ua78b\ua78c\uff9e\uff9f])[\p{L}\p{N}]$`,
  'u'
);

/**
 * A combining mark counts as visible only directly after a visible letter or another counted mark;
 * elsewhere it can look like a quote.
 */
const COMBINING_MARK = /^\p{M}$/u;

/** Draws as nothing, and some are combining marks: test before the mark rule. */
const DEFAULT_IGNORABLE = /^\p{Default_Ignorable_Code_Point}$/u;

const BARE_PUNCTUATION = /^[/\\._~+@:=-]$/;

/** Allowlist, one char at a time: a `^(...)+$` over the whole value can backtrack exponentially. */
function classify(chars: readonly string[]): Array<'bare' | 'shown' | 'escaped'> {
  let afterLetter = false;
  return chars.map((ch) => {
    if (DEFAULT_IGNORABLE.test(ch)) {
      afterLetter = false;
      return 'escaped';
    }
    if (COMBINING_MARK.test(ch)) return afterLetter ? 'bare' : 'escaped';
    afterLetter = VISIBLE_LETTER.test(ch);
    if (afterLetter || BARE_PUNCTUATION.test(ch)) return 'bare';
    return ch >= ' ' && ch <= '~' ? 'shown' : 'escaped';
  });
}

export function displayAssemblyPath(value: string): string {
  const clean = displaySafe(value);
  const chars = Array.from(clean);
  const kinds = classify(chars);
  if (clean === value && chars.length > 0 && kinds.every((k) => k === 'bare')) return clean;
  let body = '';
  chars.forEach((ch, i) => {
    if (ch === '"' || ch === '\\') body += `\\${ch}`;
    else if (kinds[i] !== 'escaped') body += ch;
    else {
      for (let u = 0; u < ch.length; u++) {
        body += `\\u${ch.charCodeAt(u).toString(16).padStart(4, '0')}`;
      }
    }
  });
  return `"${body}"`;
}

/** Errno text repeats the path and JSON.parse errors echo file bytes: never print err.message raw. */
export function describeFileReadFailure(err: unknown, filePath: string): string {
  if (err instanceof SyntaxError) return 'invalid JSON';
  const message = describeAwsFailure(err).detail;
  return displaySafe(filePath === '' ? message : message.split(filePath).join('<path>'));
}

/** Paths are attacker-chosen: render each with displayAssemblyPath, without added quotes. */
export function renderAssemblyPathEscape(
  escape: Extract<ResolvedAssemblyPath, { contained: false }>,
  dir: string,
  action = 'load',
  provenanceOverride?: string
): string {
  const provenance =
    provenanceOverride ??
    `CDK emits assembly paths that stay inside the assembly directory; one that leaves it ` +
      `indicates the synth output was hand-modified or generated by a non-CDK toolchain. ` +
      `Refusing to ${action}.`;
  const base = path.resolve(dir);
  const realBase = resolveThroughLinks(base) ?? base;
  const shownPath = displayAssemblyPath(escape.path);
  const shownBase = displayAssemblyPath(base);
  if (escape.escape === 'symlink') {
    if (escape.realPath === realBase) {
      return (
        `resolves to ${shownPath}, a symbolic link to the directory ` +
        `${shownBase} itself rather than to a file inside it. ${provenance}`
      );
    }
    return (
      `resolves to ${shownPath}, which leads through a symbolic link to ` +
      `${displayAssemblyPath(escape.realPath)}, outside ${shownBase}. ${provenance}`
    );
  }
  if (escape.path === base) {
    return `names the directory ${shownBase} itself rather than a file inside it. ${provenance}`;
  }
  return `resolves to ${shownPath}, outside ${shownBase}. ${provenance}`;
}
