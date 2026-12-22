import type { StackState } from '../../types/state.js';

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
}

export interface OrphanRewriteOptions {
  force?: boolean;
}
