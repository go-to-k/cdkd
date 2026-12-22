export type DeleteBlockerDisposition =
  | {
      readonly kind: 'handled';
      readonly site: string;
      readonly call: string;
      readonly test: {
        readonly file: string;
        readonly title: string;
        readonly caseLabel?: string;
      };
    }
  | {
      readonly kind: 'refused';
      readonly site: string;
      readonly message: string;
    }
  | {
      readonly kind: 'open';
      readonly issue: number;
    };

export interface DeleteBlocker {
  readonly blocker: string;
  readonly disposition: DeleteBlockerDisposition;
}

export type DeleteCall =
  | {
      readonly kind: 'sends';
      readonly command: string;
    }
  | {
      readonly kind: 'noop';
    }
  | {
      readonly kind: 'tested';
      readonly test: { readonly file: string; readonly title: string };
    };

export interface DeleteBlockerRow {
  readonly type: string;
  readonly source: string;
  readonly blockers: readonly DeleteBlocker[];
  readonly deleteCall?: DeleteCall;
  readonly beyondCfn?: readonly string[];
}

export const SCHEMA =
  'https://schema.cloudformation.us-east-1.amazonaws.com/CloudformationSchema.zip';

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

export function none(
  type: string,
  command: string,
  source: string,
  beyondCfn?: readonly string[]
): DeleteBlockerRow {
  return unblocked(type, { kind: 'sends', command }, source, beyondCfn);
}

export function noop(type: string, source: string): DeleteBlockerRow {
  return unblocked(type, { kind: 'noop' }, source);
}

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
