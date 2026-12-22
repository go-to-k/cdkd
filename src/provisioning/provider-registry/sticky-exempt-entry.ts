import type { CcPhysicalIdContext } from '../sticky-exempt-physical-id.js';

export type StickyExemptMode = 'cc-broken' | 'sdk-coverage';

export interface StickyExemptEntry {
  mode: StickyExemptMode;
  physicalIdForm: string;
  issue: string;
  integFixture: string;
  normalizeCcPhysicalId?: (ccPhysicalId: string, ctx: CcPhysicalIdContext) => string;
  normalizerReadsAccountId?: true;
  ccIdentityAttribute?: string;
}
