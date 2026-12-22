export type {
  OrphanRewrite,
  UnresolvableReference,
  OrphanRewriteResult,
  OrphanRewriteOptions,
} from './orphan-rewriter/types.js';
export { rewriteResourceReferences, rewriteReferencesInValue } from './orphan-rewriter/rewrite.js';
