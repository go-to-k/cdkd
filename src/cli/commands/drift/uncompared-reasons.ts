import type { NotComparedCause } from './outcome.js';

/**
 * `skipped` deliberately gets no per-resource line in the human report, only a count (plus
 * `--json`'s `skipped[]`): `Custom::*` entries are noise.
 */
export type UncomparedReason = NotComparedCause | 'unsupported' | 'skipped';

export type UncomparedKind = 'unknown' | 'byDesign';

/** Insertion order is emit order. */
export const UNCOMPARED_REASONS: Record<
  UncomparedReason,
  { kind: UncomparedKind; phrase: string }
> = {
  readFailed: {
    kind: 'unknown',
    phrase: 'not compared AT ALL: the read or comparison failed',
  },
  incompleteRead: {
    kind: 'unknown',
    phrase:
      'not compared AT ALL: AWS returned them without a property their type requires, as it does ' +
      'while it modifies a resource',
  },
  readAborted: {
    kind: 'unknown',
    phrase:
      'not compared AT ALL: never read, because the reads before them in the same stack ' +
      'kept failing',
  },
  unreadableRecord: {
    kind: 'unknown',
    phrase: 'not compared AT ALL: their state record is not readable as a resource',
  },
  unreadableMap: {
    kind: 'unknown',
    phrase: "not compared AT ALL: the record's whole 'resources' map is not readable",
  },
  baselineRefused: {
    kind: 'unknown',
    phrase: 'not compared AT ALL: a `cdkd import` run refused to capture their observed baseline',
  },
  unsupported: {
    kind: 'unknown',
    phrase: 'not compared AT ALL: their provider does not support drift detection yet',
  },
  refused: {
    kind: 'unknown',
    phrase:
      'only PARTIALLY compared: cdkd refused to resolve a dynamic reference their state records',
  },
  uncertifiedBaseline: {
    kind: 'unknown',
    phrase:
      'only PARTIALLY compared: their recorded baseline holds the redaction mask where cdkd ' +
      'could not tell which live value a secret reference became',
  },
  captureMissed: {
    kind: 'unknown',
    phrase:
      'only PARTIALLY compared: the read right after cdkd wrote them failed, or the deploy ' +
      'failed before recording them, so they have no observed baseline and only their template properties were compared',
  },
  propertyNotRead: {
    kind: 'unknown',
    phrase:
      'only PARTIALLY compared: a call that reads some of their properties failed, now or when ' +
      'their baseline was captured',
  },
  unresolvedToken: {
    kind: 'unknown',
    phrase:
      'only PARTIALLY compared: their state records a `{{resolve:...}}` spelling cdkd resolves ' +
      'for nobody, which no re-run can clear',
  },
  noEchoParameter: {
    kind: 'unknown',
    phrase:
      'only PARTIALLY compared: their state holds a NoEcho parameter value, or a custom ' +
      "resource's NoEcho attribute value, only as the redaction mask, which no re-run can clear",
  },
  maskedEcho: {
    kind: 'unknown',
    phrase:
      'only PARTIALLY compared: AWS echoes a secret into a property the template does not ' +
      'set, which their state holds only as the redaction mask, so no re-run can clear it',
  },
  derivedSecret: {
    kind: 'unknown',
    phrase:
      'only PARTIALLY compared: their state holds a secret value, or one built from a secret (an ' +
      'Fn::Split piece, an Fn::Base64 encoding, a join of several, an import from another stack) only as the redaction mask, which no re-run can clear',
  },
  secretInRecord: {
    kind: 'unknown',
    phrase:
      'only PARTIALLY compared: their state holds a name or a value the comparison needs only ' +
      'as a secret reference or the redaction mask, which no re-run can clear',
  },
  skipped: {
    kind: 'byDesign',
    phrase: 'not compared AT ALL: cdkd does not drift-check the type',
  },
};

export const ANY_OF_IT_COMPARED: Record<NotComparedCause, boolean> = {
  refused: true,
  unresolvedToken: true,
  uncertifiedBaseline: true,
  noEchoParameter: true,
  maskedEcho: true,
  derivedSecret: true,
  secretInRecord: true,
  captureMissed: true,
  propertyNotRead: true,
  readFailed: false,
  incompleteRead: false,
  readAborted: false,
  baselineRefused: false,
  unreadableRecord: false,
  unreadableMap: false,
};

/** Insertion order is emit order. */
export const UNCOMPARED_KIND_LEADS: Record<UncomparedKind, string> = {
  unknown: 'cdkd does not know whether these drifted',
  byDesign: 'Not drift-checked by cdkd at all, which is a coverage limit rather than uncertainty',
};
