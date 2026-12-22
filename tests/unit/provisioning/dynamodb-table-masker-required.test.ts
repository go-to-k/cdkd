import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript-v6';
import { companionFiles } from '../../../scripts/provider-companion-files.js';

const SUBJECT = fileURLToPath(
  new URL('../../../src/provisioning/providers/dynamodb-table-provider.ts', import.meta.url)
);

/** Keep these floors literal; a drop means the walk stopped seeing masker parameters. */
const MIN_MASKER_PARAMETERS = 41;

const MIN_MASKER_PARAMETERS_BY_FILE: Readonly<Record<string, number>> = {
  'dynamodb-table-provider.ts': 2,
  'dynamodb-table/capacity.ts': 1,
  'dynamodb-table/create.ts': 1,
  'dynamodb-table/gsi-updates.ts': 3,
  'dynamodb-table/index-throughput.ts': 7,
  'dynamodb-table/index-warnings.ts': 7,
  'dynamodb-table/kinesis.ts': 4,
  'dynamodb-table/streams.ts': 5,
  'dynamodb-table/table-helpers.ts': 1,
  'dynamodb-table/table-settings.ts': 1,
  'dynamodb-table/update-billing.ts': 2,
  'dynamodb-table/update-preflight.ts': 2,
  'dynamodb-table/update-settings.ts': 3,
  'dynamodb-table/waits.ts': 2,
};

function isMaskerType(node: ts.TypeNode): boolean {
  const text = node.getText().replace(/\s+/g, ' ').trim();
  if (text === 'SecretMasker') return true;
  return /^\(\s*[A-Za-z_$][\w$]*\s*:\s*string\s*\)\s*=>\s*string$/.test(text);
}

interface MaskerParameter {
  readonly owner: string;
  readonly line: number;
  readonly hasInitializer: boolean;
  readonly isOptional: boolean;
}

function collectMaskerParameters(): MaskerParameter[] {
  const found: MaskerParameter[] = [];
  for (const file of [SUBJECT, ...companionFiles(SUBJECT)]) collectMaskerParametersIn(file, found);
  return found;
}

function collectMaskerParametersIn(file: string, found: MaskerParameter[]): void {
  const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);

  const ownerOf = (node: ts.Node): string => {
    let cur: ts.Node | undefined = node.parent;
    while (cur !== undefined) {
      if (ts.isFunctionLike(cur)) {
        const name = (cur as { name?: ts.Node }).name;
        if (name !== undefined && ts.isIdentifier(name as ts.Identifier)) {
          return (name as ts.Identifier).text;
        }
        return '<anonymous>';
      }
      cur = cur.parent;
    }
    return '<module>';
  };

  const visit = (node: ts.Node): void => {
    if (ts.isParameter(node) && node.type !== undefined) {
      if (isMaskerType(node.type)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
        found.push({
          owner: `${file.slice(file.lastIndexOf('/providers/') + 11)}:${ownerOf(node)}`,
          line: line + 1,
          hasInitializer: node.initializer !== undefined,
          isOptional: node.questionToken !== undefined,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

describe('AWS::DynamoDB::Table provider: the masker parameter is REQUIRED (issue #3364)', () => {
  const parameters = collectMaskerParameters();

  it('finds every SecretMasker parameter in the provider', () => {
    expect(parameters.length).toBeGreaterThanOrEqual(MIN_MASKER_PARAMETERS);
  });

  it('finds every file\'s SecretMasker parameters, file by file', () => {
    const byFile = new Map<string, number>();
    for (const p of parameters) {
      const file = p.owner.slice(0, p.owner.indexOf(':'));
      byFile.set(file, (byFile.get(file) ?? 0) + 1);
    }
    const short = Object.entries(MIN_MASKER_PARAMETERS_BY_FILE)
      .filter(([file, floor]) => (byFile.get(file) ?? 0) < floor)
      .map(([file, floor]) => `${file}: ${byFile.get(file) ?? 0} < ${floor}`);
    expect(short).toEqual([]);
  });

  it('declares none of them with an identity (or any) default', () => {
    const defaulted = parameters
      .filter((p) => p.hasInitializer)
      .map((p) => `${p.owner} (line ${p.line})`);
    expect(defaulted).toEqual([]);
  });

  it('declares none of them optional', () => {
    const optional = parameters
      .filter((p) => p.isOptional)
      .map((p) => `${p.owner} (line ${p.line})`);
    expect(optional).toEqual([]);
  });
});
