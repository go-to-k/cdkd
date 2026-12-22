import {
  dynamicReferenceTokens,
  type DynamicReferenceSubstitution,
  type RecordedSecretValues,
} from '../../secret-redaction.js';
import type { AbandonedResolution } from './refusals.js';

/**
 * `twin` masks secrets by position, including ones too short for the needle mask; log it, never
 * `result`.
 */
export interface LogTwin {
  readonly result: string;
  readonly twin: string;
}

export interface DynamicReferencePass extends LogTwin {
  readonly substitutions: readonly DynamicReferenceSubstitution[];
  readonly complete: boolean;
}

/**
 * Module scope on purpose: region-pinned sibling resolvers register twins under the consumer's
 * bag.
 */
export const LOG_TWINS_BY_PASS = new WeakMap<RecordedSecretValues, Map<string, string>>();

export function carriesDynamicReference(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('{{resolve:');
  if (Array.isArray(value)) return value.some(carriesDynamicReference);
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(carriesDynamicReference);
  }
  return false;
}

const DEPLOY_RESOLVED_REFERENCE_SERVICES: ReadonlySet<string> = new Set([
  'secretsmanager',
  'ssm',
  'ssm-secure',
]);

export function sitsInsideResolvableReference(text: string, start: number, end: number): boolean {
  const OPENING = '{{resolve:';
  const opening = text.lastIndexOf(OPENING, start);
  if (opening < 0) return false;
  const head = text.slice(opening + OPENING.length, start);
  if (head.includes('}}')) return false;
  const colon = head.indexOf(':');
  if (colon >= 0 && !DEPLOY_RESOLVED_REFERENCE_SERVICES.has(head.slice(0, colon))) return false;
  const close = text.indexOf('}}', end);
  if (close < 0) return false;
  const nextOpening = text.indexOf(OPENING, end);
  if (nextOpening >= 0 && nextOpening < close) return false;
  return !/["\r\n]/.test(text.slice(opening, close));
}

const KEPT_PLACEHOLDERS = new WeakMap<
  AbandonedResolution[],
  Map<string, { because: unknown; reported: boolean }>
>();

export function recordKeptPlaceholder(
  bag: AbandonedResolution[],
  placeholder: string,
  because: unknown
): void {
  let kept = KEPT_PLACEHOLDERS.get(bag);
  if (kept === undefined) {
    kept = new Map();
    KEPT_PLACEHOLDERS.set(bag, kept);
  }
  if (!kept.has(placeholder)) kept.set(placeholder, { because, reported: false });
}

export function takeKeptPlaceholdersInsideReferences(
  bag: AbandonedResolution[],
  text: string
): Array<{ placeholder: string; because: unknown }> {
  const kept = KEPT_PLACEHOLDERS.get(bag);
  if (kept === undefined) return [];
  const found: Array<{ placeholder: string; because: unknown }> = [];
  for (const [placeholder, entry] of kept) {
    if (entry.reported) continue;
    for (let at = text.indexOf(placeholder); at >= 0; at = text.indexOf(placeholder, at + 1)) {
      if (sitsInsideResolvableReference(text, at, at + placeholder.length)) {
        entry.reported = true;
        found.push({ placeholder, because: entry.because });
        break;
      }
    }
  }
  return found;
}

/**
 * For RESOLVED text only: in raw or stored text a plain `ssm` token says nothing about the
 * parameter's type.
 */
export function keepsSecretReferenceToken(resolvedName: string): boolean {
  return dynamicReferenceTokens(resolvedName).some((token) =>
    DEPLOY_RESOLVED_REFERENCE_SERVICES.has(
      token.slice('{{resolve:'.length, -'}}'.length).split(':')[0] ?? ''
    )
  );
}
