/**
 * Only `__proto__` and NEVER_INDEXED discriminate; `constructor`/`toString` rows pass on a `{}`
 * literal too.
 */
import { describe, it, expect } from 'vite-plus/test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { indexGrandchildTemplatePaths } from '../../../src/cli/commands/import.js';
import {
  buildPerStackImportNodes,
  indexNestedTemplatePaths,
  type CdkdStateStackTree,
} from '../../../src/cli/commands/export.js';
import { indexNestedChildTemplates } from '../../../src/cli/commands/diff-recursive.js';
import { AssemblyReader } from '../../../src/synthesis/assembly-reader.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const INHERITED_NAMES = ['__proto__', 'constructor', 'toString'] as const;
const NEVER_INDEXED = 'toLocaleString';

function tmp(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'cdkd-3480-')));
}

/**
 * JSON text on purpose: `{ __proto__: ... }` in a JS literal sets the prototype instead of
 * creating a key.
 */
function assembly(rows: readonly string[]): { dir: string; parentPath: string } {
  const dir = join(tmp(), 'cdk.out');
  mkdirSync(dir);
  writeFileSync(join(dir, 'child.nested.template.json'), '{"Resources":{}}');
  const row = '{"Type":"AWS::CloudFormation::Stack","Metadata":{"aws:asset:path":"child.nested.template.json"}}';
  const resources = [...rows, 'Ordinary'].map((k) => `${JSON.stringify(k)}:${row}`).join(',');
  const parentPath = join(dir, 'Parent.template.json');
  writeFileSync(parentPath, `{"Resources":{${resources}}}`);
  return { dir, parentPath };
}

function parse(parentPath: string): CloudFormationTemplate {
  return JSON.parse(readFileSync(parentPath, 'utf-8')) as CloudFormationTemplate;
}

function assertOwnKeyIndex(index: Record<string, string>, childPath: string): void {
  for (const name of INHERITED_NAMES) {
    expect(Object.keys(index)).toContain(name);
    expect(Object.hasOwn(index, name)).toBe(true);
    expect(index[name]).toBe(childPath);
  }
  expect(index['Ordinary']).toBe(childPath);
  expect(index[NEVER_INDEXED]).toBeUndefined();
  expect(Object.hasOwn(index, NEVER_INDEXED)).toBe(false);
  expect(!index[NEVER_INDEXED]).toBe(true);
}

describe('nested-template indexes keep a template-derived key as an own key (#3480)', () => {
  it('AssemblyReader.extractStackInfo — the ROOT index deploy / diff / import / export consume', () => {
    const { dir } = assembly(INHERITED_NAMES);
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({
        version: '36.0.0',
        artifacts: {
          Parent: {
            type: 'aws:cloudformation:stack',
            environment: 'aws://123456789012/us-east-1',
            properties: { templateFile: 'Parent.template.json', stackName: 'Parent' },
          },
        },
      })
    );

    const reader = new AssemblyReader();
    const stacks = reader.readAssembly(dir, reader.readManifest(dir)).stacks;
    const index = stacks.find((s) => s.stackName === 'Parent')?.nestedTemplates;

    expect(index).toBeDefined();
    assertOwnKeyIndex(index!, join(dir, 'child.nested.template.json'));
  });

  it('diff-recursive.indexNestedChildTemplates — the recursive diff walk', () => {
    const { dir, parentPath } = assembly(INHERITED_NAMES);

    const index = indexNestedChildTemplates(parse(parentPath), parentPath);

    assertOwnKeyIndex(index, join(dir, 'child.nested.template.json'));
  });

  it('export.indexNestedTemplatePaths — the cdkd export walk', () => {
    const { dir, parentPath } = assembly(INHERITED_NAMES);

    const index = indexNestedTemplatePaths(
      parse(parentPath) as unknown as Record<string, unknown>,
      dir
    );

    assertOwnKeyIndex(index, join(dir, 'child.nested.template.json'));
  });

  it('import.indexGrandchildTemplatePaths — the CFn-migration walk', () => {
    const { dir, parentPath } = assembly(INHERITED_NAMES);

    const index = indexGrandchildTemplatePaths(parse(parentPath), parentPath);

    assertOwnKeyIndex(index, join(dir, 'child.nested.template.json'));
  });

  it('a template with no indexable nested row still yields no index at all, not a populated one', () => {
    const dir = join(tmp(), 'cdk.out');
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'Parent.template.json'),
      '{"Resources":{"toString":{"Type":"AWS::CloudFormation::Stack"}}}'
    );
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({
        version: '36.0.0',
        artifacts: {
          Parent: {
            type: 'aws:cloudformation:stack',
            environment: 'aws://123456789012/us-east-1',
            properties: { templateFile: 'Parent.template.json', stackName: 'Parent' },
          },
        },
      })
    );

    const reader = new AssemblyReader();
    const stacks = reader.readAssembly(dir, reader.readManifest(dir)).stacks;

    expect(stacks.find((s) => s.stackName === 'Parent')?.nestedTemplates).toBeUndefined();
  });

  it('export.buildPerStackImportNodes refuses a child row named toString instead of reading a prototype member', () => {
    const state = {
      version: 10 as const,
      stackName: 'Root',
      region: 'us-east-1',
      resources: {},
      outputs: {},
      lastModified: 0,
    };
    const child: CdkdStateStackTree = {
      stackName: 'Root~toString',
      region: 'us-east-1',
      state,
      nestedChildren: new Map(),
    };
    const tree: CdkdStateStackTree = {
      stackName: 'Root',
      region: 'us-east-1',
      state,
      nestedChildren: new Map([['toString', child]]),
    };

    // Use the production builder so a `{}` literal regression fails; `Resources: {}` avoids its
    // early return.
    const emptyIndex = indexNestedTemplatePaths({ Resources: {} }, tmp());

    expect(() =>
      buildPerStackImportNodes('Root', { Resources: {} }, emptyIndex, 'json', tree)
    ).toThrow(/no Metadata\['aws:asset:path'\]/);
  });
});
