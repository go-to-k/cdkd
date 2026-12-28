import type { RollbackJournalSegment } from '../../types/rollback-journal.js';
import type { ResourceState } from '../../types/state.js';
import { noteCarriedDeletedCopies } from './delete-first-readers.js';
import { noteRegeneratedSecrets } from './regenerated-scope.js';

/** What removed newer segments carried onto `segment`, noted before it replays. */
export function noteSegmentCarry(
  segment: Pick<RollbackJournalSegment, 'regeneratedSecrets' | 'deletedNewCopies'>,
  stateResources: Record<string, ResourceState>
): void {
  noteRegeneratedSecrets(segment.regeneratedSecrets ?? []);
  noteCarriedDeletedCopies(stateResources, segment.deletedNewCopies);
}
