import type { StackState, SupersededResourceRecord } from '../../types/state.js';

export interface OrphanRewrite {
  logicalId: string;
  path: string;
  kind: 'ref' | 'getAtt' | 'sub' | 'dependency';
  before: unknown;
  after: unknown;
  orphanLogicalId: string;
}

export interface UnresolvableReference {
  logicalId: string;
  path: string;
  orphanLogicalId: string;
  attribute: string;
  reason: string;
}

export interface OrphanRewriteResult {
  state: StackState;
  rewrites: OrphanRewrite[];
  unresolvable: UnresolvableReference[];
  /** Old copies of the orphaned resources the state no longer lists: they stay in AWS. */
  releasedOldCopies: SupersededResourceRecord[];
}

export interface OrphanRewriteOptions {
  force?: boolean;
}
