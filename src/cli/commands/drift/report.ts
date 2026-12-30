import { Option } from 'commander';
import { parseStackRegion } from '../../options.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../retire-cfn-stack.js';
import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import {
  truncateCodePoints,
  safeMsg,
  STACK_REF_MAX_CODE_POINTS,
  IDENT_MAX_CODE_POINTS,
  SAFE_MSG_ALTERED_CHAR,
  isPasteableIdent,
} from '../../../utils/display-safe.js';
import { shellQuote } from '../../../state/lock-contention-message.js';
import {
  type RecordedSecretValues,
  hasMaskableValues,
  maskSecretsInText,
} from '../../../deployment/secret-redaction.js';
import {
  type StackDriftReport,
  type DriftedOutcome,
  type DriftOutcome,
  matchOutcome,
  notComparedOutcomes,
  ANY_OF_IT_COMPARED,
  UNCOMPARED_REASONS,
  type UncomparedReason,
  type NotComparedCause,
} from './outcome.js';
import { nestedRecordMissingClause } from './command.js';
import { notComparedReason } from './read-failure.js';
import { unsettledRowsOf } from './report-json.js';
import { writeStdout } from '../../../utils/terminal-write.js';

/**
 * Caps length only; callers sanitize with safeMsg. Do not trim: padding in a value can be real
 * drift.
 */
export function reportIdent(value: string, maxCodePoints: number): string {
  const { text, truncated } = truncateCodePoints(value, maxCodePoints);
  return truncated ? `${text}...` : text;
}

export function reportHeading(report: StackDriftReport): string {
  return safeMsg`${reportIdent(report.stackName, STACK_REF_MAX_CODE_POINTS)} (${reportIdent(report.region, IDENT_MAX_CODE_POINTS)})`;
}

export function reportResource(outcome: { logicalId: string; resourceType: string }): string {
  return safeMsg`${reportIdent(outcome.logicalId, IDENT_MAX_CODE_POINTS)} (${reportIdent(outcome.resourceType, IDENT_MAX_CODE_POINTS)})`;
}

/**
 * With the `u` flag the surrogate range matches only lone surrogates, which UTF-8 output would
 * turn into U+FFFD.
 */
const ALTERED_BY_SAFE_MSG = new RegExp(`${SAFE_MSG_ALTERED_CHAR.source}|[\\uD800-\\uDFFF]`, 'u');

/**
 * JSON.stringify leaves DEL, C1, U+2028/9 and bidi overrides literal, and safeMsg would turn them
 * into spaces.
 */
function escapeJsonLiterals(json: string): string {
  return json.replace(
    new RegExp(SAFE_MSG_ALTERED_CHAR.source, 'g'),
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

/** A leading `"` is quoted too, so a value spelling a quoted string cannot pass for one. */
function reportValue(value: unknown): string {
  if (typeof value !== 'string') return escapeJsonLiterals(formatScalar(value));
  if (value === value.trim() && !value.startsWith('"') && !ALTERED_BY_SAFE_MSG.test(value)) {
    return value;
  }
  return escapeJsonLiterals(JSON.stringify(value));
}

export function displayDriftValue(
  outcome: { readonly printingNeedles?: RecordedSecretValues },
  value: unknown
): unknown {
  const bag = outcome.printingNeedles;
  if (bag === undefined || !hasMaskableValues(bag)) return value;
  return maskDriftDisplayLeaves(value, (text) => maskSecretsInText(text, bag));
}

export function displayDriftPath(
  outcome: {
    readonly printingNeedles?: RecordedSecretValues;
    readonly withoutStrayKeys?: (path: string) => string;
  },
  path: string
): string {
  const shown = outcome.withoutStrayKeys?.(path) ?? path;
  const bag = outcome.printingNeedles;
  if (bag === undefined || !hasMaskableValues(bag)) return shown;
  return maskSecretsInText(shown, bag);
}

function maskDriftDisplayLeaves(value: unknown, mask: (text: string) => string): unknown {
  if (typeof value === 'string') return mask(value);
  if (Array.isArray(value)) return value.map((entry) => maskDriftDisplayLeaves(entry, mask));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = nullPrototypeRecord<unknown>();
    const entries = Object.entries(value as Record<string, unknown>);
    // Keys that print unchanged are claimed first, so a masked key never displaces one.
    const taken = new Set(entries.map(([key]) => key).filter((key) => mask(key) === key));
    for (const [key, entry] of entries) {
      let shown = mask(key);
      if (shown !== key) {
        for (let n = 2; taken.has(shown); n++) shown = `${mask(key)}#${n}`;
        taken.add(shown);
      }
      out[shown] = maskDriftDisplayLeaves(entry, mask);
    }
    return out;
  }
  return value;
}

/** Never trim or cap the value: drift may differ only in edge whitespace or a control character. */
function reportChangeLine(sign: '-' | '+', path: string, value: unknown): string {
  return safeMsg`    ${sign} ${reportIdent(path, IDENT_MAX_CODE_POINTS)}: ${reportValue(value)}\n`;
}

/**
 * A caller that masks the path must mask the raw text first, so capping or sanitizing cannot split
 * a secret.
 */
export function reportPath(path: string): string {
  return safeMsg`${reportIdent(path, IDENT_MAX_CODE_POINTS)}`;
}

const PLAN_ARROW = '→';

/** Not ASCII `->`: pasted into a shell it redirects onto the next word and can truncate a file. */
export function reportPlanChangeLine(path: string, from: unknown, to: unknown): string {
  return safeMsg`    ${reportIdent(path, IDENT_MAX_CODE_POINTS)}: ${reportPlanValue(from)} ${PLAN_ARROW} ${reportPlanValue(to)}\n`;
}

export function reportPlanRemovalLine(path: string, from: unknown): string {
  return safeMsg`    ${reportIdent(path, IDENT_MAX_CODE_POINTS)}: ${reportPlanValue(from)} ${PLAN_ARROW} (property removed)\n`;
}

/** Covers look-alike arrows too, so no unquoted value can read as the separator. */
const PLAN_ARROW_LIKE =
  /->|[\u2190-\u21FF\u2794-\u27BF\u27F0-\u27FF\u2900-\u297F\u2B00-\u2BFF\u{1F800}-\u{1F8FF}\uFFE9-\uFFEC]/u;

export function reportPlanValue(value: unknown): string {
  if (typeof value === 'string' && PLAN_ARROW_LIKE.test(value)) {
    return escapeJsonLiterals(JSON.stringify(value));
  }
  return reportValue(value);
}

/**
 * stdout writes bypass the logger's sanitizing sink: every state or AWS value must go through
 * safeMsg.
 */
export function writeHumanReport(reports: StackDriftReport[]): void {
  for (const report of reports) {
    const drifted: DriftedOutcome[] = [];
    const deleted: Array<Extract<DriftOutcome, { kind: 'deleted' }>> = [];
    const unsupported: Array<Extract<DriftOutcome, { kind: 'unsupported' }>> = [];
    let inspectedCount = 0;
    let skippedCount = 0;
    let nestedCoveredCount = 0;
    // Count `inspected` up per arm, so a new outcome variant is not silently counted as checked.
    for (const o of report.outcomes) {
      matchOutcome<void>(o, {
        drifted: (d) => {
          drifted.push(d);
          inspectedCount += 1;
        },
        unsupported: (u) => {
          unsupported.push(u);
        },
        skipped: (sk) => {
          skippedCount += 1;
          if (sk.resourceType === NESTED_STACK_RESOURCE_TYPE) nestedCoveredCount += 1;
        },
        clean: () => {
          inspectedCount += 1;
        },
        notCompared: () => {
          inspectedCount += 1;
        },
        deleted: (del) => {
          deleted.push(del);
          inspectedCount += 1;
        },
      });
    }
    const inspected = inspectedCount;
    const notCompared = notComparedOutcomes(report);
    const checked = inspected - notCompared.length;
    const customExcluded = skippedCount - nestedCoveredCount;
    const customExcludedClause =
      customExcluded > 0
        ? ` — excludes ${customExcluded} custom resource${customExcluded === 1 ? '' : 's'}, ` +
          `which cdkd does not drift-check`
        : '';

    if (drifted.length === 0 && deleted.length === 0) {
      // The glyph answers "was everything compared", not what the exit code is.
      if (
        notCompared.length === 0 &&
        nestedCoveredCount > 0 &&
        nestedCoveredCount === report.outcomes.length
      ) {
        writeStdout(
          `✓ ${reportHeading(report)}: no drift detected here — ` +
            `${nestedCoveredCount} nested stack${nestedCoveredCount === 1 ? '' : 's'}, ` +
            `each checked in its own block\n`
        );
      } else if (notCompared.length === 0 && checked === 0 && report.outcomes.length > 0) {
        writeStdout(
          `⚠ ${reportHeading(report)}: no drift detected, but NOTHING was ` +
            `compared — 0 of ${report.outcomes.length} ` +
            `resource${report.outcomes.length === 1 ? '' : 's'} checked ` +
            `(${unsupported.length} unsupported, ${skippedCount} skipped)\n`
        );
      } else if (notCompared.length > 0) {
        writeStdout(
          // `unsupported` stays outside the parentheses: it is not part of the denominator.
          `⚠ ${reportHeading(report)}: no drift detected, but ` +
            `${checked} of ${inspected} resource${inspected === 1 ? '' : 's'} fully checked ` +
            (notCompared.some((n) => !ANY_OF_IT_COMPARED[n.cause])
              ? `(${notCompared.length} not fully compared), `
              : `(${notCompared.length} only partially compared), `) +
            `${unsupported.length} unsupported${customExcludedClause}\n`
        );
      } else if (unsupported.length > 0) {
        writeStdout(
          `⚠ ${reportHeading(report)}: no drift detected in ` +
            `${checked} resource${checked === 1 ? '' : 's'} checked, but ` +
            `${unsupported.length} resource${unsupported.length === 1 ? '' : 's'} could not be ` +
            `compared (${unsupported.length} unsupported, drift unknown)${customExcludedClause}\n`
        );
      } else {
        writeStdout(
          `✓ ${reportHeading(report)}: no drift detected ` +
            `(${checked} resource${checked === 1 ? '' : 's'} checked, ${unsupported.length} unsupported)` +
            `${customExcludedClause}\n`
        );
      }
    } else {
      const driftCount = drifted.length + deleted.length;
      const word = driftCount === 1 ? 'resource' : 'resources';
      writeStdout(`\n⚠ ${reportHeading(report)}: drift detected on ${driftCount} ${word}\n\n`);
      for (const o of deleted) {
        writeStdout(
          o.nestedStackRecordMissing === true
            ? `  - ${reportResource(o)} — RECORD MISSING: ${nestedRecordMissingClause(report, o)}\n\n`
            : `  - ${reportResource(o)} — DELETED outside cdkd: AWS reports it does not exist.\n\n`
        );
      }
      for (const o of drifted) {
        writeStdout(`  ~ ${reportResource(o)}\n`);
        for (const change of o.changes) {
          writeStdout(
            reportChangeLine(
              '-',
              displayDriftPath(o, change.path),
              displayDriftValue(o, change.stateValue)
            )
          );
          writeStdout(
            reportChangeLine(
              '+',
              displayDriftPath(o, change.path),
              displayDriftValue(o, change.awsValue)
            )
          );
        }
        writeStdout('\n');
      }
    }

    const unsettledRows = unsettledRowsOf(report);
    if (unsettledRows.length > 0) {
      writeStdout(
        `\n! ${reportHeading(report)}: a failed deploy, or an update AWS did not apply, left properties unsettled on ` +
          `${unsettledRows.length} resource${unsettledRows.length === 1 ? '' : 's'} ` +
          `(AWS may hold the recorded value or the attempted one). The next 'cdkd deploy' ` +
          `sends them again; a successful --accept or --revert of the resource clears them.\n`
      );
      for (const row of unsettledRows) {
        const names = row.properties
          .map((name) => safeMsg`${reportIdent(name, IDENT_MAX_CODE_POINTS)}`)
          .join(', ');
        writeStdout(
          `    ! ${reportResource({ logicalId: row.logicalId, resourceType: row.type })}: ${names}\n`
        );
      }
    }

    if (notCompared.length > 0) {
      const notComparedAtAll = notCompared.filter((n) => !ANY_OF_IT_COMPARED[n.cause]).length;
      const referenceCaused = notCompared.length - notComparedAtAll;
      const partialCauses = new Set(
        notCompared.filter((n) => ANY_OF_IT_COMPARED[n.cause]).map((n) => n.cause)
      );
      const hasReferencePartial =
        partialCauses.has('refused') || partialCauses.has('unresolvedToken');
      const hasUncertified = partialCauses.has('uncertifiedBaseline');
      const partialClause =
        hasReferencePartial && !hasUncertified
          ? `cdkd could not, or refused to, resolve a dynamic reference their state records, ` +
            `so their secret-bearing properties were NOT compared`
          : hasUncertified && !hasReferencePartial
            ? `their recorded baseline holds the redaction mask at a position cdkd could not ` +
              `certify, so that position was NOT compared`
            : `some of their properties were NOT compared; each entry below names why`;
      const partialClauseShort =
        hasReferencePartial && !hasUncertified
          ? 'a dynamic reference cdkd could not, or refused to, resolve'
          : hasUncertified && !hasReferencePartial
            ? 'a baseline position cdkd could not certify'
            : 'see each entry';
      const atAllCause = (Object.keys(UNCOMPARED_REASONS) as UncomparedReason[])
        .filter((cause): cause is NotComparedCause => cause in ANY_OF_IT_COMPARED)
        .filter((cause) => !ANY_OF_IT_COMPARED[cause] && notCompared.some((n) => n.cause === cause))
        .map((cause) => UNCOMPARED_REASONS[cause].phrase.replace(/^not compared AT ALL: /, ''))
        .join('; ');
      writeStdout(
        notComparedAtAll === 0
          ? `\n  ${notCompared.length} resource(s) only PARTIALLY compared — ${partialClause}:\n`
          : `\n  ${notCompared.length} resource(s) NOT fully compared — ${notComparedAtAll} not ` +
              `compared AT ALL (${atAllCause})` +
              (referenceCaused > 0
                ? `, ${referenceCaused} only PARTIALLY compared (${partialClauseShort})`
                : '') +
              `:\n`
      );
      for (const { outcome, cause } of notCompared) {
        writeStdout(
          `    ! ${reportResource(outcome)} — ${notComparedReason(cause, report.state.resources?.[outcome.logicalId], outcome.unreadKeys)}\n`
        );
      }
    }

    if (unsupported.length > 0) {
      writeStdout(
        `\n  ${unsupported.length} resource(s) reported as drift unknown — ` +
          `provider does not yet support drift detection:\n`
      );
      for (const o of unsupported) {
        writeStdout(`    ? ${reportResource(o)}\n`);
      }
    }
  }
}

function formatScalar(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

export function stackIdentityLine(stackName: string, indent = ''): string | undefined {
  // Not exact rendering: a space or `:` can wrap into a fake command row. Must match
  // pasteableCommand's `plainIdent` on the command beside it.
  return isPasteableIdent(stackName) ? `${indent}Stack: ${shellQuote(stackName)}` : undefined;
}

export function stackRegionOption(): Option {
  return new Option(
    '--stack-region <region>',
    'Region of the stack record to inspect. Required when the same stack name has state in multiple regions.'
  ).argParser(parseStackRegion);
}
