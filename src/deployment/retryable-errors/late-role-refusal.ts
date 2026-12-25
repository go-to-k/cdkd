import { MAX_CAUSE_CHAIN_DEPTH } from './marks.js';

const LATE_ROLE_REFUSAL_MARKER = Symbol.for('cdkd.lateRoleRefusal');

/** Each attempt is a whole rollout, so the budget is far below a refused request's. */
export const LATE_ROLE_REFUSAL_MAX_RETRIES = 3;
export const LATE_ROLE_REFUSAL_INITIAL_DELAY_MS = 10_000;
export const LATE_ROLE_REFUSAL_MAX_DELAY_MS = 30_000;

export interface UnassumedRole {
  readonly roleArn: string;
  /** The service principal that has to be trusted, without its DNS suffix (`ecs`, `ecs-tasks`). */
  readonly principal: string;
}

/** Without the ARN, which carries the account id: the text can reach a CI log. */
export function roleNamesOf(roles: readonly UnassumedRole[]): string {
  return [...new Set(roles.map((role) => role.roleArn.split('/').pop()!))].join(', ');
}

export interface LateRoleRefusal {
  readonly roles: readonly UnassumedRole[];
  /** When AWS accepted the request: the verdict can come minutes later. */
  readonly acceptedAtMs: number;
  /** False when sending the request again could adopt or duplicate what this attempt left. */
  readonly resendable: boolean;
}

/**
 * AWS accepted the request, then reported that it could not assume these roles. Mark every such
 * error that names the role: its wording would otherwise read as a refused request.
 */
export function markLateRoleRefusal<E extends Error>(error: E, refusal: LateRoleRefusal): E {
  if (refusal.roles.length === 0 || !Object.isExtensible(error)) return error;
  Object.defineProperty(error, LATE_ROLE_REFUSAL_MARKER, {
    value: refusal,
    enumerable: false,
    configurable: true,
  });
  return error;
}

export function lateRoleRefusalOf(error: unknown): LateRoleRefusal | undefined {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_CHAIN_DEPTH && current !== null && typeof current === 'object';
    depth++
  ) {
    const refusal = (current as Record<symbol, unknown>)[LATE_ROLE_REFUSAL_MARKER];
    if (refusal !== undefined) return refusal as LateRoleRefusal;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

const asList = (value: unknown): unknown[] =>
  value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];

/** False only when the document is readable and no Allow names the principal: waiting never fixes that. */
export function mayTrust(trustPolicy: unknown, principal: string): boolean {
  let document = trustPolicy;
  if (typeof document === 'string') {
    try {
      document = JSON.parse(document);
    } catch {
      return true;
    }
  }
  if (document === null || typeof document !== 'object') return true;
  return asList((document as Record<string, unknown>)['Statement']).some((entry) => {
    const statement = (entry ?? {}) as Record<string, unknown>;
    if (statement['Effect'] !== 'Allow') return false;
    const trusted = statement['Principal'];
    if (trusted === undefined || typeof trusted === 'string') return true;
    return asList((trusted as Record<string, unknown> | null)?.['Service']).some(
      (service) => typeof service !== 'string' || service.startsWith(`${principal}.`)
    );
  });
}
