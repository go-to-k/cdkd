import type { Event } from '@aws-sdk/client-cloudtrail';
import { injectiveKey } from '../../state/record-keys.js';
import {
  type DiagnosisContext,
  type DiagnosisSection,
  lookupFailure,
  shownLines,
} from './context.js';

const BEFORE_FAILURE_MS = 5 * 60_000;
const AFTER_FAILURE_MS = 2 * 60_000;
const DELIVERY_LAG_MS = 15 * 60_000;
/** LookupEvents allows two calls a second and 50 events each. */
const MAX_PAGES = 10;
const MAX_FUNCTION_LOOKUPS = 10;
/** Below the caller's limit, at which everything found is lost. */
const SCAN_TIME_MS = 40_000;
const MAX_EVENTS_SHOWN = 5;

/** What services answer to a dry run that would have succeeded. */
const DRY_RUN_SUCCESS = new Set(['DryRunOperationException', 'Client.DryRunOperation']);

/** A role or a Lambda function of the stack, as it appears in a caller's ARN. */
export interface StackPrincipal {
  name: string;
  logicalId: string;
  resourceType: string;
}

const PRINCIPAL_TYPES = new Set(['AWS::IAM::Role', 'AWS::Lambda::Function']);

export function stackPrincipal(
  logicalId: string | undefined,
  resourceType: string | undefined,
  physicalId: unknown
): StackPrincipal | undefined {
  if (logicalId === undefined || resourceType === undefined || !PRINCIPAL_TYPES.has(resourceType)) {
    return undefined;
  }
  if (typeof physicalId !== 'string') return undefined;
  const name = physicalId.startsWith('arn:') ? physicalId.split(/[:/]/).pop()! : physicalId;
  return name !== '' ? { name, logicalId, resourceType } : undefined;
}

interface FailedCall {
  at: number;
  source: string;
  name: string;
  code: string;
  message: string;
  roles: string[];
  functions: string[];
}

/**
 * The failed AWS calls the stack's own roles and functions made around the failure. Only the
 * CALLER is matched: another principal's failed call on a stack resource is not the stack's.
 */
export async function investigateCloudTrail(
  ctx: DiagnosisContext,
  principals: readonly StackPrincipal[],
  /** `failed`: the errors and handler ARNs of the failed resources. */
  window: { firstFailure: number; lastFailure: number; failed?: string },
  report: (section: DiagnosisSection) => void
): Promise<void> {
  if (principals.length === 0) return;
  const start = new Date(window.firstFailure - BEFORE_FAILURE_MS);
  const end = new Date(window.lastFailure + AFTER_FAILURE_MS);
  const calls = new Map<string, FailedCall>();
  const notes: string[] = [];
  const stopAt = Date.now() + SCAN_TIME_MS;
  try {
    const { LookupEventsCommand } = await import('@aws-sdk/client-cloudtrail');
    const client = await ctx.clients.cloudTrail();
    const collect = (events: readonly Event[] | undefined): void => {
      for (const event of events ?? []) {
        const call = parseFailedCall(event.CloudTrailEvent);
        if (call !== undefined) calls.set(event.EventId ?? `unnamed-${calls.size}`, call);
      }
    };
    // In a busy account the newest events hold few of the stack's own. Lambda names a role
    // session after its function, and CloudTrail can search for that name.
    const functions = principals.filter((p) => p.resourceType === 'AWS::Lambda::Function');
    const named = (p: StackPrincipal): number => Number(window.failed?.includes(p.name) ?? false);
    functions.sort((a, b) => named(b) - named(a));
    let searched = 0;
    let cut = false;
    let refused: unknown;
    for (const { name } of functions.slice(0, MAX_FUNCTION_LOOKUPS)) {
      if (Date.now() >= stopAt) break;
      const answer = await client
        .send(
          new LookupEventsCommand({
            LookupAttributes: [{ AttributeKey: 'Username', AttributeValue: name }],
            StartTime: start,
            EndTime: end,
            MaxResults: 50,
          }),
          { abortSignal: ctx.signal }
        )
        .catch((error: unknown) => {
          ctx.signal.throwIfAborted();
          refused = error;
          return undefined;
        });
      // The general scan below may still work.
      if (answer === undefined) break;
      collect(answer.Events);
      searched++;
      cut ||= answer.NextToken !== undefined;
    }
    if (refused !== undefined) {
      notes.push(lookupFailure('CloudTrail by function name', 'cloudtrail:LookupEvents', refused));
    }
    if (searched < functions.length) {
      notes.push(
        `${functions.length - searched} function(s) of the stack were not searched by name.`
      );
    }
    if (cut) notes.push('Only the newest 50 events of each function were checked.');
    let nextToken: string | undefined;
    let read = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const answer = await client.send(
        new LookupEventsCommand({
          StartTime: start,
          EndTime: end,
          MaxResults: 50,
          ...(nextToken !== undefined && { NextToken: nextToken }),
        }),
        { abortSignal: ctx.signal }
      );
      collect(answer.Events);
      read += answer.Events?.length ?? 0;
      nextToken = answer.NextToken;
      if (nextToken === undefined || Date.now() >= stopAt) break;
    }
    if (nextToken !== undefined) {
      notes.push(
        `For the stack's roles, only the newest ${read} events of the time around the failure were checked.`
      );
    }
    const now = new Date();
    if (now.getTime() - window.lastFailure < DELIVERY_LAG_MS) {
      // CloudTrail refuses a start time that is not before the end time.
      const later =
        end < now
          ? await client.send(
              new LookupEventsCommand({ StartTime: end, EndTime: now, MaxResults: 1 }),
              { abortSignal: ctx.signal }
            )
          : undefined;
      if ((later?.Events ?? []).length === 0) {
        notes.push(
          'CloudTrail can take up to 15 minutes to deliver an event. Run this command again later to check for more.'
        );
      }
    }
  } catch (error) {
    notes.push(lookupFailure('CloudTrail', 'cloudtrail:LookupEvents', error));
  }

  const found = attribute([...calls.values()], principals);
  const lines = found
    .slice(0, MAX_EVENTS_SHOWN)
    .flatMap(({ call, principal, count }) =>
      shownLines(
        ctx,
        `${principal.logicalId} (${principal.resourceType}): ${call.code} on ${call.source}:${call.name}` +
          (call.message === '' ? '' : `: ${call.message}`) +
          (count > 1 ? ` (${count} times)` : '')
      )
    );
  if (found.length > MAX_EVENTS_SHOWN) {
    notes.unshift(`${found.length - MAX_EVENTS_SHOWN} more kind(s) of failed call not shown.`);
  }
  if (lines.length + notes.length > 0) {
    report({
      source: "CloudTrail: failed calls by the stack's roles",
      lines: [...lines, ...notes],
    });
  }
}

function parseFailedCall(json: string | undefined): FailedCall | undefined {
  if (json === undefined) return undefined;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const text = (value: unknown): string => (typeof value === 'string' ? value : '');
  const at = (value: unknown, key: string): unknown =>
    typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)[key]
      : undefined;
  const code = text(raw['errorCode']);
  if (code === '' || DRY_RUN_SUCCESS.has(code)) return undefined;
  // Lambda creates a missing log group right after this answer.
  if (raw['eventName'] === 'CreateLogStream' && code === 'ResourceNotFoundException') {
    return undefined;
  }
  const identity = raw['userIdentity'];
  const issuer = at(at(identity, 'sessionContext'), 'sessionIssuer');
  const issuedTo = text(at(at(identity, 'inScopeOf'), 'credentialsIssuedTo'));
  return {
    at: Date.parse(text(raw['eventTime'])) || 0,
    source: text(raw['eventSource']),
    name: text(raw['eventName']),
    code,
    message: text(raw['errorMessage']),
    ...callerNames([text(at(identity, 'arn')), text(at(issuer, 'arn'))], issuedTo),
  };
}

/** Lambda names a role session after its function. */
function callerNames(
  arns: readonly string[],
  issuedTo: string
): { roles: string[]; functions: string[] } {
  const roles: string[] = [];
  const functions: string[] = [];
  const own = /:function:([^:]+)/.exec(issuedTo)?.[1];
  if (own !== undefined) functions.push(own);
  for (const arn of arns) {
    const session = /:assumed-role\/([^/]+)\/(.+)$/.exec(arn);
    if (session !== null) {
      roles.push(session[1]!);
      if (own === undefined) functions.push(session[2]!);
    }
    const role = /:role\/(?:.*\/)?([^/]+)$/.exec(arn);
    if (role !== null) roles.push(role[1]!);
  }
  return { roles, functions };
}

function attribute(
  calls: readonly FailedCall[],
  principals: readonly StackPrincipal[]
): { call: FailedCall; principal: StackPrincipal; count: number }[] {
  const kinds = new Map<string, { call: FailedCall; principal: StackPrincipal; count: number }>();
  for (const call of calls) {
    // A function's calls carry its role too; the function is the actual caller.
    const principal =
      principals.find(
        (p) => p.resourceType === 'AWS::Lambda::Function' && call.functions.includes(p.name)
      ) ??
      principals.find((p) => p.resourceType === 'AWS::IAM::Role' && call.roles.includes(p.name));
    if (principal === undefined) continue;
    const key = injectiveKey(principal.logicalId, call.source, call.name, call.code);
    const held = kinds.get(key);
    if (held === undefined) kinds.set(key, { call, principal, count: 1 });
    else {
      held.count++;
      if (call.at < held.call.at) held.call = call;
    }
  }
  return [...kinds.values()].sort((a, b) => a.call.at - b.call.at);
}
