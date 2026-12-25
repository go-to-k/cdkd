import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';
import ts from 'typescript-v6';
import { ENGINE_FAMILY, familyLocation, readEngineFamily } from '../_engine-family.js';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SOURCE = 'the engine family';

/**
 * Blank `//` lines before block comments: a glob like `dir/**` in one would open a fake block
 * comment.
 */
function stripComments(source: string): string {
  return source
    .split('\n')
    .map((line) => (line.trim().startsWith('//') ? '' : line))
    .join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ''));
}

const SUCCESS_PATH_WRITES: readonly string[] = [
  'exportNames: [],',
  'exportNames: [...engine.outputsRun.resolvedExportNames],',
  '...(engine.recordedImports.length > 0 && { imports: [...engine.recordedImports] }),',
  'outputReads: [...engine.recordedOutputReads],',
  ': { exportNames: [...exportNamesToPersist] }),',
];

const REDACTION_WRITES: readonly string[] = [
  'imports: state.imports.map((entry) => ({',
  'outputReads: state.outputReads.map((entry) => ({',
];

interface Writer {
  line: number;
  text: string;
}

const WRITES_A_VALUE = /(^|[\s{(])(imports|outputReads|exportNames)\s*:/;

function scanWriters(source: string): Writer[] {
  const writers: Writer[] = [];
  stripComments(source)
    .split('\n')
    .forEach((raw, i) => {
      if (WRITES_A_VALUE.test(raw)) writers.push({ line: i + 1, text: raw.trim() });
    });
  return writers;
}

function collectWriters(): Writer[] {
  return scanWriters(readEngineFamily());
}

/**
 * `cdkd import`'s outputs pass (#9138): the index publish takes the export set that pass resolved,
 * after the record holding it is saved. It writes no imports / outputReads.
 */
const IMPORT_RECORD_WRITES: readonly string[] = ['{ ...saved, exportNames: [...indexNames] }'];

const ENTITLED_WRITES: readonly string[] = [
  ...REDACTION_WRITES,
  ...SUCCESS_PATH_WRITES,
  ...IMPORT_RECORD_WRITES,
];

describe('every cross-stack-read writer in the engine is accounted for (#2057)', () => {
  it('finds ONLY the entitled writes — every other save spreads the helper', () => {
    const writers = collectWriters();
    const byText = (a: string, b: string): number =>
      a.slice(a.indexOf('  ')).localeCompare(b.slice(b.indexOf('  ')));
    expect(
      writers.map((w) => `${familyLocation(w.line)}  ${w.text}`).sort(byText),
      'these write imports/outputReads directly. Every save EXCEPT the success ' +
        'path must spread `crossStackReadsForPartialSave(currentState, ' +
        'engine.recordedImports, engine.recordedOutputReads)` instead — see that ' +
        "helper's doc for why a wholesale write erases a producer region the " +
        'previous record carried. The only other entitled writer is ' +
        '`redactCrossStackReads` (#3289), which rewrites names INSIDE existing ' +
        'entries and is listed in REDACTION_WRITES'
    ).toEqual(
      ENTITLED_WRITES.map(
        (text) => {
          const line = writers.find((w) => w.text === text)?.line;
          return `${line === undefined ? 'MISSING' : familyLocation(line)}  ${text}`;
        }
      ).sort(byText)
    );
  });

  it('every engine save goes through the persist choke point (#4200, #4350)', () => {
    const calls: { where: string; stateArg: string | undefined }[] = [];
    for (const rel of ENGINE_FAMILY) {
      const sf = ts.createSourceFile(rel, readFileSync(`${REPO_ROOT}${rel}`, 'utf8'), ts.ScriptTarget.Latest, true);
      const walk = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'saveState'
        ) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          calls.push({ where: `${rel}:${line}`, stateArg: node.arguments[2]?.getText(sf) });
        }
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'retryStateSaveOverOwnWrite'
        ) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          calls.push({ where: `${rel}:${line}`, stateArg: node.arguments[3]?.getText(sf) });
        }
        ts.forEachChild(node, walk);
      };
      walk(sf);
    }
    expect(calls.length, 'the engine save sites moved or vanished — re-derive').toBe(14);
    for (const { where, stateArg } of calls) {
      expect(
        /^(this|engine)\.withParentInfo\(/.test(stateArg ?? ''),
        `${where} saves without withParentInfo`
      ).toBe(true);
    }
  });

  it('the scan actually SEES a wholesale write (positive control)', () => {
    const flagged = scanWriters(
      [
        'const partialState: StackState = {',
        '  resources: newResources,',
        '  ...(currentState.imports && currentState.imports.length > 0 && {',
        '    imports: currentState.imports,',
        '  }),',
        '  ...(this.recordedOutputReads.length > 0 && {',
        '    outputReads: [...this.recordedOutputReads],',
        '  }),',
        '  // imports: this-is-a-comment-and-must-not-count,',
        '  recordedImports: this.recordedImports,',
        '  exportNames: currentState.exportNames,',
        '  resolvedExportNames: [],',
        '};',
      ].join('\n')
    ).map((w) => w.text);
    expect(flagged).toEqual([
      'imports: currentState.imports,',
      'outputReads: [...this.recordedOutputReads],',
      'exportNames: currentState.exportNames,',
    ]);
  });

  it('a GLOB in a line comment does not eat the rest of the file', () => {
    const flagged = scanWriters(
      [
        '// every `withRetry` under `src/provisioning/**` threads the watch',
        'const partialState: StackState = {',
        '  imports: currentState.imports,',
        '};',
        // The later closing delimiter is required: without it the glob is inert under either strip
        // order.
        '/** a later doc comment, as every real file has */',
      ].join('\n')
    ).map((w) => w.text);
    expect(
      flagged,
      'a glob in a line comment swallowed the code after it — strip line ' +
        'comments BEFORE block comments'
    ).toEqual(['imports: currentState.imports,']);
  });

  it('finds the success-path write exactly once, so the allow-list cannot cover a second one', () => {
    const writers = collectWriters();
    for (const allowed of SUCCESS_PATH_WRITES) {
      expect(
        writers.filter((w) => w.text === allowed).length,
        `${allowed} appears more than once — a second wholesale writer would be waved through by the allow-list`
      ).toBe(1);
    }
  });

  it('every save that carries `outputs: currentState.outputs` forward carries its export set with it (#2193)', () => {
    const lines = stripComments(readEngineFamily()).split('\n');
    const carriedBags = lines
      .map((raw, i) => ({ line: i + 1, text: raw.trim(), next: (lines[i + 1] ?? '').trim() }))
      .filter((l) =>
        [
          'outputs: currentState.outputs,',
          "outputs: movedOutputs(currentState, parts.revisionMoves, stackName, engine.logger, 'rollback'),",
        ].includes(l.text)
      );
    expect(carriedBags.length, 'the carried-bag save sites moved — re-derive').toBe(4);
    for (const bag of carriedBags) {
      expect(
        bag.next,
        `${familyLocation(bag.line)} carries the bag without its export set`
      ).toBe('...exportNamesCarriedFrom(currentState),');
    }
  });

  it('counts the union call sites, so a deleted spread reds this test', () => {
    const source = stripComments(readEngineFamily());
    const calls = source.match(/crossStackReadsForPartialSave\(/g) ?? [];
    expect(
      calls.length,
      'the helper call count changed — if a save site was added or removed, update this number AND the count in the helper doc'
    ).toBe(7);
  });
});
