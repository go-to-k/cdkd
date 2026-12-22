/**
 * Detection only, never adopt or delete: nothing in a listing attributes a resource to this
 * create.
 */

import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import type { MaskedLogSinks } from '../masked-retry-logger.js';
import type { PasteableAwsCommand, pasteableAwsCommand } from '../replacement-protection-advice.js';
import { ambiguousAttemptLead, type AmbiguousCreateWindow } from './ambiguous-create.js';

export async function orphanCommandRegionArg(
  client: { config: { region: () => Promise<string> } },
  aws: ReturnType<typeof pasteableAwsCommand>
): Promise<PasteableAwsCommand> {
  let region: string | undefined;
  try {
    region = await client.config.region();
  } catch {
    region = undefined;
  }
  return region ? aws` --region ${region}` : aws``;
}

export const MAX_ORPHAN_LIST_PAGES = 20;

const MAX_REPORTED_ORPHANS = 5;

export interface OrphanLookup {
  readonly action: string;
  readonly service?: string;
  readonly listAction: string;
  readonly subject: string;
  readonly noun: string;
  readonly list: () => Promise<OrphanIds>;
  readonly inspect: (id: string) => string;
  /**
   * Set only when list filters by the attempt's creation window; otherwise no delete command may
   * be offered.
   */
  readonly remove?: (id: string) => string;
  readonly removeVerb?: string;
  readonly afterward?: string;
}

export interface OrphanIds {
  readonly ids: string[];
  readonly truncated: boolean;
}

export async function collectOrphanIds<T>(
  fetchPage: (token: string | undefined) => Promise<{ items: T[]; next: string | undefined }>,
  keep: (item: T) => string | undefined
): Promise<OrphanIds> {
  const ids: string[] = [];
  let token: string | undefined;
  let pages = 0;
  do {
    const page = await fetchPage(token);
    for (const item of page.items) {
      const id = keep(item);
      if (id !== undefined) ids.push(id);
    }
    token = page.next;
    pages++;
  } while (token && pages < MAX_ORPHAN_LIST_PAGES);
  return { ids, truncated: Boolean(token) };
}

/** Must never fail a deploy: every failure warns and returns. */
export async function reportPossibleOrphans(
  logicalId: string,
  window: AmbiguousCreateWindow,
  log: MaskedLogSinks,
  lookup: OrphanLookup
): Promise<void> {
  const since = new Date(window.floorMs).toISOString();
  const until = new Date(window.ceilingMs).toISOString();
  const remove = lookup.remove;
  const service = lookup.service ?? 'API Gateway';
  const afterward =
    window.replayedInSend === true
      ? 'cdkd recorded the one the create returned.'
      : (lookup.afterward ?? 'Creating a new one now.');
  const lead = ambiguousAttemptLead(lookup.action, logicalId, window);
  const when = remove !== undefined ? `between ${since} and ${until}` : `at ${since}`;
  let found: OrphanIds;
  try {
    found = await lookup.list();
  } catch (error) {
    const failure = describeAwsFailure(error);
    log.debug(`${lookup.listAction} failed with: ${log.value(failure.detail)}`);
    log.warn(
      `${lead} (${when}), so ${service} may have created ${lookup.subject} that no cdkd state records, and cdkd could not look for it (${lookup.listAction}: ${failure.summary}). ${window.replayedInSend === true ? 'Check' : 'Creating it again; check'} for a duplicate.`
    );
    return;
  }

  const incomplete = found.truncated
    ? ` The search was incomplete: the list was cut at ${MAX_ORPHAN_LIST_PAGES} pages.`
    : '';
  if (found.ids.length === 0) {
    const line = `No listed ${lookup.noun} matching ${lookup.subject} is unrecorded by this deploy, so the listing shows no orphan of the ${window.replayedInSend === true ? 'replayed' : 'earlier ambiguous'} ${lookup.action} attempt for ${logicalId} (${when}).${incomplete}`;
    if (found.truncated) {
      log.warn(line);
    } else {
      log.debug(line);
    }
    return;
  }

  const shown = found.ids.slice(0, MAX_REPORTED_ORPHANS);
  const more = found.ids.length > shown.length ? ', ...' : '';
  const inspect = [...new Set(shown.map((id) => lookup.inspect(id)))].join(' ; ');
  if (remove !== undefined) {
    const deletion = [...new Set(shown.map((id) => remove(id)))].join(' ; ');
    log.warn(
      `${lead}, and ${service} may have created ${lookup.subject} then that no cdkd state records. ${found.ids.length} ${lookup.noun} were created ${when} that this deploy did not record: ${shown.join(', ')}${more}. cdkd does not adopt or delete them: nothing listed proves which deploy created one. ${afterward} First inspect each candidate: ${inspect}. Only after confirming one is this deploy's orphan and not another deploy's, ${lookup.removeVerb ?? 'delete it'}: ${deletion}.${incomplete}`
    );
    return;
  }
  log.warn(
    `${lead} (${when}), and ${service} may have created ${lookup.subject} then that no cdkd state records. ${found.ids.length} ${lookup.noun} match that this deploy did not record: ${shown.join(', ')}${more}. ${service} reports no creation time for them, so any of them may instead be this stack's own recorded one, another stack's, or older than this deploy; cdkd does not adopt or delete them. ${afterward} Inspect each before deleting anything: ${inspect}.${incomplete}`
  );
}
