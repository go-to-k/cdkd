import {
  safeMoveKey,
  type RecreatedLink,
  type RecreatedLinks,
  type RestoredMoves,
} from '../../types/rollback-journal.js';
import type { ResourceState } from '../../types/state.js';
import {
  DELETE_IDENTITY_ATTRIBUTES,
  isSameIdentityValue,
  physicalIdIsIdentity,
  SURVIVOR_IDENTITY_ATTRIBUTES,
  CREATE_RESPONSE_IDENTITY,
} from '../recorded-identity-attributes.js';
import type { CompletedOperation } from './types.js';
import { recordedIdentityId } from '../../provisioning/recorded-identity.js';
import type { DeleteContext } from '../../provisioning/region-check.js';
import { markNonRetryable } from '../retryable-errors.js';
import { markNotGone } from '../../provisioning/not-gone.js';
import { safeMsg } from '../../utils/display-safe.js';
import { safe } from './messages.js';

type Moves = ReadonlyMap<string, ReadonlyMap<string, string>>;

/** A re-create link; `inRun`: this run's own create made `to`. */
export interface VouchLink extends RecreatedLink {
  inRun: boolean;
}

const LINKS = new WeakMap<Moves, Map<string, VouchLink[]>>();

function linksOf(moves: Moves): Map<string, VouchLink[]> {
  let links = LINKS.get(moves);
  if (links === undefined) {
    links = new Map();
    LINKS.set(moves, links);
  }
  return links;
}

function addLink(moves: Moves, logicalId: string, link: VouchLink): void {
  const links = linksOf(moves);
  const list = links.get(logicalId) ?? [];
  const same = list.find(
    (kept) =>
      kept.from === link.from &&
      kept.to === link.to &&
      kept.identity === link.identity &&
      kept.replacedIdentity === link.replacedIdentity
  );
  if (same !== undefined) {
    same.inRun ||= link.inRun;
    return;
  }
  list.push(link);
  links.set(logicalId, list);
}

/** Whether an earlier run's re-create made the copy at `physicalId` and no re-create of this run did. */
export function carriedCopyAt(moves: Moves, logicalId: string, physicalId: string): boolean {
  const to = (linksOf(moves).get(logicalId) ?? []).filter((link) => link.to === physicalId);
  return to.length > 0 && !to.some((link) => link.inRun);
}

export function recreatedCopyAt(moves: Moves, logicalId: string, physicalId: string): boolean {
  return (linksOf(moves).get(logicalId) ?? []).some((link) => link.to === physicalId);
}

/** A re-create of this run, with what its create returned and the copy it re-created. */
export function noteRunLink(moves: Moves, logicalId: string, link: RecreatedLink): void {
  // This run's create made `to`: no earlier run's vouch speaks for it any more.
  CROSS_RUN.delete(crossRunKey(logicalId, link.to));
  addLink(moves, logicalId, { ...withoutUndefined(link), inRun: true });
}

/**
 * Links an earlier run journaled. A `recreatedCopies` pair with no `recreatedLinks` entry (an
 * older cdkd's) is a hop with no identity: it vouches only toward a minted id.
 */
export function addCarriedLinks(
  moves: Moves,
  links: RecreatedLinks | undefined,
  legacy: RestoredMoves | undefined
): void {
  for (const [logicalId, list] of Object.entries(links ?? {})) {
    for (const link of list) addLink(moves, logicalId, { ...withoutUndefined(link), inRun: false });
  }
  for (const [logicalId, pairs] of Object.entries(legacy ?? {})) {
    for (const [from, to] of Object.entries(pairs)) {
      const known = (
        links !== undefined && Object.hasOwn(links, logicalId) ? links[logicalId] : undefined
      )?.some((link) => link.from === from && link.to === to);
      if (known !== true) addLink(moves, logicalId, { from, to, inRun: false });
    }
  }
}

/** This run's links, for the journal: only they are new there. */
export function runLinksRecord(moves: Moves, keep: (logicalId: string) => boolean): RecreatedLinks {
  const out: RecreatedLinks = {};
  for (const [logicalId, list] of LINKS.get(moves) ?? []) {
    if (!keep(logicalId)) continue;
    const own = list
      .filter((link) => link.inRun && savable(link))
      .map(({ inRun: _inRun, ...link }) => link as RecreatedLink);
    if (own.length > 0) out[logicalId] = own;
  }
  return out;
}

/** Whether this run re-created any copy, which only a journal can tell a later run. */
export function hasRunLinks(moves: Moves): boolean {
  return [...(LINKS.get(moves)?.values() ?? [])].some((list) => list.some((link) => link.inRun));
}

/** Whether a link this run made cannot be saved (an unsafe id): a re-run would not know it. */
export function hasUnsavableRunLink(moves: Moves): boolean {
  for (const [logicalId, list] of LINKS.get(moves) ?? []) {
    const own = list.filter((link) => link.inRun);
    if (own.length > 0 && (!safeMoveKey(logicalId) || own.some((link) => !savable(link))))
      return true;
  }
  return false;
}

/** The parser refuses an unsafe id. A self-link with no identity still tells a re-run to skip. */
function savable(link: RecreatedLink): boolean {
  return link.from !== '' && link.to !== '' && safeMoveKey(link.from) && safeMoveKey(link.to);
}

function withoutUndefined(link: RecreatedLink): RecreatedLink {
  return {
    from: link.from,
    to: link.to,
    ...(link.identity !== undefined && { identity: link.identity }),
    ...(link.replacedIdentity !== undefined && { replacedIdentity: link.replacedIdentity }),
  };
}

function minted(
  record: Pick<ResourceState, 'resourceType' | 'provisionedBy'>,
  id: string
): boolean {
  return physicalIdIsIdentity(record.resourceType, id, record.provisionedBy ?? 'sdk');
}

/**
 * Whether `next` re-created the copy `prev` made: both this run's, `prev` made an id AWS minted,
 * or `next`'s replaced identity is the one `prev`'s create returned.
 */
function hopChains(
  prev: VouchLink | undefined,
  next: VouchLink,
  record: Pick<ResourceState, 'resourceType' | 'provisionedBy'>
): boolean {
  if (prev === undefined) return true;
  if (prev.inRun && next.inRun) return true;
  if (minted(record, prev.to)) return true;
  return (
    prev.identity !== undefined &&
    next.replacedIdentity !== undefined &&
    isSameIdentityValue(prev.identity, next.replacedIdentity)
  );
}

/** Every chain of hops from `fromId` that ends at `copyId`, each link at most once. */
function chainsTo(
  links: readonly VouchLink[],
  fromId: string,
  copyId: string,
  record: ResourceState
): VouchLink[][] {
  const out: VouchLink[][] = [];
  const walk = (at: string, path: VouchLink[]): void => {
    const prev = path.at(-1);
    for (const link of links) {
      if (link.from !== at || path.includes(link) || !hopChains(prev, link, record)) continue;
      const next = [...path, link];
      if (link.to === copyId) out.push(next);
      if (next.length < links.length) walk(link.to, next);
    }
  };
  walk(fromId, []);
  return out;
}

/** Whether any link of the logical id names `copyId` from `fromId`, chaining or not. */
export function linkNamesCopy(
  moves: Moves,
  logicalId: string,
  fromId: string,
  copyId: string
): boolean {
  const links = LINKS.get(moves)?.get(logicalId) ?? [];
  const seen = new Set<string>([fromId]);
  const frontier = [fromId];
  while (frontier.length > 0) {
    const at = frontier.pop()!;
    for (const link of links) {
      if (link.from !== at) continue;
      if (link.to === copyId) return true;
      if (seen.has(link.to)) continue;
      seen.add(link.to);
      frontier.push(link.to);
    }
  }
  return false;
}

/**
 * Whether an earlier run's link can vouch for `record`: an SDK record of a type whose recorded
 * identity is the create's own answer and whose delete compares it with the live one. A Cloud
 * Control create reads the identity after the create, so it never vouches.
 */
export function crossRunVouchable(
  record: Pick<ResourceState, 'resourceType' | 'provisionedBy'>
): boolean {
  const type = record.resourceType;
  return (
    record.provisionedBy !== 'cc-api' &&
    Object.hasOwn(CREATE_RESPONSE_IDENTITY, type) &&
    Object.hasOwn(SURVIVOR_IDENTITY_ATTRIBUTES, type) &&
    Object.hasOwn(DELETE_IDENTITY_ATTRIBUTES, type)
  );
}

/** By logical id and physical id, the identities an earlier run's link vouched for this run. */
const CROSS_RUN = new Map<string, Set<string>>();
const crossRunKey = (logicalId: string, physicalId: string): string =>
  `${logicalId}\u0000${physicalId}`;

/** At the start of each `cdkd rollback` run: what an earlier run, or the plan, vouched for goes. */
export function clearCrossRunVouches(): void {
  CROSS_RUN.clear();
}

/**
 * Whether a chain of re-create links proves `record`'s copy descends from `fromId`. A chain ending
 * in this run's create, or at an id AWS minted, vouches. One ending in an earlier run's link
 * vouches only when the record carries the identity that link's create returned: the provider's
 * delete then compares it with the live copy.
 */
export function vouches(
  moves: Moves,
  logicalId: string,
  fromId: string,
  record: ResourceState
): boolean {
  const links = LINKS.get(moves)?.get(logicalId) ?? [];
  const chains = chainsTo(links, fromId, record.physicalId, record);
  if (chains.length === 0) return false;
  if (chains.some((chain) => chain.at(-1)!.inRun) || minted(record, record.physicalId)) {
    return true;
  }
  if (!crossRunVouchable(record)) return false;
  const recorded = recordedIdentityId(record.resourceType, {
    recordedAttributes: record.attributes,
  });
  if (recorded === undefined) return false;
  const vouched = chains.some((chain) => {
    const identity = chain.at(-1)!.identity;
    return identity !== undefined && isSameIdentityValue(identity, recorded.value);
  });
  if (vouched) {
    const key = crossRunKey(logicalId, record.physicalId);
    CROSS_RUN.set(key, new Set([...(CROSS_RUN.get(key) ?? []), recorded.value]));
  }
  return vouched;
}

/** The identities an earlier run's link vouched for on this copy; undefined when none did. */
export function crossRunIdentities(
  logicalId: string,
  physicalId: string
): ReadonlySet<string> | undefined {
  return CROSS_RUN.get(crossRunKey(logicalId, physicalId));
}

/** Whether `identity` is one an earlier run's link vouched for on this copy. */
export function crossRunIdentityMatches(
  logicalId: string,
  physicalId: string,
  identity: string | undefined
): boolean {
  const expected = crossRunIdentities(logicalId, physicalId);
  return (
    expected !== undefined &&
    identity !== undefined &&
    [...expected].some((id) => isSameIdentityValue(id, identity))
  );
}

/**
 * Before a delete's send: a copy an earlier run's link vouched for is deleted only with the
 * identity it vouched on, which the provider compares with the live copy.
 */
export function assertCrossRunIdentitySent(
  target: { logicalId: string; physicalId: string },
  resourceType: string,
  context: DeleteContext | undefined
): void {
  if (crossRunIdentities(target.logicalId, target.physicalId) === undefined) return;
  const sent = recordedIdentityId(resourceType, context)?.value;
  if (crossRunIdentityMatches(target.logicalId, target.physicalId, sent)) return;
  throw markNonRetryable(
    markNotGone(
      new Error(
        safeMsg`The rollback did not delete ${safe(target.logicalId)}: the delete would not carry the identity of the copy an earlier run of this rollback re-created, so AWS could not confirm it.`
      )
    )
  );
}

/** The ids an op's links start from: its own copy, and for a replacement the copy before it. */
export function linkFroms(op: Pick<CompletedOperation, 'physicalId' | 'previousState'>): string[] {
  return [op.physicalId, op.previousState?.physicalId].filter(
    (id): id is string => typeof id === 'string' && id !== ''
  );
}

function recordedIdentityOf(
  resourceType: string,
  attributes: Record<string, unknown> | undefined
): string | undefined {
  return Object.hasOwn(SURVIVOR_IDENTITY_ATTRIBUTES, resourceType)
    ? recordedIdentityId(resourceType, { recordedAttributes: attributes })?.value
    : undefined;
}

/** What a re-create's link records: the identity its create returned and the replaced copy's. */
export function recreatedLinkIdentities(
  resourceType: string,
  created: { attributes?: Record<string, unknown> | undefined },
  replaced: { attributes?: Record<string, unknown> | undefined } | undefined
): { identity?: string; replacedIdentity?: string } {
  const identity = recordedIdentityOf(resourceType, created.attributes);
  const replacedIdentity = recordedIdentityOf(resourceType, replaced?.attributes);
  return {
    ...(identity !== undefined && identity !== '' && { identity }),
    ...(replacedIdentity !== undefined && replacedIdentity !== '' && { replacedIdentity }),
  };
}

const LINK_SKIPS = new WeakMap<object, Set<string>>();

export function noteLinkSkip(ctx: object, logicalId: string): void {
  const ids = LINK_SKIPS.get(ctx) ?? new Set<string>();
  ids.add(logicalId);
  LINK_SKIPS.set(ctx, ids);
}

/**
 * Ops left because a re-create link did not vouch for their record's copy: no later attempt owns
 * it, so nothing re-points it and the journal keeps the op for the user to settle.
 */
export function linkSkipped(ctx: object, logicalId: string): boolean {
  return LINK_SKIPS.get(ctx)?.has(logicalId) === true;
}

/** Whether the segment just replayed left such an op; clears the note for the next segment. */
export function takeLinkSkips(ctx: object): boolean {
  const any = (LINK_SKIPS.get(ctx)?.size ?? 0) > 0;
  LINK_SKIPS.delete(ctx);
  return any;
}
