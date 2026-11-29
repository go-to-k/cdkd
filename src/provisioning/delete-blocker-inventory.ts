/**
 * What CloudFormation's delete handler removes, or waits for, BEFORE it
 * deletes a resource of each SDK-provider type, and how cdkd's `delete()`
 * meets each one (go-to-k/cdkd#6715).
 *
 * A "blocker" is something the plain delete call refuses over, or leaves
 * behind, that the handler clears first: attachments, replica regions,
 * running instances, targets. A provider whose `delete()` sends only the
 * plain call fails, or leaves the resource, where the AWS CDK CLI succeeds
 * (#6466, #5323). Data a handler REFUSES over (a non-empty bucket) is not a
 * blocker: the parity there is the refusal.
 *
 * Every registered SDK-provider type is a row (in the `delete-blocker-rows-*`
 * modules) or on {@link UNAUDITED_DELETE_BLOCKER_TYPES}; `tests/unit/
 * provisioning/delete-blocker-inventory.test.ts` enforces it, and checks each
 * `handled` blocker's site and unit test exist. A row with no blockers names
 * the SDK command its `delete()` sends (`DeleteCall`), which
 * `delete-blocker-delete-call-7318.test.ts` checks against the registered
 * provider (#7318). Adding a provider means reading its type's handler and
 * adding a row.
 *
 * Evidence, strongest first: the handler source where it is open
 * (`aws-cloudformation/aws-cloudformation-resource-providers-*`), the
 * registry schema's `handlers.delete.permissions` (a removal permission the
 * handler holds is a removal it can make; one it lacks is one it cannot), and
 * the service API reference for the delete call's precondition. A permission
 * list cannot show a delete-call PARAMETER that clears a blocker
 * (`ForceDelete`, `EnforceConsumerDeletion`), so a type whose delete call has
 * one is settled by its API reference or left unaudited.
 *
 * Preparation never removes more than the handler does unless the row's
 * `beyondCfn` says what and why.
 *
 * Data only; nothing on the deploy or destroy path imports it.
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

/**
 * Types not yet audited. SHRINK-ONLY: the test pins its length, so a new
 * provider cannot join it unnoticed. Empty since #6751's live probes.
 */
export const UNAUDITED_DELETE_BLOCKER_TYPES: readonly string[] = [];

export const DELETE_BLOCKER_INVENTORY: readonly DeleteBlockerRow[] = [
  ...STORAGE_ROWS,
  ...SERVICE_ROWS,
];
