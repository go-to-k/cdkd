/**
 * CloudFormation would not escape the values cdkd's own expansion of `Fn::ToJsonString` leaves to
 * the deploy, so `cdkd export` hands it no template holding one (go-to-k/cdkd#9909).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { buildPerStackImportNodes } from '../../../src/cli/commands/export/stack-tree.js';
import { jsonTextNode } from '../../../src/utils/json-text-mark.js';

const marked = { 'Fn::Join': ['', ['{"a":"', jsonTextNode({ Ref: 'P' }, 1), '"}']] };
const holding = (value: unknown) => ({
  Resources: { Param: { Type: 'AWS::SSM::Parameter', Properties: { Value: value } } },
});

describe('cdkd export of a template cdkd escapes values in', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cdkd-9909-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const build = (root: Record<string, unknown>, child: unknown) => {
    const path = join(dir, 'Child.json');
    writeFileSync(path, JSON.stringify(child));
    const node = (stackName: string, nestedChildren: Map<string, unknown>) => ({
      stackName,
      region: 'us-east-1',
      state: { resources: {} },
      nestedChildren,
    });
    const tree = node('Root', new Map([['Child', node('Root~Child', new Map())]]));
    return () => buildPerStackImportNodes('Root', root, { Child: path }, 'json', tree as never);
  };

  it('refuses the root and a nested stack, naming where', () => {
    const plain = holding({ Ref: 'P' });
    expect(build(plain, plain)().size).toBe(2);
    expect(build(plain, holding(marked))).toThrow(/Param.*Root~Child.*Pass a literal value/s);
    expect(build(holding(marked), plain)).toThrow(/Param.*stack.*Root/s);
    expect(build({ ...plain, Outputs: { O: { Value: marked } } }, plain)).toThrow(/Outputs/);
    const named = { Resources: { Outputs: holding(marked).Resources.Param }, Outputs: {} };
    expect(build(named, plain)).toThrow(/Outputs/);
  });
});
