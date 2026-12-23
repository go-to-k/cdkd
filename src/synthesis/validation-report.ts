import { readFileSync, statSync } from 'node:fs';
import { describeFileReadFailure, resolveAssemblyPath } from '../utils/assembly-path.js';
import { SynthesisError } from '../utils/error-handler.js';
import type { StackInfo } from './assembly-reader.js';
import type { StackMessageLevel } from './stack-messages.js';

const VALIDATION_REPORT_FILE = 'validation-report.json';

/** Context that keeps aws-cdk-lib from failing the synthesis on what the report already holds. */
export const REPORT_VALIDATION_ERRORS_ONLY: Readonly<Record<string, string>> = {
  '@aws-cdk/core:failSynthOnValidationErrors': 'false',
};

/** aws-cdk-lib copies construct annotations under this name; the manifest is their source here. */
const ANNOTATION_PLUGIN_NAME = 'Construct Annotations';

export interface PluginFinding {
  level: StackMessageLevel;
  plugin: string;
  rule?: string;
  message: string;
  constructs: string[];
  fix?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function reportPath(assemblyDir: string): string {
  const resolved = resolveAssemblyPath(assemblyDir, VALIDATION_REPORT_FILE);
  if (!resolved.contained) {
    throw new SynthesisError(`${VALIDATION_REPORT_FILE} points outside the cloud assembly.`);
  }
  return resolved.path;
}

/**
 * Identifies the report on disk, so a file an earlier synthesis left in the same directory is not
 * read as this one's.
 */
export function validationReportStamp(assemblyDir: string): string | undefined {
  try {
    const stat = statSync(reportPath(assemblyDir), { bigint: true });
    return `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
  } catch {
    return undefined;
  }
}

export function readPluginFindings(
  assemblyDir: string,
  stacks: readonly StackInfo[],
  allStacks: readonly StackInfo[],
  staleStamp?: string
): PluginFinding[] {
  const path = reportPath(assemblyDir);
  if (staleStamp !== undefined && validationReportStamp(assemblyDir) === staleStamp) return [];
  let report: unknown;
  try {
    report = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new SynthesisError(
      `Failed to read ${VALIDATION_REPORT_FILE}: ${describeFileReadFailure(error, path)}`,
      error instanceof Error ? error : undefined
    );
  }
  if (!isRecord(report) || !Array.isArray(report['pluginReports'])) {
    throw new SynthesisError(`${VALIDATION_REPORT_FILE} has no "pluginReports" list.`);
  }
  const selection: Selection = {
    selected: stacks.map((stack) => stack.displayName),
    stacks: allStacks.map((stack) => stack.displayName),
    stages: allStacks.flatMap(({ stagePath, outerStagePaths }) => [
      ...(outerStagePaths ?? []),
      ...(stagePath === undefined ? [] : [stagePath]),
    ]),
  };
  return report['pluginReports'].flatMap((entry) => findingsOf(entry, selection));
}

const isUnder = (path: string, id: string): boolean => path === id || path.startsWith(`${id}/`);

const deepestAbove = (path: string, ids: readonly string[]): string | undefined =>
  ids.filter((id) => isUnder(path, id)).sort((a, b) => b.length - a.length)[0];

interface Selection {
  selected: readonly string[];
  stacks: readonly string[];
  stages: readonly string[];
}

/** A finding on no stack belongs to its Stage, and counts when a stack of that Stage is selected. */
function concernsSelection(path: string, { selected, stacks, stages }: Selection): boolean {
  const owner = deepestAbove(path, [...stacks, ...stages]);
  if (owner === undefined || selected.includes(owner)) return true;
  return !stacks.includes(owner) && selected.some((id) => isUnder(id, owner));
}

function findingsOf(entry: unknown, selection: Selection): PluginFinding[] {
  if (!isRecord(entry)) {
    throw new SynthesisError(`${VALIDATION_REPORT_FILE} holds a plugin report that is no object.`);
  }
  const plugin = text(entry['pluginName']) ?? 'unnamed plugin';
  const annotations = plugin === ANNOTATION_PLUGIN_NAME;
  const concerns = (path: string): boolean => concernsSelection(path, selection);
  // The manifest of the innermost stack around a construct holds its annotations.
  const inSelectedManifest = (path: string): boolean => {
    const stack = deepestAbove(path, selection.stacks);
    return stack !== undefined && selection.selected.includes(stack);
  };
  const failed = entry['conclusion'] === 'failure';
  const violations = Array.isArray(entry['violations']) ? entry['violations'].filter(isRecord) : [];
  if (failed && violations.length === 0) {
    const metadata = isRecord(entry['metadata']) ? entry['metadata'] : {};
    const message = text(metadata['error']) ?? 'The plugin failed without naming a violation.';
    return [{ level: 'error', plugin, message, constructs: [] }];
  }

  const findings: PluginFinding[] = [];
  let errorsElsewhere = 0;
  for (const violation of violations) {
    const paths = Array.isArray(violation['violatingConstructs'])
      ? violation['violatingConstructs'].map((c) =>
          isRecord(c) ? text(c['constructPath']) : undefined
        )
      : [];
    const own = annotations
      ? paths.filter((path) => path === undefined || !inSelectedManifest(path))
      : paths;
    const level = levelOf(violation['severity'], failed);
    if (annotations && own.length === 0) continue;
    const kept = own.filter((path) => path === undefined || concerns(path));
    if (paths.length > 0 && kept.length === 0) {
      if (level === 'error') errorsElsewhere++;
      continue;
    }
    const rule = text(violation['ruleName']);
    const fix = text(violation['suggestedFix']);
    findings.push({
      level,
      plugin,
      ...(rule !== undefined && { rule }),
      message: text(violation['description']) ?? 'No description.',
      constructs: [...new Set(kept.filter((path) => path !== undefined))],
      ...(fix !== undefined && { fix }),
    });
  }
  if (!failed) return findings;
  if (errorsElsewhere > 0) {
    findings.push({
      level: 'warning',
      plugin,
      message:
        `${errorsElsewhere} error(s) in stacks that were not selected. ` +
        'They can stop the synthesis of every stack of the app.',
      constructs: [],
    });
  } else if (!annotations && !findings.some((finding) => finding.level === 'error')) {
    findings.push({
      level: 'error',
      plugin,
      message: 'The plugin reports a failure, which stops the synthesis.',
      constructs: [],
    });
  }
  return findings;
}

/** `aws-cdk-lib` stops the synthesis on the conclusion alone, whatever the severities say. */
function levelOf(severity: unknown, failed: boolean): StackMessageLevel {
  switch (severity) {
    case 'warning':
    case 'info':
      return severity;
    default:
      return failed ? 'error' : 'warning';
  }
}
