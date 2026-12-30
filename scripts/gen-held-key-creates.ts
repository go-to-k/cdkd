import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { escapeCell } from './markdown-table.ts';
import {
  ID_NOT_WHOLE_TYPES,
  PROVIDER_SETTLED_SHARED_TYPES,
} from '../src/deployment/shared-id-types.ts';
import { PROPERTY_COVERAGE_BY_TYPE } from '../src/provisioning/property-coverage.generated.ts';
import { NEVER_PROVISIONED, readCcRoutedTypes } from './cc-update-population.ts';
import { CREATE_SENDS } from './held-key-create-sends.ts';
import { sdkCreateCommands } from './sdk-create-commands.ts';
import {
  CLOUD_CONTROL_MEASURED,
  CREATE_ACTION_ROLES,
  CREATE_WRITE_SLOTS,
  type CreateWriteRow,
  CLOUD_CONTROL_SLOTS,
  CREATE_FAMILY_VERBS,
  SERVICE_NAMESPACES,
  FOREIGN_HOLDER,
  type ParentSlotVerdict,
  HELD_KEY_CREATES,
  type ForeignHolderRow,
  type HeldKeyGuard,
  type HeldKeyRow,
  type HeldKeyVerdict,
} from './held-key-creates.ts';

const __filename = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(__filename), '..');

export const OUT_JSON = resolve(repoRoot, 'docs/_generated/held-key-creates.json');
export const OUT_MD = resolve(repoRoot, 'docs/_generated/held-key-creates.md');
export const REGISTER_FILE = 'src/provisioning/register-providers.ts';
export const NAME_ADOPTING_FILE = 'src/deployment/replacement-name-holder/deploy-name.ts';
export const PRIMARY_IDENTIFIERS_FILE = 'tests/fixtures/cfn-primary-identifiers.json';
export const CREATE_VERBS_FILE = 'tests/fixtures/cfn-create-handler-verbs.json';
export const CREATE_ACTIONS_FILE = 'tests/fixtures/cfn-create-handler-actions.json';
export const DELETE_ACTIONS_FILE = 'tests/fixtures/cfn-delete-handler-actions.json';
export const UNREVIEWED_BASELINE_FILE = 'scripts/held-key-creates-unreviewed-baseline.txt';
export const UNMEASURED_REFUSALS_FILE = 'scripts/held-key-unmeasured-refusals-baseline.txt';
export const PARENT_SLOT_FILE = 'src/provisioning/cloud-control/parent-slot.ts';
export const ENGINE_GUARD_FILE = 'src/deployment/same-id-holder.ts';
export const HOLDER_HELPERS = [
  'otherSurvivingRecordsOfType',
  'survivingHolderOfPhysicalId',
  'membersHeldBySurvivors',
  'settleSharedSlot',
  'settleSharedPolicyTarget',
] as const;

export const COVERAGE_FILE = 'docs/_generated/provider-coverage.json';

export function coverageTier3(coverageJson: string): string[] {
  const tier3 = (JSON.parse(coverageJson) as { tier3?: unknown }).tier3;
  if (!Array.isArray(tier3) || tier3.length === 0) throw new Error(`${COVERAGE_FILE} lists no tier3`);
  return tier3.filter((t): t is string => typeof t === 'string');
}

export type SourceHost = (repoPath: string) => string;
const diskHost: SourceHost = (p) => readFileSync(resolve(repoRoot, p), 'utf8');

export function registeredTypes(source: string): string[] {
  const out = new Set<string>();
  for (const m of source.matchAll(/registry\.register\(\s*['"](AWS::[A-Za-z0-9:]+)['"]/g)) {
    out.add(m[1]!);
  }
  return [...out].sort();
}

export function nameAdoptingTypes(source: string): Set<string> {
  const m = /NAME_ADOPTING_SDK_CREATE_TYPES[^=]*=\s*new Set\(\[([^\]]*)\]\)/.exec(source);
  if (m === null) throw new Error(`NAME_ADOPTING_SDK_CREATE_TYPES not found in ${NAME_ADOPTING_FILE}`);
  return new Set([...m[1]!.matchAll(/['"](AWS::[A-Za-z0-9:]+)['"]/g)].map((x) => x[1]!));
}

export function parentSlotTypes(source: string): Set<string> {
  const m = /PARENT_SLOT_TYPES[^=]*=\s*\{([^}]*)\}/.exec(source);
  if (m === null) throw new Error(`PARENT_SLOT_TYPES not found in ${PARENT_SLOT_FILE}`);
  return new Set([...m[1]!.matchAll(/['"](AWS::[A-Za-z0-9:]+)['"]\s*:/g)].map((x) => x[1]!));
}

const alnum = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export function isOwnNamespace(type: string, namespace: string): boolean {
  const service = type.split('::')[1] ?? '';
  if (SERVICE_NAMESPACES[service]?.includes(namespace) === true) return true;
  // Exact match only: a prefix would read a sibling service as the type's own (`s3tables` vs `s3`,
  // `ssm-sap` vs `ssm`).
  return alnum(service) !== '' && alnum(namespace) === alnum(service);
}

export function parentSlotPopulation(
  primaryIdentifiersJson: string,
  createVerbsJson: string,
  registered: readonly string[],
  tier3: readonly string[] = []
): string[] {
  const parsed = JSON.parse(primaryIdentifiersJson) as { primaryIdentifiers?: Record<string, unknown> };
  const ids = parsed.primaryIdentifiers;
  if (ids === undefined || Object.keys(ids).length === 0) {
    throw new Error(`${PRIMARY_IDENTIFIERS_FILE} lists no primaryIdentifiers`);
  }
  const verbs = (JSON.parse(createVerbsJson) as { createVerbs?: Record<string, unknown> }).createVerbs;
  if (verbs === undefined || Object.keys(verbs).length === 0) {
    throw new Error(`${CREATE_VERBS_FILE} lists no createVerbs`);
  }
  const sdk = new Set([...registered, ...tier3]);
  const writesExisting = (type: string): boolean => {
    const v = verbs[type];
    if (!Array.isArray(v)) return true;
    const own = v
      .filter((e): e is string => typeof e === 'string' && e.includes(':'))
      .filter((e) => isOwnNamespace(type, e.slice(0, e.indexOf(':'))))
      .map((e) => e.slice(e.indexOf(':') + 1));
    // A type with no action of its own service is included too: `some` on an empty list is false.
    return !own.some((verb) => CREATE_FAMILY_VERBS.has(verb));
  };
  return Object.entries(ids)
    .filter(([type]) => !sdk.has(type) && !NEVER_PROVISIONED.has(type))
    .filter(([type, id]) => (Array.isArray(id) && id.length >= 2) || writesExisting(type))
    .map(([type]) => type)
    .sort();
}

export function createActionVerb(action: string): string | undefined {
  return /^(?:Batch|Admin)?([A-Z]+(?![a-z])|[A-Za-z][a-z]+)/.exec(action)?.[1]?.toLowerCase();
}

export function writesExisting(action: string): boolean {
  const name = action.slice(action.indexOf(':') + 1);
  // Tagging calls write only the type's own tags.
  if (/Tags(?:$|To|From|For|On)|Tagging$/.test(name)) return false;
  const verb = createActionVerb(name);
  if (verb === undefined) return true;
  return (CREATE_ACTION_ROLES[verb] ?? 'write') === 'write';
}

export const UNCAPTURED = '(no create-handler capture)';

export function createWritePopulation(
  createActionsJson: string,
  deleteActionsJson: string,
  slotPopulation: readonly string[],
  ccRouted: readonly string[]
): Map<string, string[]> {
  const actions = (JSON.parse(createActionsJson) as { createActions?: Record<string, unknown> }).createActions;
  if (actions === undefined || Object.keys(actions).length === 0) {
    throw new Error(`${CREATE_ACTIONS_FILE} lists no createActions`);
  }
  const deletes = (JSON.parse(deleteActionsJson) as { deleteActions?: Record<string, unknown> }).deleteActions;
  if (deletes === undefined || Object.keys(deletes).length === 0) {
    throw new Error(`${DELETE_ACTIONS_FILE} lists no deleteActions`);
  }
  const namespace = (e: string): string => e.slice(0, e.indexOf(':'));
  const isAction = (e: unknown): e is string => typeof e === 'string' && (e === '*' || e.includes(':'));
  const skip = new Set(slotPopulation);
  const out = new Map<string, string[]>();
  for (const type of [...new Set(ccRouted)].sort()) {
    if (skip.has(type)) continue;
    const list = actions[type];
    if (!Array.isArray(list)) {
      out.set(type, [UNCAPTURED]);
      continue;
    }
    const del = deletes[type];
    const delWrites = Array.isArray(del) ? del.filter(isAction).filter(writesExisting) : undefined;
    const undoes = delWrites === undefined || delWrites.includes('*') ? undefined : new Set(delWrites.map(namespace));
    const writes = list
      .filter(isAction)
      .filter(writesExisting)
      .filter((e) => e === '*' || isOwnNamespace(type, namespace(e)) || undoes === undefined || undoes.has(namespace(e)))
      .sort();
    if (writes.length > 0) out.set(type, writes);
  }
  return out;
}

export function baselineTypes(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

function writeProblems(
  population: ReadonlyMap<string, readonly string[]>,
  rows: Readonly<Record<string, CreateWriteRow>>,
  baseline: readonly string[]
): string[] {
  const out: string[] = [];
  const unreviewed = new Set(baseline);
  for (const [type, writes] of population) {
    const row = rows[type];
    if (row === undefined) {
      if (!unreviewed.has(type)) {
        out.push(`${type}: no CREATE_WRITE_SLOTS row (its create also sends ${writes.join(', ')}: what does that do on a parent another record holds?)`);
      }
      continue;
    }
    if (unreviewed.has(type)) out.push(`${type}: classified in CREATE_WRITE_SLOTS, so delete its line from ${UNREVIEWED_BASELINE_FILE}`);
    const [verdict, evidence, reviewed] = row;
    if (reviewed.join(',') !== writes.join(',')) {
      out.push(`${type}: its create now sends ${writes.join(', ')}; the verdict was read against ${reviewed.join(', ')} — re-read it, then update the row`);
    }
    if (verdict === 'displaces' && !evidence.includes('(measured')) {
      out.push(`${type}: a displaces row rests on a measurement (that the old identifier reads as NotFound), and names none`);
    }
  }
  for (const type of Object.keys(rows).sort()) {
    if (!population.has(type)) out.push(`${type}: a CREATE_WRITE_SLOTS row naming no type of the population (its create no longer writes anything existing, or it left the registry)`);
  }
  const seen = new Set<string>();
  for (const type of baseline) {
    if (seen.has(type)) out.push(`${type}: listed twice in ${UNREVIEWED_BASELINE_FILE}`);
    seen.add(type);
    if (!population.has(type)) out.push(`${type}: in ${UNREVIEWED_BASELINE_FILE} but not in the population — delete the line`);
  }
  return out;
}

const MEASURED_TAG = /\(measured(?:, #\d+)+\)$/;
const NOT_MEASURABLE_TAG = /\(not measurable: [^\s)][^)]*\)$/;

/**
 * A `refuses` row says no holder check is needed, so a wrong one deletes a live resource, and the
 * service API's documentation does not say what the handler makes of the refusal (#8916).
 */
function refusalProblems(
  tables: ReadonlyArray<Readonly<Record<string, readonly [ParentSlotVerdict, string, ...unknown[]]>>>,
  baseline: readonly string[]
): string[] {
  const out: string[] = [];
  const listed = new Set(baseline);
  const unmeasured = new Set<string>();
  for (const [type, [verdict, evidence]] of tables.flatMap((t) => Object.entries(t))) {
    if (verdict !== 'refuses' || MEASURED_TAG.test(evidence)) continue;
    unmeasured.add(type);
    if (!listed.has(type)) {
      out.push(`${type}: a refuses row rests on a measurement (the same create sent twice), and its evidence does not end in "(measured, #<n>)"`);
    } else if (!NOT_MEASURABLE_TAG.test(evidence)) {
      out.push(`${type}: in ${UNMEASURED_REFUSALS_FILE}, and its evidence does not end in "(not measurable: <reason>)"`);
    }
  }
  for (const type of baseline) {
    if (!listed.delete(type)) out.push(`${type}: listed twice in ${UNMEASURED_REFUSALS_FILE}`);
    else if (!unmeasured.has(type)) out.push(`${type}: in ${UNMEASURED_REFUSALS_FILE} but no unmeasured refuses row — delete the line`);
  }
  return out;
}

function sdkRefusals(
  rows: Readonly<Record<string, HeldKeyRow>>
): Record<string, readonly [ParentSlotVerdict, string]> {
  return Object.fromEntries(
    Object.entries(rows)
      .filter(([, row]) => row.verdict === 'refuses')
      .map(([type, row]) => [type, ['refuses', row.create] as const])
  );
}

function sendsProblems(
  current: Readonly<Record<string, readonly string[]>>,
  pinned: Readonly<Record<string, readonly string[]>>
): string[] {
  const out: string[] = [];
  for (const [type, commands] of Object.entries(current).sort(([a], [b]) => a.localeCompare(b))) {
    const was = pinned[type];
    if (was === undefined) {
      out.push(`${type}: no CREATE_SENDS entry; its create can send ${commands.join(', ') || 'nothing'} — classify the row against that, then pin it`);
    } else if (was.join(',') !== commands.join(',')) {
      const added = commands.filter((c) => !was.includes(c));
      const dropped = was.filter((c) => !commands.includes(c));
      out.push(
        `${type}: its create changed (${[...added.map((c) => `+${c}`), ...dropped.map((c) => `-${c}`)].join(', ')}) — re-read its HELD_KEY_CREATES verdict against the new create, then update CREATE_SENDS`
      );
    }
  }
  for (const type of Object.keys(pinned).sort()) {
    if (current[type] === undefined) out.push(`${type}: a CREATE_SENDS entry naming no registered type`);
  }
  return out;
}

function slotProblems(
  population: readonly string[],
  slots: Readonly<Record<string, readonly [ParentSlotVerdict, string]>>,
  guarded: Set<string>,
  writeRows: Readonly<Record<string, CreateWriteRow>> = {}
): string[] {
  const out: string[] = [];
  for (const type of population) {
    if (slots[type] === undefined) out.push(`${type}: no CLOUD_CONTROL_SLOTS row (what its create does on a parent another record holds a value in)`);
  }
  for (const [type, [verdict, evidence]] of Object.entries(slots).sort(([a], [b]) => a.localeCompare(b))) {
    if (verdict === 'displaces' && !evidence.includes('(measured')) {
      out.push(`${type}: a displaces row rests on a measurement (that the old identifier reads as NotFound), and names none`);
    }
    if (!population.includes(type)) out.push(`${type}: a CLOUD_CONTROL_SLOTS row naming no type of the population`);
    if (verdict === 'own-object') out.push(`${type}: own-object is a CREATE_WRITE_SLOTS verdict; say what the create does on the parent`);
    if (verdict === 'overwrites-slot' && !guarded.has(type)) {
      out.push(`${type}: overwrites a parent slot, and PARENT_SLOT_TYPES (${PARENT_SLOT_FILE}) has no entry checking it`);
    }
  }
  for (const [type, [verdict]] of Object.entries(writeRows).sort(([a], [b]) => a.localeCompare(b))) {
    if (verdict === 'overwrites-slot' && !guarded.has(type)) {
      out.push(`${type}: overwrites a parent slot, and PARENT_SLOT_TYPES (${PARENT_SLOT_FILE}) has no entry checking it`);
    }
  }
  for (const type of [...guarded].sort()) {
    if (slots[type]?.[0] !== 'overwrites-slot' && writeRows[type]?.[0] !== 'overwrites-slot') {
      out.push(`${type}: in PARENT_SLOT_TYPES without an overwrites-slot row`);
    }
  }
  return out;
}

export interface Findings {
  gaps: string[];
  stale: string[];
  unguarded: string[];
  brokenGuards: string[];
  outside: string[];
  slots: string[];
  writes: string[];
  sends: string[];
}

export interface AnalyzeInputs {
  readonly writeRows?: Readonly<Record<string, CreateWriteRow>>;
  readonly sends?: Readonly<Record<string, readonly string[]>>;
  readonly ccRouted?: readonly string[];
  readonly commands?: () => Readonly<Record<string, readonly string[]>>;
}

const NEEDS_GUARD: ReadonlySet<HeldKeyVerdict> = new Set(['adopts-same-id', 'upserts-other-id']);

function guardProblem(type: string, guard: HeldKeyGuard, host: SourceHost, adopting: Set<string>): string | undefined {
  switch (guard.kind) {
    case 'name-refusal':
      return adopting.has(type) ? undefined : `${type}: not in NAME_ADOPTING_SDK_CREATE_TYPES (${NAME_ADOPTING_FILE})`;
    case 'engine':
      return PROVIDER_SETTLED_SHARED_TYPES.has(type) || ID_NOT_WHOLE_TYPES.has(type)
        ? `${type}: ${ENGINE_GUARD_FILE} leaves this type to its provider, so its row needs a holder check`
        : undefined;
    case 'holder-check': {
      let text: string;
      try {
        text = host(guard.file);
      } catch {
        return `${type}: ${guard.file} does not exist`;
      }
      const calls = text.includes('surviving-holders.js') && HOLDER_HELPERS.some((h) => text.includes(`${h}(`));
      return calls ? undefined : `${type}: ${guard.file} calls no helper of src/provisioning/surviving-holders.ts`;
    }
    case 'recorded': {
      let text: string;
      try {
        text = host(guard.file);
      } catch {
        return `${type}: ${guard.file} does not exist`;
      }
      return text.includes(guard.marker) ? undefined : `${type}: ${guard.file} no longer contains "${guard.marker}"`;
    }
  }
}

function outsideProblems(
  rows: Readonly<Record<string, HeldKeyRow>>,
  foreign: Readonly<Record<string, ForeignHolderRow>>,
  host: SourceHost
): string[] {
  const out: string[] = [];
  for (const [type, row] of Object.entries(rows).sort(([a], [b]) => a.localeCompare(b))) {
    const entry = foreign[type];
    if (!NEEDS_GUARD.has(row.verdict)) {
      if (entry !== undefined) out.push(`${type}: a FOREIGN_HOLDER entry for a ${row.verdict} row`);
      continue;
    }
    if (entry === undefined) {
      out.push(`${type}: no FOREIGN_HOLDER entry (what CloudFormation does on a holder outside the stack)`);
      continue;
    }
    if (entry.verdict !== 'cfn-refuses' || row.guard?.kind === 'name-refusal') continue;
    if (entry.guard === undefined) {
      out.push(`${type}: CloudFormation refuses a holder outside the stack, and cdkd names no create-side refusal`);
      continue;
    }
    let text: string;
    try {
      text = host(entry.guard.file);
    } catch {
      out.push(`${type}: ${entry.guard.file} does not exist`);
      continue;
    }
    if (!text.includes(entry.guard.marker)) {
      out.push(`${type}: ${entry.guard.file} no longer contains "${entry.guard.marker}"`);
    }
  }
  for (const type of Object.keys(foreign)) {
    if (rows[type] === undefined) out.push(`${type}: a FOREIGN_HOLDER entry naming no row`);
  }
  return out;
}

export function analyze(
  host: SourceHost = diskHost,
  rows: Readonly<Record<string, HeldKeyRow>> = HELD_KEY_CREATES,
  foreign: Readonly<Record<string, ForeignHolderRow>> = FOREIGN_HOLDER,
  slots: Readonly<Record<string, readonly [ParentSlotVerdict, string]>> = CLOUD_CONTROL_SLOTS,
  inputs: AnalyzeInputs = {}
): Findings {
  const registered = registeredTypes(host(REGISTER_FILE));
  const adopting = nameAdoptingTypes(host(NAME_ADOPTING_FILE));
  const slotPopulation = parentSlotPopulation(
    host(PRIMARY_IDENTIFIERS_FILE),
    host(CREATE_VERBS_FILE),
    registered,
    coverageTier3(host(COVERAGE_FILE))
  );
  const writeRows = inputs.writeRows ?? CREATE_WRITE_SLOTS;
  const findings: Findings = {
    gaps: [],
    stale: [],
    unguarded: [],
    brokenGuards: [],
    outside: outsideProblems(rows, foreign, host),
    slots: [
      ...slotProblems(slotPopulation, slots, parentSlotTypes(host(PARENT_SLOT_FILE)), writeRows),
      ...refusalProblems([slots, writeRows, sdkRefusals(rows)], baselineTypes(host(UNMEASURED_REFUSALS_FILE))),
    ],
    writes: writeProblems(
      createWritePopulation(
        host(CREATE_ACTIONS_FILE),
        host(DELETE_ACTIONS_FILE),
        slotPopulation,
        inputs.ccRouted ?? readCcRoutedTypes(repoRoot, PROPERTY_COVERAGE_BY_TYPE)
      ),
      writeRows,
      baselineTypes(host(UNREVIEWED_BASELINE_FILE))
    ),
    sends: sendsProblems((inputs.commands ?? (() => sdkCreateCommands(repoRoot)))(), inputs.sends ?? CREATE_SENDS),
  };
  for (const type of registered) if (rows[type] === undefined) findings.gaps.push(type);
  for (const [type, row] of Object.entries(rows).sort(([a], [b]) => a.localeCompare(b))) {
    if (!registered.includes(type)) findings.stale.push(type);
    if (row.guard === undefined) {
      if (NEEDS_GUARD.has(row.verdict)) findings.unguarded.push(`${type} (${row.verdict})`);
      continue;
    }
    const problem = guardProblem(type, row.guard, host, adopting);
    if (problem !== undefined) findings.brokenGuards.push(problem);
  }
  return findings;
}

export interface Report {
  counts: Record<HeldKeyVerdict, number>;
  rows: Array<{
    type: string;
    verdict: HeldKeyVerdict;
    create: string;
    guard: string;
    outside: string;
    sends: readonly string[];
  }>;
  cloudControl: Array<{ type: string; verdict: HeldKeyVerdict; create: string }>;
  slots: Array<{ type: string; verdict: ParentSlotVerdict; evidence: string }>;
  createWrites: Array<{ type: string; verdict: ParentSlotVerdict; evidence: string; writes: readonly string[] }>;
  unreviewed: string[];
}

function guardText(guard: HeldKeyGuard | undefined): string {
  if (guard === undefined) return '';
  switch (guard.kind) {
    case 'holder-check':
      return `delete asks the surviving records (${guard.file})`;
    case 'engine':
      return `every engine delete leaves an id a surviving record names (${ENGINE_GUARD_FILE})`;
    case 'name-refusal':
      return 'an explicit name any resource holds is refused before the create (#4180)';
    case 'recorded':
      return `${guard.ref}: ${guard.why}`;
  }
}

function outsideText(entry: ForeignHolderRow | undefined): string {
  return entry === undefined ? '' : `${entry.verdict}: ${entry.evidence}`;
}

export function buildReport(
  rows: Readonly<Record<string, HeldKeyRow>> = HELD_KEY_CREATES,
  foreign: Readonly<Record<string, ForeignHolderRow>> = FOREIGN_HOLDER,
  writeRows: Readonly<Record<string, CreateWriteRow>> = CREATE_WRITE_SLOTS,
  sends: Readonly<Record<string, readonly string[]>> = CREATE_SENDS,
  unreviewed: readonly string[] = baselineTypes(diskHost(UNREVIEWED_BASELINE_FILE))
): Report {
  const counts: Record<HeldKeyVerdict, number> = {
    refuses: 0,
    'adopts-same-id': 0,
    'upserts-other-id': 0,
    unique: 0,
  };
  const out: Report['rows'] = [];
  for (const [type, row] of Object.entries(rows).sort(([a], [b]) => a.localeCompare(b))) {
    counts[row.verdict]++;
    out.push({
      type,
      verdict: row.verdict,
      create: row.create,
      guard: guardText(row.guard),
      outside: outsideText(foreign[type]),
      sends: sends[type] ?? [],
    });
  }
  return {
    counts,
    rows: out,
    cloudControl: CLOUD_CONTROL_MEASURED.map(([type, verdict, create]) => ({ type, verdict, create })),
    slots: Object.entries(CLOUD_CONTROL_SLOTS)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([type, [verdict, evidence]]) => ({ type, verdict, evidence })),
    createWrites: Object.entries(writeRows)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([type, [verdict, evidence, writes]]) => ({ type, verdict, evidence, writes })),
    unreviewed: [...unreviewed].sort(),
  };
}

export function renderMarkdown(report: Report): string {
  const lines = [
    '---',
    'title: "Creates on a held key"',
    'unlisted: true',
    '---',
    '',
    '<!-- Generated by scripts/gen-held-key-creates.ts from scripts/held-key-creates.ts. Do not edit. -->',
    '',
    '# Creates on a held key',
    '',
    'What each SDK provider\'s create does when another record of the same stack already holds',
    'the key it writes (go-to-k/cdkd#7372), as after a construct is renamed: its new logical id',
    'is created before the old one is deleted. An `adopts-same-id` or `upserts-other-id` row',
    'names the guard that keeps the delete of either record from removing what the other',
    'describes. Its last column says what CloudFormation does when the key is held by an',
    'object OUTSIDE the stack (go-to-k/cdkd#7433); where it refuses, so does cdkd.',
    '',
    `${report.rows.length} types: ${Object.entries(report.counts)
      .map(([verdict, n]) => `${n} ${verdict}`)
      .join(', ')}.`,
    '',
    'The `Sends` column is the SDK commands the create can send (reads and tagging left out),',
    'read from the provider\'s source: a create that sends another one fails CI until its verdict',
    'is re-read (`scripts/held-key-create-sends.ts`, go-to-k/cdkd#8241).',
    '',
    '| Type | On a held key | What the create does | Guard | Held outside the stack | Sends |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of report.rows) {
    lines.push(
      `| \`${r.type}\` | ${r.verdict} | ${escapeCell(r.create)} | ${escapeCell(r.guard)} | ${escapeCell(r.outside)} | ${escapeCell(r.sends.join(', '))} |`
    );
  }
  lines.push(
    '',
    '## Cloud Control types measured',
    '',
    'Outside the population above (no SDK provider). A Cloud Control delete leaves a record whose',
    'identifier another surviving Cloud Control record of the type carries. A Cloud Control-routed',
    '`AWS::SNS::Subscription` leaves an ARN a surviving record of either route carries (#7394).',
    '`AWS::SQS::QueuePolicy` and `AWS::SNS::TopicPolicy` are `NON_PROVISIONABLE`: no record of',
    'theirs is on the Cloud Control route.',
    '',
    '| Type | On a held key | What the create does |',
    '| --- | --- | --- |'
  );
  for (const r of report.cloudControl) {
    lines.push(`| \`${r.type}\` | ${r.verdict} | ${escapeCell(r.create)} |`);
  }
  lines.push(
    '',
    '## Cloud Control parent slots',
    '',
    'What a Cloud Control create does on a parent another record of the stack holds a value in',
    '(go-to-k/cdkd#8076, #8105), for every type with no SDK provider whose primary identifier is',
    'composite or whose create handler sends no create-family action (it Puts, Sets, Associates, ...',
    'on something that exists). An `overwrites-slot` type replaces the',
    "parent's one value under a new identifier: cdkd reads the slot before its delete and in a",
    "rollback's survivor probe (`src/provisioning/cloud-control/parent-slot.ts`). An SDK provider",
    "type is classified in the first table, where `upserts-other-id` is the same shape.",
    '',
    '| Type | On an occupied parent | Evidence |',
    '| --- | --- | --- |'
  );
  for (const r of report.slots) {
    lines.push(`| \`${r.type}\` | ${r.verdict} | ${escapeCell(r.evidence)} |`);
  }
  lines.push(
    '',
    '## Cloud Control creates that also write something existing',
    '',
    'Every other Cloud Control-routed type (no SDK provider, region-limited, or an SDK type a record',
    'can still route through Cloud Control) whose create handler, beside its create',
    'verb, sends an action that may write something that exists already (`CREATE_ACTION_ROLES` in',
    '`scripts/parent-slot-classification.ts`: a Put, Set, Associate, Attach, Register, Update, ...),',
    "of its own service or of one its delete handler also writes through (go-to-k/cdkd#8241), so the",
    "old record's delete can undo what the new one wrote. Each verdict is pinned to the actions it",
    'was read against (`tests/fixtures/cfn-create-handler-actions.json`): a schema refresh that',
    'changes them fails CI until the row is re-read. `own-object`: the actions configure the object',
    'the create itself makes.',
    '',
    '| Type | On an occupied parent | Evidence | Actions read |',
    '| --- | --- | --- | --- |'
  );
  for (const r of report.createWrites) {
    lines.push(`| \`${r.type}\` | ${r.verdict} | ${escapeCell(r.evidence)} | ${escapeCell(r.writes.join(', '))} |`);
  }
  lines.push(
    '',
    `Not yet classified (\`${UNREVIEWED_BASELINE_FILE}\`, which only shrinks): ${report.unreviewed.length} types.`,
    '',
    ...report.unreviewed.map((t) => `- \`${t}\``),
    ''
  );
  return lines.join('\n');
}

export const serializeReport = (report: Report): string => JSON.stringify(report, null, 2) + '\n';

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

function main(): void {
  const report = buildReport();
  const json = serializeReport(report);
  const md = renderMarkdown(report);
  if (process.argv.includes('--check')) {
    const f = analyze();
    const staleFiles = [
      [OUT_JSON, json],
      [OUT_MD, md],
    ]
      .filter(([path, content]) => !existsSync(path!) || readFileSync(path!, 'utf8') !== content)
      .map(([path]) => relative(repoRoot, path!));
    const section = (head: string, items: string[], tag: string): string =>
      items.length > 0 ? head + items.map((i) => `  ${tag}: ${i}\n`).join('') : '';
    const text =
      section(
        'A registered type has no row in scripts/held-key-creates.ts — classify what its create does on a key another record of the stack holds (#7372):\n',
        f.gaps,
        'gap'
      ) +
      section('Rows naming no registered type — delete them:\n', f.stale, 'stale') +
      section(
        'A create that lands on a held object needs a guard, or the delete of either record removes what the other describes:\n',
        f.unguarded,
        'unguarded'
      ) +
      section('Guards that no longer hold:\n', f.brokenGuards, 'guard') +
      section(
        'A create landing on an object held OUTSIDE the stack must refuse where CloudFormation does (#7433):\n',
        f.outside,
        'outside'
      ) +
      section(
        'A Cloud Control parent-slot type needs a classification, and an overwrites-slot one a slot check (#8076):\n',
        f.slots,
        'slot'
      ) +
      section(
        'A Cloud Control create that also writes something existing needs a verdict read against those actions (#8241):\n',
        f.writes,
        'write'
      ) +
      section(
        'An SDK provider\'s create sends other commands than its held-key verdict was read against (#8241):\n',
        f.sends,
        'sends'
      ) +
      section('Generated files are stale — run `vp run gen:held-key-creates`:\n', staleFiles, 'stale file');
    if (text !== '') {
      process.stderr.write(`held-key-creates: FAIL\n${text}`);
      process.exit(1);
    }
    process.stderr.write(`held-key-creates: OK — ${report.rows.length} types, 0 gaps.\n`);
    return;
  }
  atomicWrite(OUT_JSON, json);
  atomicWrite(OUT_MD, md);
  process.stderr.write(`held-key-creates: wrote held-key-creates.{json,md} — ${report.rows.length} types.\n`);
}

const isMainModule = (): boolean => Boolean(process.argv[1]) && resolve(process.argv[1]!) === __filename;

if (isMainModule()) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`held-key-creates: failed — ${(err as Error).message}\n`);
    process.exit(1);
  }
}
