import type { WithheldMembers } from './withheld-members.js';
import type { CrossStackWriters } from '../../../deployment/cross-stack-writers.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import type { PropertyDrift } from '../../../analyzer/drift-calculator.js';
import type { ProducerRegionEvidence } from '../../../deployment/producer-regions-scope.js';
import type { RecordedSecretValues } from '../../../deployment/secret-redaction.js';
import type { StackState } from '../../../types/state.js';
import type { SecretPathSet } from './secret-resolution.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../retire-cfn-stack.js';
import {
  ANY_OF_IT_COMPARED,
  UNCOMPARED_KIND_LEADS,
  UNCOMPARED_REASONS,
  type UncomparedKind,
  type UncomparedReason,
} from './uncompared-reasons.js';

export { ANY_OF_IT_COMPARED, UNCOMPARED_REASONS };
export type { UncomparedReason };

export type NotComparedCause =
  | 'refused'
  | 'unresolvedToken'
  | 'readFailed'
  | 'incompleteRead'
  | 'readAborted'
  | 'baselineRefused'
  | 'uncertifiedBaseline'
  | 'noEchoParameter'
  | 'maskedEcho'
  | 'derivedSecret'
  | 'secretInRecord'
  | 'unreadableRecord'
  | 'unreadableMap'
  | 'captureMissed'
  | 'propertyNotRead';

/** A fixed historical boundary: do not bind it to the current state schema version. */
export const PRE_V10_BASELINE_WARNING_FLOOR = 10;

export type DriftOutcome =
  | {
      kind: 'drifted';
      logicalId: string;
      resourceType: string;
      changes: PropertyDrift[];
      /** Deliberately unredacted for `provider.update`; never print or persist it raw. */
      awsProperties: Record<string, unknown>;
      /** The record with the values of its references where they are proven; as raw as `awsProperties`. */
      resolvedRecord?: Record<string, unknown>;
      withheld?: WithheldMembers;
      /** Properties a new baseline takes from the record, as AWS may show a moved secret there. */
      recordedInstead?: ReadonlyArray<readonly [key: string, value: unknown]>;
      /** Declared keys an older baseline lacks and the provider's pair step completes. */
      providerKeys?: readonly string[];
      /** Masks the first key of a readback path that may show a secret which left its place. */
      withoutStrayKeys?: (path: string) => string;
      secrets: RecordedSecretValues;
      /** Display-only masking: `changes` stays raw because --accept writes `awsValue` into state. */
      printingNeedles?: RecordedSecretValues;
      /**
       * Do not re-derive by comparing with SECRET_MASK: a real value can be `***`, and masked
       * paths would be missed.
       */
      maskedPaths: SecretPathSet;
      /**
       * Never in `changes`; --revert sends the live subtree at these paths so the mask never
       * reaches AWS.
       */
      uncertifiedPaths: string[];
      noEchoParameterPaths?: string[];
      maskedEchoPaths?: string[];
      derivedSecretPaths?: string[];
      /**
       * True when `secrets` cannot name every secret position; `notComparedCause` holds one cause
       * and can hide this.
       */
      secretsIncomplete: boolean;
      notComparedCause: NotComparedCause | undefined;
      /** The keys behind `propertyNotRead`. */
      unreadKeys?: readonly string[];
    }
  | { kind: 'clean'; logicalId: string; resourceType: string }
  | {
      kind: 'notCompared';
      logicalId: string;
      resourceType: string;
      notComparedCause: NotComparedCause;
      /** The keys behind `incompleteRead`. */
      unreadKeys?: readonly string[];
    }
  | { kind: 'unsupported'; logicalId: string; resourceType: string }
  | {
      kind: 'deleted';
      logicalId: string;
      resourceType: string;
      nestedStackRecordMissing?: true;
    }
  | { kind: 'skipped'; logicalId: string; resourceType: string };

export type DriftedOutcome = Extract<DriftOutcome, { kind: 'drifted' }>;

type NotComparedOutcome = Extract<DriftOutcome, { kind: 'drifted' | 'notCompared' }>;

export function matchOutcome<T>(
  outcome: DriftOutcome,
  handlers: { [K in DriftOutcome['kind']]: (outcome: Extract<DriftOutcome, { kind: K }>) => T }
): T {
  return (handlers[outcome.kind] as (o: DriftOutcome) => T)(outcome);
}

export interface StackDriftReport {
  stackName: string;
  region: string;
  outcomes: DriftOutcome[];
  state: StackState;
  etag: string;
  migrationPending: boolean;
  /** Never put property values or readbacks here; these go into the `--json` payload. */
  warnings: string[];
  producerRegions: ProducerRegionEvidence;
  crossStackWriters?: CrossStackWriters;
}

export class DriftDetectedError extends CdkdError {
  readonly silent: boolean = true;

  constructor() {
    super('drift detected', 'DRIFT_DETECTED');
    this.name = 'DriftDetectedError';
    Object.setPrototypeOf(this, DriftDetectedError.prototype);
  }
}

export class DriftComparisonIncompleteError extends CdkdError {
  readonly silent: boolean = true;
  readonly exitCode: number = 2;

  constructor() {
    super('drift comparison incomplete', 'DRIFT_COMPARISON_INCOMPLETE');
    this.name = 'DriftComparisonIncompleteError';
    Object.setPrototypeOf(this, DriftComparisonIncompleteError.prototype);
  }
}

export function notComparedOutcomes(
  report: StackDriftReport
): Array<{ outcome: NotComparedOutcome; cause: NotComparedCause }> {
  return report.outcomes.flatMap((o) =>
    matchOutcome<Array<{ outcome: NotComparedOutcome; cause: NotComparedCause }>>(o, {
      drifted: (d) =>
        d.notComparedCause === undefined ? [] : [{ outcome: d, cause: d.notComparedCause }],
      notCompared: (n) => [{ outcome: n, cause: n.notComparedCause }],
      clean: () => [],
      unsupported: () => [],
      skipped: () => [],
      deleted: () => [],
    })
  );
}

export function outcomeExitSignal(outcome: DriftOutcome): 'drifted' | 'incomplete' | 'none' {
  return matchOutcome<'drifted' | 'incomplete' | 'none'>(outcome, {
    drifted: () => 'drifted',
    // Exclude the exit-0 causes rather than list the others, so a new cause defaults to non-zero.
    notCompared: (n) =>
      n.notComparedCause === 'unresolvedToken' ||
      n.notComparedCause === 'noEchoParameter' ||
      n.notComparedCause === 'maskedEcho' ||
      n.notComparedCause === 'derivedSecret' ||
      n.notComparedCause === 'secretInRecord'
        ? 'none'
        : 'incomplete',
    clean: () => 'none',
    unsupported: () => 'incomplete',
    skipped: () => 'none',
    deleted: () => 'drifted',
  });
}

function uncomparedTally(reports: StackDriftReport[]): Map<UncomparedReason, number> {
  const tally = new Map<UncomparedReason, number>();
  const bump = (reason: UncomparedReason): void => {
    tally.set(reason, (tally.get(reason) ?? 0) + 1);
  };
  for (const report of reports) {
    for (const { cause } of notComparedOutcomes(report)) {
      bump(cause);
    }
    for (const outcome of report.outcomes) {
      matchOutcome<void>(outcome, {
        drifted: () => {},
        clean: () => {},
        notCompared: () => {},
        unsupported: () => bump('unsupported'),
        skipped: (sk) => {
          if (sk.resourceType !== NESTED_STACK_RESOURCE_TYPE) bump('skipped');
        },
        deleted: () => {},
      });
    }
  }
  return tally;
}

/** Message only: the --accept/--revert exit code deliberately stays 0 on an incomplete comparison. */
export function incompleteRemediationMessage(
  reports: StackDriftReport[],
  mode: 'accept' | 'revert'
): string[] {
  const tally = uncomparedTally(reports);
  const total = reports.reduce((n, report) => n + report.outcomes.length, 0);
  const uncompared = [...tally.values()].reduce((a, b) => a + b, 0);
  const kinds = Object.keys(UNCOMPARED_KIND_LEADS) as UncomparedKind[];
  const reasons = Object.keys(UNCOMPARED_REASONS) as UncomparedReason[];
  const groups = kinds.flatMap((kind) => {
    const parts = reasons
      .filter((reason) => UNCOMPARED_REASONS[reason].kind === kind && (tally.get(reason) ?? 0) > 0)
      .map((reason) => `${tally.get(reason)} ${UNCOMPARED_REASONS[reason].phrase}`);
    return parts.length === 0 ? [] : [`${UNCOMPARED_KIND_LEADS[kind]} — ${parts.join('; ')}.`];
  });
  return [
    `Comparison INCOMPLETE — nothing to ${mode}, and that is NOT a clean bill of health: ` +
      `${uncompared} of ${total} resource(s) could not be compared.`,
    ...groups,
    `Re-run ${proseQuoted(cdkdRemedy('cdkd drift'))} without --${mode} to see which resources and why — a detection-only ` +
      `run exits 2 while a comparison is incomplete.`,
  ];
}
