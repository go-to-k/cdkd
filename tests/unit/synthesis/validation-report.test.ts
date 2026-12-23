import { mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import {
  readPluginFindings,
  validationReportStamp,
} from '../../../src/synthesis/validation-report.js';

const stack = (displayName: string, stagePath?: string): StackInfo =>
  ({ displayName, stagePath }) as StackInfo;

describe('readPluginFindings', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cdkd-validation-report-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const write = (content: unknown): void =>
    writeFileSync(
      join(dir, 'validation-report.json'),
      typeof content === 'string' ? content : JSON.stringify(content)
    );
  const violation = (severity: string | undefined, ...paths: string[]) => ({
    ruleName: 'rule',
    description: 'described',
    suggestedFix: 'fix it',
    severity,
    violatingConstructs: paths.map((constructPath) => ({ constructPath })),
  });
  const plugin = (conclusion: string, violations: unknown[], extra: object = {}) => ({
    pluginReports: [{ pluginName: 'P', conclusion, violations, ...extra }],
  });

  it('returns nothing without a report', () => {
    expect(readPluginFindings(dir, [stack('A')], [stack('A'), stack('B')])).toEqual([]);
  });

  it.each([
    ['fatal', 'failure', 'error'],
    ['error', 'failure', 'error'],
    ['warning', 'success', 'warning'],
    ['info', 'success', 'info'],
    ['custom', 'success', 'warning'],
    ['error', 'success', 'warning'],
    ['fatal', 'success', 'warning'],
    ['custom', 'failure', 'error'],
    [undefined, 'failure', 'error'],
  ] as const)('reads severity %s of a %s report as %s', (severity, conclusion, level) => {
    write(plugin(conclusion, [violation(severity, 'A/Queue')]));
    expect(readPluginFindings(dir, [stack('A')], [stack('A'), stack('B')])).toEqual([
      {
        level,
        plugin: 'P',
        rule: 'rule',
        message: 'described',
        constructs: ['A/Queue'],
        fix: 'fix it',
      },
    ]);
  });

  it('keeps the constructs of the selected stacks, not of a stack sharing a name prefix', () => {
    write(plugin('success', [violation('warning', 'A/Queue', 'AB/Queue', 'A')]));
    expect(readPluginFindings(dir, [stack('A')], [stack('A'), stack('AB')])[0]?.constructs).toEqual(['A/Queue', 'A']);
  });

  it('warns about errors of unselected stacks, which stop the synthesis of the selected ones', () => {
    write(plugin('failure', [violation('error', 'B/Queue'), violation('warning', 'B/Other')]));
    const found = readPluginFindings(dir, [stack('A')], [stack('A'), stack('B')]);
    expect(found.map(({ level }) => level)).toEqual(['warning']);
    expect(found[0]?.message).toContain('1 error(s) in stacks that were not selected');
  });

  it.each([
    ['its Stage', 'S', 'error'],
    ['a construct outside every stack', 'Loose', 'error'],
    ['another Stage', 'T', 'warning'],
    ['a construct beside the selected stack', 'S/Helper', 'error'],
    ['a construct beside the stacks of another Stage', 'T/Helper', 'warning'],
  ])('judges an error on %s', (_what, path, level) => {
    write(plugin('failure', [violation('error', path)]));
    const found = readPluginFindings(dir, [stack('S/A', 'S')], [stack('S/A', 'S'), stack('T/B', 'T')]);
    expect(found.map((finding) => finding.level)).toEqual([level]);
  });

  it('drops the warnings of unselected stacks', () => {
    write(plugin('success', [violation('warning', 'B/Queue')]));
    expect(readPluginFindings(dir, [stack('A')], [stack('A'), stack('B')])).toEqual([]);
  });

  it('keeps a violation that names no construct', () => {
    write(plugin('failure', [violation('error')]));
    expect(readPluginFindings(dir, [stack('A')], [stack('A'), stack('B')])).toHaveLength(1);
  });

  it('reports a plugin that crashed', () => {
    write(plugin('failure', [], { metadata: { error: 'it broke' } }));
    expect(readPluginFindings(dir, [stack('A')], [stack('A'), stack('B')])).toEqual([
      { level: 'error', plugin: 'P', message: 'it broke', constructs: [] },
    ]);
  });

  it('adds an error when a failed report holds warnings only', () => {
    write(plugin('failure', [violation('warning', 'A/Queue')]));
    expect(readPluginFindings(dir, [stack('A')], [stack('A'), stack('B')]).map(({ level }) => level)).toEqual([
      'warning',
      'error',
    ]);
  });

  it('leaves the construct annotations to the manifest', () => {
    write({
      pluginReports: [
        {
          pluginName: 'Construct Annotations',
          conclusion: 'failure',
          violations: [violation('error', 'A')],
        },
      ],
    });
    expect(readPluginFindings(dir, [stack('A')], [stack('A'), stack('B')])).toEqual([]);
  });

  it('counts an unselected stack holding a selected nested Stage as another stack', () => {
    write(plugin('failure', [violation('error', 'Pipeline'), violation('error', 'Pipeline/Prod/Helper')]));
    const all = [stack('Pipeline'), stack('Pipeline/Prod/Api', 'Pipeline/Prod')];
    const found = readPluginFindings(dir, [all[1]!], all);
    expect(found.map(({ level, constructs }) => [level, ...constructs])).toEqual([
      ['error', 'Pipeline/Prod/Helper'],
      ['warning'],
    ]);
  });

  it.each([
    ['Pipeline', 'error'],
    ['Pipeline/Group/Prod/Api', 'warning'],
  ])('leaves a construct grouping a Stage to the stack around it, selecting %s', (id, level) => {
    write(plugin('failure', [violation('error', 'Pipeline/Group/Helper')]));
    const all = [stack('Pipeline'), stack('Pipeline/Group/Prod/Api', 'Pipeline/Group/Prod')];
    const selected = all.filter(({ displayName }) => displayName === id);
    expect(readPluginFindings(dir, selected, all).map((found) => found.level)).toEqual([level]);
  });

  it('knows a Stage that holds only another Stage', () => {
    write(plugin('failure', [violation('error', 'Pipeline/Outer/Helper')]));
    const api = {
      ...stack('Pipeline/Outer/Inner/Api', 'Pipeline/Outer/Inner'),
      outerStagePaths: ['Pipeline/Outer'],
    };
    const found = readPluginFindings(dir, [api], [stack('Pipeline'), api]);
    expect(found.map(({ level }) => level)).toEqual(['error']);
  });

  it('warns about an annotated error of an unselected stack inside a selected one', () => {
    write({
      pluginReports: [
        {
          pluginName: 'Construct Annotations',
          conclusion: 'failure',
          violations: [violation('error', 'Pipeline/Prod/Api')],
        },
      ],
    });
    const all = [stack('Pipeline'), stack('Pipeline/Prod/Api', 'Pipeline/Prod')];
    const found = readPluginFindings(dir, [all[0]!], all);
    expect(found.map(({ level }) => level)).toEqual(['warning']);
  });

  it.each([
    [['Pipeline/Prod/Api'], ['Pipeline/Prod/Helper']],
    [['Pipeline', 'Pipeline/Prod/Api'], undefined],
  ])('gives a Stage annotation that no manifest of %j holds', (ids, constructs) => {
    write({
      pluginReports: [
        {
          pluginName: 'Construct Annotations',
          conclusion: 'failure',
          violations: [violation('error', 'Pipeline/Prod/Helper')],
        },
      ],
    });
    const all = [stack('Pipeline'), stack('Pipeline/Prod/Api', 'Pipeline/Prod')];
    const selected = all.filter(({ displayName }) => ids.includes(displayName));
    expect(readPluginFindings(dir, selected, all).map((found) => found.constructs)).toEqual(
      constructs ? [constructs] : []
    );
  });

  it('warns about an annotated error of an unselected stack, which stops the synthesis', () => {
    write({
      pluginReports: [
        {
          pluginName: 'Construct Annotations',
          conclusion: 'failure',
          violations: [violation('error', 'A'), violation('error', 'B')],
        },
      ],
    });
    const found = readPluginFindings(dir, [stack('A')], [stack('A'), stack('B')]);
    expect(found.map(({ level }) => level)).toEqual(['warning']);
    expect(found[0]?.message).toContain('1 error(s) in stacks that were not selected');
  });

  it('keeps an annotation that belongs to no stack, which the manifest lacks', () => {
    write({
      pluginReports: [
        {
          pluginName: 'Construct Annotations',
          conclusion: 'failure',
          violations: [violation('error', 'S'), violation('error', 'S/A/Queue')],
        },
      ],
    });
    const found = readPluginFindings(dir, [stack('S/A')], [stack('S/A')]);
    expect(found.map(({ constructs }) => constructs)).toEqual([['S']]);
  });

  it.each([
    ['not json', /invalid JSON/],
    [{}, /no "pluginReports" list/],
    [{ pluginReports: ['x'] }, /no object/],
  ])('refuses a malformed report: %j', (content, message) => {
    write(content);
    expect(() => readPluginFindings(dir, [stack('A')], [stack('A'), stack('B')])).toThrow(message);
  });

  it('refuses a report linked from outside the assembly', () => {
    const other = mkdtempSync(join(tmpdir(), 'cdkd-validation-other-'));
    writeFileSync(join(other, 'r.json'), JSON.stringify(plugin('success', [])));
    symlinkSync(join(other, 'r.json'), join(dir, 'validation-report.json'));
    expect(() => readPluginFindings(dir, [stack('A')], [stack('A'), stack('B')])).toThrow(/outside the cloud assembly/);
    rmSync(other, { recursive: true, force: true });
  });

  it('ignores a report an earlier synthesis left, and reads one written again', () => {
    write(plugin('failure', [violation('error', 'A')]));
    const stamp = validationReportStamp(dir);
    expect(readPluginFindings(dir, [stack('A')], [stack('A'), stack('B')], stamp)).toEqual([]);
    utimesSync(join(dir, 'validation-report.json'), new Date(), new Date(Date.now() + 5000));
    expect(readPluginFindings(dir, [stack('A')], [stack('A'), stack('B')], stamp)).toHaveLength(1);
  });
});
