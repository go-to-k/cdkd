import {
  safeMoveKey,
  type RecreatedLink,
  type RecreatedLinks,
  type RestoredMoves,
} from '../../types/rollback-journal.js';
import type { ResourceState } from '../../types/state.js';
import {
  isSameIdentityValue,
  physicalIdIsIdentity,
  RECREATED_COPY_IDENTITY_TYPES,
} from '../recorded-identity-attributes.js';
import type { CompletedOperation } from './types.js';
import { recordedIdentityId } from '../../provisioning/recorded-identity.js';
import { SURVIVOR_IDENTITY_ATTRIBUTES } from '../recorded-identity-attributes.js';

type Moves = ReadonlyMap<string, ReadonlyMap<string, string>>;

/** A re-create link; `inRun`: this run's own create made `to`, so it needs no read. */
export interface VouchLink extends RecreatedLink {
  inRun: boolean;
}

/** What one live read answered for a record's id; `identity` undefined: gone or no answer. */
interface LiveRead {
  physicalId: string;
  identity: string | undefined;
}

const LINKS = new WeakMap<Moves, Map<string, VouchLink[]>>();
const LIVE = new WeakMap<Moves, Map<string, LiveRead>>();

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

/** A re-create of this run, with what its create returned and the copy it re-created. */
export function noteRunLink(moves: Moves, logicalId: string, link: RecreatedLink): void {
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

/** A self-link carries only an identity; the parser refuses an unsafe id. */
function savable(link: RecreatedLink): boolean {
  if (link.from === '' || link.to === '' || !safeMoveKey(link.from) || !safeMoveKey(link.to)) {
    return false;
  }
  return link.from !== link.to || link.identity !== undefined;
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

export type VouchVerdict = 'vouched' | 'needs-read' | 'no';

/**
 * Whether a chain of re-create links proves `record`'s copy descends from `fromId`. A
 * chain ending in this run's create, or at an id AWS minted, vouches; one ending in an earlier
 * run's link vouches only when one live read of the id answered the identity its create returned.
 */
export function vouches(
  moves: Moves,
  logicalId: string,
  fromId: string,
  record: ResourceState
): VouchVerdict {
  const links = LINKS.get(moves)?.get(logicalId) ?? [];
  const chains = chainsTo(links, fromId, record.physicalId, record);
  if (chains.length === 0) return 'no';
  if (chains.some((chain) => chain.at(-1)!.inRun) || minted(record, record.physicalId)) {
    return 'vouched';
  }
  if (!Object.hasOwn(RECREATED_COPY_IDENTITY_TYPES, record.resourceType)) return 'no';
  const expected = chains
    .map((chain) => chain.at(-1)!.identity)
    .filter((identity): identity is string => identity !== undefined);
  if (expected.length === 0) return 'no';
  const live = LIVE.get(moves)?.get(logicalId);
  if (live === undefined || live.physicalId !== record.physicalId) return 'needs-read';
  return live.identity !== undefined &&
    expected.some((identity) => isSameIdentityValue(identity, live.identity!))
    ? 'vouched'
    : 'no';
}

/**
 * The identities an act on `record`'s copy must still find right before it sends, when only an
 * earlier run's link allows it; undefined when this run's create or a minted id does.
 */
export function crossRunIdentities(
  moves: Moves,
  logicalId: string,
  fromId: string,
  record: ResourceState
): readonly string[] | undefined {
  if (vouches(moves, logicalId, fromId, record) !== 'vouched') return undefined;
  const chains = chainsTo(
    LINKS.get(moves)?.get(logicalId) ?? [],
    fromId,
    record.physicalId,
    record
  );
  if (chains.some((chain) => chain.at(-1)!.inRun) || minted(record, record.physicalId)) {
    return undefined;
  }
  const expected = chains
    .map((chain) => chain.at(-1)!.identity)
    .filter((identity): identity is string => identity !== undefined);
  return expected.length > 0 ? expected : undefined;
}

/**
 * An earlier run re-created the copy under the op's own id: the identities its creates returned,
 * which the act on that id must still find right before it sends. Undefined when this run made the
 * copy, or no such link carries an identity.
 */
export function selfLinkIdentities(
  moves: Moves,
  logicalId: string,
  record: ResourceState
): readonly string[] | undefined {
  if (!Object.hasOwn(RECREATED_COPY_IDENTITY_TYPES, record.resourceType)) return undefined;
  const id = record.physicalId;
  const own = (LINKS.get(moves)?.get(logicalId) ?? []).filter(
    (link) => link.from === id && link.to === id
  );
  if (own.some((link) => link.inRun)) return undefined;
  const expected = own
    .map((link) => link.identity)
    .filter((identity): identity is string => identity !== undefined);
  return expected.length > 0 ? expected : undefined;
}

/** Whether this segment's live read was sent for `physicalId` as the logical id's record. */
export function liveReadMade(moves: Moves, logicalId: string, physicalId: string): boolean {
  return LIVE.get(moves)?.get(logicalId)?.physicalId === physicalId;
}

/** The ids an op's links start from: its own copy, and for a replacement the copy before it. */
export function linkFroms(op: Pick<CompletedOperation, 'physicalId' | 'previousState'>): string[] {
  return [op.physicalId, op.previousState?.physicalId].filter(
    (id): id is string => typeof id === 'string' && id !== ''
  );
}

/**
 * A journal driver's call at a segment's start, before its preflights: one live read for each
 * logical id whose record only an earlier run's link can tie to an op's copy. The preflights and
 * the acts then ask `vouches` with the same answer. A read that fails or times out answers
 * nothing, and a run that never called this reads nothing: the op skips.
 */
export async function verifyCarriedCopies(
  moves: Moves,
  operations: readonly CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  readIdentity: (record: ResourceState, logicalId: string) => Promise<string | undefined>,
  isInterrupted?: () => boolean
): Promise<void> {
  // Each segment reads anew: an answer is good only near the acts it allows.
  const live = new Map<string, LiveRead>();
  LIVE.set(moves, live);
  for (const op of operations) {
    if (isInterrupted?.() === true) return;
    const record = Object.hasOwn(stateResources, op.logicalId)
      ? stateResources[op.logicalId]
      : undefined;
    if (record === undefined || typeof record.physicalId !== 'string') continue;
    if (live.get(op.logicalId)?.physicalId === record.physicalId) continue;
    const needs = linkFroms(op).some(
      (from) =>
        from !== record.physicalId && vouches(moves, op.logicalId, from, record) === 'needs-read'
    );
    if (!needs) continue;
    const identity = await readIdentity(record, op.logicalId);
    live.set(op.logicalId, { physicalId: record.physicalId, identity });
  }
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
  created: { copyIdentity?: string | undefined; attributes?: Record<string, unknown> | undefined },
  replaced: { attributes?: Record<string, unknown> | undefined } | undefined
): { identity?: string; replacedIdentity?: string } {
  const identity = created.copyIdentity ?? recordedIdentityOf(resourceType, created.attributes);
  const replacedIdentity = recordedIdentityOf(resourceType, replaced?.attributes);
  return {
    ...(identity !== undefined && identity !== '' && { identity }),
    ...(replacedIdentity !== undefined && replacedIdentity !== '' && { replacedIdentity }),
  };
}
