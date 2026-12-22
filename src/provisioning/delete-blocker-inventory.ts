/**
 * delete() preparation must not remove more than CloudFormation's handler does, unless the row's
 * beyondCfn says what and why.
 */

import type { DeleteBlockerRow } from './delete-blocker-inventory-shape.js';
import { STORAGE_ROWS } from './delete-blocker-rows-storage.js';
import { SERVICE_ROWS } from './delete-blocker-rows-services.js';

export type {
  DeleteBlocker,
  DeleteBlockerDisposition,
  DeleteBlockerRow,
  DeleteCall,
} from './delete-blocker-inventory-shape.js';

export const UNAUDITED_DELETE_BLOCKER_TYPES: readonly string[] = [];

export const DELETE_BLOCKER_INVENTORY: readonly DeleteBlockerRow[] = [
  ...STORAGE_ROWS,
  ...SERVICE_ROWS,
];
