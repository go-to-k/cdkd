import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const ROOTS = ['src/local', 'src/cli/commands'];

/** Builds no client or credential today; listed so both fences judge the first one added. */
export const EXTRA_SURFACE_FILES = ['src/cli/commands/ecs-service-emulator.ts'];

export function isInSurface(relPath: string): boolean {
  const path = relPath.split('\\').join('/');
  if (!path.endsWith('.ts')) return false;
  if (path.startsWith('src/local/')) return true;
  if (EXTRA_SURFACE_FILES.includes(path)) return true;
  return /^src\/cli\/commands\/local(-[A-Za-z0-9_-]*(\/.+)?|\/.+)\.ts$/.test(path);
}

/** Return forward slashes on every platform, or Windows lists `EXTRA_SURFACE_FILES` entries twice. */
export function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full.split('\\').join('/'));
  }
  return out;
}

export function surfaceFiles(): string[] {
  const files = new Set<string>();
  for (const root of ROOTS) for (const file of walk(root)) files.add(file);
  for (const extra of EXTRA_SURFACE_FILES) if (existsSync(extra)) files.add(extra);
  return [...files].sort();
}

export function isCommentLine(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

/**
 * Comments must not decide a verdict. Quote-aware, because `//` inside a string (a URL) is not a
 * comment.
 */
export function stripComments(line: string): string {
  let out = '';
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? '';
    if (quote !== undefined) {
      out += ch;
      if (ch === '\\') {
        out += line[i + 1] ?? '';
        i++;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '/' && line[i + 1] === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    out += ch;
  }
  return out;
}

export function isAnnotationCommentLine(line: string, marker: string): boolean {
  const trimmed = line.trim();
  if (!isCommentLine(trimmed)) return false;
  const at = trimmed.indexOf(marker);
  if (at === -1) return false;
  return trimmed.slice(at + marker.length).trim().length > 0;
}

/**
 * Stops at a statement-closing line, not after a fixed span: reaching too far silently marks sites
 * as decided.
 */
export function hasAnnotationAbove(lines: string[], index: number, marker: string): boolean {
  for (let i = index - 1; i >= 0; i--) {
    const line = lines[i] ?? '';
    if (isCommentLine(line)) {
      if (isAnnotationCommentLine(line, marker)) return true;
      continue;
    }
    const trimmed = line.trim();
    if (trimmed === '' || /[{[(,]$/.test(trimmed)) continue;
    return false;
  }
  return false;
}

export type ClientSiteKind = 'awsClientDefaults' | 'AwsClients' | 'ambientClientDefaults';

export function clientSiteKind(code: string): ClientSiteKind | undefined {
  if (code.includes('awsClientDefaults(')) return 'awsClientDefaults';
  if (code.includes('new AwsClients(')) return 'AwsClients';
  if (code.includes('ambientClientDefaults(') || code.includes('clientDefaultsFor(')) {
    return 'ambientClientDefaults';
  }
  return undefined;
}

export const CLIENT_CONSTRUCTION = /\bnew\s+(?:[A-Za-z_$][\w$]*\s*\.\s*)?[A-Z][A-Za-z0-9]*Client\s*\(/;

/** A `credentials` choice spread after a helper replaces the helper's identity. */
export const CREDENTIAL_OVERRIDE =
  /\bcredentials\b|\bfrom(?:Env|Ini|NodeProviderChain|TemporaryCredentials|ContainerMetadata|InstanceMetadata|Process|SSO|TokenFile|WebToken|Cognito\w*)\s*\(|\bdefaultProvider\s*\(/;

export function isClientChannelLine(code: string): boolean {
  return clientSiteKind(code) !== undefined || CLIENT_CONSTRUCTION.test(code);
}

/**
 * `undefined` (parens unbalanced within the cap) must count as no helper found, so a human decides
 * the site.
 */
export function constructionStatement(lines: string[], index: number): string | undefined {
  const first = stripComments(lines[index] ?? '');
  const match = CLIENT_CONSTRUCTION.exec(first);
  if (match === null) return undefined;
  let text = '';
  let depth = 0;
  let opened = false;
  for (let i = index; i < lines.length && i - index <= 60; i++) {
    const raw = lines[i] ?? '';
    const code = i === index ? first.slice(match.index) : isCommentLine(raw) ? '' : stripComments(raw);
    for (const ch of code) {
      text += ch;
      if (ch === '(') {
        depth++;
        opened = true;
      } else if (ch === ')') {
        depth--;
        if (opened && depth === 0) return text;
      }
    }
    text += '\n';
  }
  return undefined;
}

export function clientChannelFiles(): Set<string> {
  const files = new Set<string>();
  for (const file of surfaceFiles()) {
    if (!isInSurface(file)) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    for (const line of lines) {
      if (isCommentLine(line)) continue;
      if (isClientChannelLine(stripComments(line))) {
        files.add(file);
        break;
      }
    }
  }
  return files;
}
