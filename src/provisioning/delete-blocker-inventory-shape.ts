/**
 * The row shape of `DELETE_BLOCKER_INVENTORY` (`delete-blocker-inventory.ts`) and the builders its
 * row modules share (go-to-k/cdkd#6715, #7318). Data only.
 */

/** How cdkd meets one blocker. */
export type DeleteBlockerDisposition =
  | {
      /** `delete()` clears it first. */
      readonly kind: 'handled';
      /** The repo-relative file holding the preparation. */
      readonly site: string;
      /**
       * A literal in `site` naming the preparation (an SDK command, a
       * helper). The check reads the whole file outside comments and
       * imports, so prefer one only the delete path spells; the test title
       * is what pins the behavior.
       */
      readonly call: string;
      readonly test: {
        /** The repo-relative unit test file. */
        readonly file: string;
        /** The `it(...)` title, verbatim. */
        readonly title: string;
        /** For an `it.each` row: its case label, verbatim. */
        readonly caseLabel?: string;
      };
    }
  | {
      /** `delete()` refuses, naming the blocker and the next step. */
      readonly kind: 'refused';
      readonly site: string;
      /** Text the refusal carries, verbatim from `site`. */
      readonly message: string;
    }
  | {
      /** Not yet met; the issue tracks it. */
      readonly kind: 'open';
      readonly issue: number;
    };

export interface DeleteBlocker {
  /** What the handler removes or waits for. */
  readonly blocker: string;
  readonly disposition: DeleteBlockerDisposition;
}

/**
 * What `delete()` itself sends, for a row with no blockers (go-to-k/cdkd#7318):
 * a no-op or wrong delete there is what no blocker check sees (#7293).
 * `tests/unit/provisioning/delete-blocker-delete-call-7318.test.ts` runs each
 * registered provider's `delete()` against a stubbed SDK and checks it.
 */
export type DeleteCall =
  | {
      /** `delete()` sends this SDK command class (`DeleteTableCommand`). */
      readonly kind: 'sends';
      readonly command: string;
    }
  | {
      /**
       * `delete()` sends nothing, as CloudFormation's handler removes nothing;
       * the row's `source` says why. SHRINK-ONLY: the test pins the count.
       */
      readonly kind: 'noop';
    }
  | {
      /**
       * `delete()` sends no SDK command of its own (it delegates), so a unit
       * test pins it instead. SHRINK-ONLY: the test pins the count.
       */
      readonly kind: 'tested';
      readonly test: { readonly file: string; readonly title: string };
    };

export interface DeleteBlockerRow {
  readonly type: string;
  /** Where the handler's behavior was read (an https URL, then detail). */
  readonly source: string;
  /** Empty: the handler removes nothing before its delete. */
  readonly blockers: readonly DeleteBlocker[];
  /** Set exactly when `blockers` is empty. */
  readonly deleteCall?: DeleteCall;
  /** What cdkd's `delete()` removes that the handler does not, and why. */
  readonly beyondCfn?: readonly string[];
}

export const SCHEMA =
  'https://schema.cloudformation.us-east-1.amazonaws.com/CloudformationSchema.zip';

/** The registry schema's delete permissions for `type`, as evidence. */
export function perms(list: string): string {
  return `${SCHEMA} handlers.delete.permissions: ${list}`;
}

function unblocked(
  type: string,
  deleteCall: DeleteCall,
  source: string,
  beyondCfn?: readonly string[]
): DeleteBlockerRow {
  const row = { type, source, blockers: [], deleteCall };
  return beyondCfn ? { ...row, beyondCfn } : row;
}

/** A type whose handler removes nothing before its delete, which `command` is. */
export function none(
  type: string,
  command: string,
  source: string,
  beyondCfn?: readonly string[]
): DeleteBlockerRow {
  return unblocked(type, { kind: 'sends', command }, source, beyondCfn);
}

/** A type whose delete removes nothing in AWS, in CloudFormation as in cdkd. */
export function noop(type: string, source: string): DeleteBlockerRow {
  return unblocked(type, { kind: 'noop' }, source);
}

/** A type whose delete delegates rather than sending a command, pinned by a test. */
export function tested(
  type: string,
  source: string,
  file: string,
  title: string,
  beyondCfn?: readonly string[]
): DeleteBlockerRow {
  return unblocked(type, { kind: 'tested', test: { file, title } }, source, beyondCfn);
}

export function handled(
  blocker: string,
  site: string,
  call: string,
  file: string,
  title: string,
  caseLabel?: string
): DeleteBlocker {
  const test = caseLabel ? { file, title, caseLabel } : { file, title };
  return { blocker, disposition: { kind: 'handled', site, call, test } };
}

export function refused(blocker: string, site: string, message: string): DeleteBlocker {
  return { blocker, disposition: { kind: 'refused', site, message } };
}

export const P = 'src/provisioning/providers/';
export const T = 'tests/unit/provisioning/';
