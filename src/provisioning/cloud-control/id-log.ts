import { AsyncLocalStorage } from 'node:async_hooks';
import { ProvisioningError } from '../../utils/error-handler.js';
import { displaySafe } from '../../utils/display-safe.js';
import {
  isSecretDerivedName,
  isSecretDerivedValue,
  type MaskerFn,
} from '../masked-retry-logger.js';
import {
  errorCauseChain,
  maskMatchSpans,
  maskSecretsInError,
  SECRET_MASK,
} from '../../deployment/secret-redaction.js';
import { CloudControlWaitAbandonedError } from './shared.js';

export interface IdLogSink {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  readonly withheld?: boolean;
}

/**
 * Scrubs withheld ids from every line and error of a call. Mask before scrubbing; scrub may only
 * REMOVE text, so classifier phrases are never created.
 */
export class IdScrubLog implements IdLogSink {
  private needles: string[] = [];
  private readonly base: IdLogSink;
  private readonly mask: MaskerFn;
  private readonly evidence: boolean;

  constructor(base: IdLogSink, mask: MaskerFn, evidence: boolean) {
    this.base = base;
    this.mask = mask;
    this.evidence = evidence;
  }

  get withheld(): boolean {
    return this.needles.length > 0;
  }

  addId(id: string | undefined): void {
    if (!this.evidence || id === undefined || id === '') return;
    const parts = [id, ...id.split('|')].filter((needle) => needle !== '');
    // Include displaySafe spellings: abandonWait renders the id through it, so raw needles miss.
    const raw = [
      ...new Set(
        parts.flatMap((part) => [part, displaySafe(part), displaySafe(part, { asciiOnly: true })])
      ),
    ].filter((needle) => needle !== '' && needle !== SECRET_MASK);
    // Masked spellings too: the masker runs first and may rewrite part of an id.
    const masked = raw.map((needle) => this.mask(needle));
    this.needles = [
      ...new Set([
        ...this.needles,
        ...raw,
        ...masked.filter((m, i) => m !== '' && m !== raw[i] && m !== SECRET_MASK),
      ]),
    ].sort((a, b) => b.length - a.length);
  }

  // Replace the union of all matches: needle-by-needle replacement leaves tails of overlapping
  // ones.
  readonly scrub = (text: string): string =>
    maskMatchSpans(this.mask(text), this.needles, SECRET_MASK);

  /**
   * Request tokens and resume command stay verbatim (not ids); a short needle would corrupt the
   * command.
   */
  scrubKeepingResume(text: string, requestTokens: readonly string[]): string {
    const tokens = requestTokens.filter((token) => token !== '');
    if (tokens.length === 0) return this.scrub(text);
    const keep = new RegExp(`(${[RESUME_COMMAND.source, ...tokens.map(escapeRegExp)].join('|')})`);
    return text
      .split(keep)
      .map((segment, i) => (i % 2 === 1 ? this.mask(segment) : this.scrub(segment)))
      .join('');
  }

  private createLookup?: { error: Error; suffix: string };

  /**
   * Append the lookup command after scrubbing; only the provider-built one may bypass id masking.
   * Always apply the secret masker.
   */
  deferCreateLookup(error: Error, suffix: string, warn: boolean): void {
    this.createLookup = { error, suffix: this.mask(suffix) };
    if (warn) this.base.warn(this.scrub(error.message) + this.createLookup.suffix);
  }

  scrubError(error: unknown): unknown {
    const scrubbed = this.scrubErrorIds(error);
    if (this.createLookup && error === this.createLookup.error && scrubbed instanceof Error) {
      scrubbed.message += this.createLookup.suffix;
    }
    return scrubbed;
  }

  /** logicalId and resourceType stay unscrubbed: error classifiers compare them exactly. */
  private scrubErrorIds(error: unknown): unknown {
    if (this.needles.length === 0 || !(error instanceof Error)) return error;
    const original = errorCauseChain(error);
    const tokens = abandonedRequestTokens(error);
    const scrubbed = maskSecretsInError(error, new Map(), (text) =>
      this.scrubKeepingResume(text, tokens)
    );
    const clones = errorCauseChain(scrubbed);
    original.forEach((link, i) => {
      const clone = clones[i];
      if (clone === undefined || clone === link) return;
      for (const key of VERBATIM_ERROR_FIELDS) {
        const descriptor = Object.getOwnPropertyDescriptor(link, key);
        if (descriptor === undefined || typeof descriptor.value !== 'string') continue;
        try {
          Object.defineProperty(clone, key, descriptor);
        } catch {
          // left scrubbed
        }
      }
    });
    return scrubbed;
  }

  warnKeepingResume(message: string, requestTokens: readonly string[]): void {
    this.base.warn(this.scrubKeepingResume(message, requestTokens));
  }

  debug(message: string): void {
    this.base.debug(this.scrub(message));
  }
  info(message: string): void {
    this.base.info(this.scrub(message));
  }
  warn(message: string): void {
    this.base.warn(this.scrub(message));
  }
  error(message: string): void {
    this.base.error(this.scrub(message));
  }
}

export const VERBATIM_ERROR_FIELDS = ['logicalId', 'resourceType'] as const;

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Profile may be bare or single-quoted. Match the command only, not its line: logs can flatten the
// message onto one.
export const RESUME_COMMAND =
  /aws(?: --profile (?:'(?:[^'\n]|'\\'')*'|\S+))? cloudcontrol get-resource-request-status --request-token \S+(?: --region \S+)?/;

export function abandonedRequestTokens(error: unknown): string[] {
  return error instanceof Error
    ? errorCauseChain(error).flatMap((link) =>
        link instanceof CloudControlWaitAbandonedError ? [link.requestToken] : []
      )
    : [];
}

export const idLogScope = new AsyncLocalStorage<IdScrubLog>();

export async function inIdLogScope<T>(idLog: IdScrubLog, fn: () => Promise<T>): Promise<T> {
  try {
    return await idLogScope.run(idLog, fn);
  } catch (error) {
    throw idLog.scrubError(error);
  }
}

export function identifierCarriedBy(error: unknown): string | undefined {
  return error instanceof ProvisioningError ? error.physicalId : undefined;
}

/** Past depth 64 answers true: withholding is the safe direction for logs. */
export function holdsSecretDerivedLeaf(value: unknown, mask: MaskerFn, depth = 0): boolean {
  if (typeof value === 'string') return isSecretDerivedName(value, mask);
  if (value === null || typeof value !== 'object') return false;
  if (depth > 64) return true;
  if (Array.isArray(value))
    return value.some((entry) => holdsSecretDerivedLeaf(entry, mask, depth + 1));
  return Object.entries(value as Record<string, unknown>).some(
    ([key, entry]) =>
      isSecretDerivedName(key, mask) || holdsSecretDerivedLeaf(entry, mask, depth + 1)
  );
}

export const IMPORT_YIELDED_NO_ATTRIBUTES_CONSEQUENCE =
  `Attributes the stack's state already records for this physical id are kept; without ` +
  `them, an Fn::GetAtt against this resource falls back to a value constructed from its ` +
  `physical id.`;

/**
 * SSM Parameter Value can be a resolved secret (GetParameter returns plaintext); Fn::GetAtt needs
 * ordinary values kept.
 */
export function isLiteralDeployOnlyKey(
  resourceType: string,
  key: string,
  desired: Record<string, unknown>,
  mask: MaskerFn
): boolean {
  if (resourceType !== 'AWS::SSM::Parameter' || key !== 'Value') return false;
  const declared = desired['Value'];
  return typeof declared === 'string' && !isSecretDerivedValue(declared, mask);
}

/** A member the template did not send can be a read-only attribute, so it keeps its value. */
export function maskSentLeaves(value: unknown, sent: unknown): unknown {
  if (!isPlainObject(value) || !isPlainObject(sent)) return maskLeavesDeep(value);
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, nested] of Object.entries(value)) {
    out[key] = Object.hasOwn(sent, key) ? maskSentLeaves(nested, sent[key]) : nested;
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Containers keep their shape so dotted Fn::GetAtt walks still reach a masked leaf. */
export function maskLeavesDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((element) => maskLeavesDeep(element));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      out[key] = maskLeavesDeep(nested);
    }
    return out;
  }
  return SECRET_MASK;
}
