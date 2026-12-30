import type { ProvenLink } from '../../types/rollback-journal.js';
import { recreatedTokenOf } from '../../types/state/incarnation.js';
import type { ResourceState } from '../../types/state.js';

/** The links leaving `fromId` for one logical id: this run's and the journal's. */
export type LinksFrom = (fromId: string) => readonly ProvenLink[];

/**
 * Whether the links prove `record`'s copy descends from `fromId` through reversals that ran
 * (#9741): the last hop's token is the one the record carries, and each later hop was re-created
 * from a record carrying the hop before it. Ids recur, so an id alone proves nothing. Called where
 * the op acts, never ahead of it.
 */
export function vouches(
  linksFrom: LinksFrom,
  fromId: string,
  record: Pick<ResourceState, 'physicalId' | 'incarnation'> | undefined
): boolean {
  const token = recreatedTokenOf(record);
  if (token === undefined || record === undefined) return false;
  const seen = new Set<string>();
  const frontier: { id: string; token?: string }[] = [{ id: fromId }];
  while (frontier.length > 0) {
    const hop = frontier.pop()!;
    for (const link of linksFrom(hop.id)) {
      if (hop.token !== undefined && link.prevToken !== hop.token) continue;
      if (link.to === record.physicalId && link.token === token) return true;
      if (seen.has(link.token)) continue;
      seen.add(link.token);
      frontier.push({ id: link.to, token: link.token });
    }
  }
  return false;
}

/** Whether any link of the logical id names `copyId`, whether or not it vouches. */
export function linkNames(linksFrom: LinksFrom, fromId: string, copyId: string): boolean {
  const seen = new Set<string>([fromId]);
  const frontier = [fromId];
  while (frontier.length > 0) {
    for (const link of linksFrom(frontier.pop()!)) {
      if (link.to === copyId) return true;
      if (seen.has(link.to)) continue;
      seen.add(link.to);
      frontier.push(link.to);
    }
  }
  return false;
}
