import { describe, it, expect, beforeAll, afterAll } from 'vite-plus/test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import ts from 'typescript-v6';
import { companionFiles } from '../../../scripts/provider-companion-files.ts';
import {
  definedAttributes,
  stringifyIfAssigned,
} from '../../../src/provisioning/attribute-map.js';

describe('definedAttributes (issue #3077)', () => {
  it('omits undefined and null, and keeps every other value verbatim -- an empty string included', () => {
    const out = definedAttributes({
      Undefined: undefined,
      Null: null,
      Empty: '',
      False: false,
      Zero: 0,
      EmptyList: [],
      EmptyObject: {},
      Str: 'i-1',
    });
    expect(out).toStrictEqual({
      Empty: '',
      False: false,
      Zero: 0,
      EmptyList: [],
      EmptyObject: {},
      Str: 'i-1',
    });
    for (const key of ['Undefined', 'Null']) {
      expect(Object.hasOwn(out, key)).toBe(false);
    }
    expect(out['Empty']).toBe('');
  });

  it('returns a fresh object rather than mutating its input', () => {
    const input = { A: 'a', B: undefined };
    const out = definedAttributes(input);
    expect(out).not.toBe(input);
    expect(Object.hasOwn(input, 'B')).toBe(true);
  });
});

describe('stringifyIfAssigned (issue #3077)', () => {
  it('stringifies an assigned number, including 0, and passes a string through', () => {
    expect(stringifyIfAssigned(5432)).toBe('5432');
    expect(stringifyIfAssigned(0)).toBe('0');
    expect(stringifyIfAssigned('8182')).toBe('8182');
  });

  it('answers undefined for an unassigned field so the key is dropped, never the literal "undefined"', () => {
    expect(stringifyIfAssigned(undefined)).toBeUndefined();
    expect(stringifyIfAssigned(null)).toBeUndefined();
    expect(String(undefined)).toBe('undefined');
    // `toStrictEqual`: `toEqual` ignores `undefined`-valued keys.
    expect(definedAttributes({ Port: stringifyIfAssigned(undefined) })).toStrictEqual({});
  });
});

const PROVIDERS_DIR = join(process.cwd(), 'src', 'provisioning', 'providers');

const ALLOW_LISTED_SITES: ReadonlyArray<readonly [string, string]> = [];

interface Hit {
  file: string;
  line: number;
  text: string;
}

interface Scan {
  hits: Hit[];
  files: number;
  attributeValues: number;
  filesWithAttributes: Set<string>;
  hoistedResolved: number;
  helperCallsResolved: number;
  builderAssignments: number;
  depthDropped: number;
}

function scanProviders(providersDir: string = PROVIDERS_DIR): Scan {
  const families = new Map<string, readonly string[]>();
  const files = readdirSync(providersDir)
    .filter((f) => f.endsWith('.ts'))
    .sort()
    .flatMap((f) => {
      const family = [
        f,
        ...companionFiles(join(providersDir, f)).map((c) => relative(providersDir, c)),
      ];
      for (const member of family) families.set(member, family);
      return family;
    });
  const parsed = new Map<string, ts.SourceFile>();
  const parse = (file: string): ts.SourceFile => {
    let sf = parsed.get(file);
    if (sf === undefined) {
      const path = join(providersDir, file);
      sf = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
      parsed.set(file, sf);
    }
    return sf;
  };
  const recorded = new Set<string>();
  const scan: Scan = {
    hits: [],
    files: files.length,
    attributeValues: 0,
    filesWithAttributes: new Set(),
    hoistedResolved: 0,
    helperCallsResolved: 0,
    builderAssignments: 0,
    depthDropped: 0,
  };

  const isEmptyStringLiteral = (node: ts.Node): boolean =>
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === '';

  const isEmptyStringFallback = (node: ts.Node): node is ts.BinaryExpression =>
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
    isEmptyStringLiteral(node.right);

  const enclosingFunction = (node: ts.Node): ts.Node | undefined => {
    let cur: ts.Node | undefined = node.parent;
    while (cur !== undefined && !ts.isFunctionLike(cur)) cur = cur.parent;
    return cur;
  };

  const findLocalDeclaration = (sf: ts.SourceFile, name: string): ts.Node | undefined => {
    let found: ts.Node | undefined;
    const look = (n: ts.Node): void => {
      if (found) return;
      if (
        (ts.isMethodDeclaration(n) || ts.isFunctionDeclaration(n)) &&
        n.name !== undefined &&
        n.name.getText() === name &&
        n.body !== undefined
      ) {
        found = n;
        return;
      }
      ts.forEachChild(n, look);
    };
    look(sf);
    return found;
  };

  const findFamilyDeclaration = (
    file: string,
    name: string,
    kind: 'function' | 'method'
  ): ts.Node | undefined => {
    const matches = (families.get(file) ?? [])
      .filter((member) => member !== file)
      .flatMap((member) =>
        parse(member).statements.flatMap((st): ts.Node[] => {
          if (kind === 'function') {
            return ts.isFunctionDeclaration(st) && st.name?.text === name && st.body !== undefined
              ? [st]
              : [];
          }
          if (!ts.isClassDeclaration(st)) return [];
          return st.members.filter(
            (m) => ts.isMethodDeclaration(m) && m.name.getText() === name && m.body !== undefined
          );
        })
      );
    return matches.length === 1 ? matches[0] : undefined;
  };

  const fileOf = (node: ts.Node): string => relative(providersDir, node.getSourceFile().fileName);

  const delegatedName = (method: ts.Node): string | undefined => {
    if (!ts.isMethodDeclaration(method) || method.body === undefined) return undefined;
    const stmts = method.body.statements;
    if (stmts.length !== 1) return undefined;
    const only = stmts[0]!;
    if (!ts.isReturnStatement(only) || only.expression === undefined) return undefined;
    let expr: ts.Expression = only.expression;
    if (ts.isAwaitExpression(expr)) expr = expr.expression;
    if (
      !ts.isCallExpression(expr) ||
      !ts.isPropertyAccessExpression(expr.expression) ||
      expr.expression.name.text !== 'call' ||
      !ts.isIdentifier(expr.expression.expression) ||
      expr.arguments[0]?.kind !== ts.SyntaxKind.ThisKeyword
    ) {
      return undefined;
    }
    return expr.expression.expression.text;
  };

  const findCallee = (call: ts.CallExpression): ts.Node | undefined => {
    const callee = call.expression;
    const name = ts.isPropertyAccessExpression(callee)
      ? callee.name.text
      : ts.isIdentifier(callee)
        ? callee.text
        : undefined;
    if (name === undefined) return undefined;
    const isThisCall =
      ts.isPropertyAccessExpression(callee) && callee.expression.kind === ts.SyntaxKind.ThisKeyword;
    const file = fileOf(call);
    let found =
      findLocalDeclaration(call.getSourceFile(), name) ??
      (ts.isIdentifier(callee)
        ? findFamilyDeclaration(file, name, 'function')
        : isThisCall
          ? findFamilyDeclaration(file, name, 'method')
          : undefined);
    const target = found === undefined ? undefined : delegatedName(found);
    if (found !== undefined && target !== undefined) {
      // Top-level functions only: a bare-name lookup would find the delegator itself.
      const delegate =
        found
          .getSourceFile()
          .statements.find(
            (st): st is ts.FunctionDeclaration =>
              ts.isFunctionDeclaration(st) && st.name?.text === target && st.body !== undefined
          ) ?? findFamilyDeclaration(fileOf(found), target, 'function');
      if (delegate !== undefined) found = delegate;
    }
    return found;
  };

  for (const file of files) {
    const sf = parse(file);
    const visited = new Set<ts.Node>();

    const record = (n: ts.Node): void => {
      const nodeFile = fileOf(n);
      const key = `${nodeFile}:${n.getStart()}`;
      if (recorded.has(key)) return;
      recorded.add(key);
      const { line } = n.getSourceFile().getLineAndCharacterOfPosition(n.getStart());
      scan.hits.push({ file: nodeFile, line: line + 1, text: n.getText().replace(/\s+/g, ' ') });
    };

    const findDeclaration = (name: string, fn: ts.Node): ts.VariableDeclaration | undefined => {
      let found: ts.VariableDeclaration | undefined;
      const look = (n: ts.Node): void => {
        if (found) return;
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name) {
          found = n;
          return;
        }
        ts.forEachChild(n, look);
      };
      look(fn);
      return found;
    };

    const builderWrites = (name: string, fn: ts.Node): ts.Expression[] => {
      const out: ts.Expression[] = [];
      const look = (n: ts.Node): void => {
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          const target = n.left;
          const isBuilderWrite =
            (ts.isElementAccessExpression(target) || ts.isPropertyAccessExpression(target)) &&
            ts.isIdentifier(target.expression) &&
            target.expression.text === name;
          const isReassignment = ts.isIdentifier(target) && target.text === name;
          if (isBuilderWrite || isReassignment) out.push(n.right);
        }
        ts.forEachChild(n, look);
      };
      look(fn);
      return out;
    };

    const unwrap = (node: ts.Node): ts.Node => {
      let cur = node;
      for (;;) {
        if (ts.isAwaitExpression(cur) || ts.isParenthesizedExpression(cur)) cur = cur.expression;
        else if (ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur)) cur = cur.expression;
        else if (ts.isNonNullExpression(cur)) cur = cur.expression;
        else return cur;
      }
    };

    const isManufacturedEmpty = (node: ts.Node): boolean => {
      if (!isEmptyStringLiteral(node)) return false;
      const parent = node.parent;
      if (parent === undefined) return false;
      if (ts.isPropertyAssignment(parent)) return parent.initializer === node;
      if (ts.isVariableDeclaration(parent)) return parent.initializer === node;
      if (ts.isBinaryExpression(parent)) {
        return parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === node;
      }
      if (ts.isConditionalExpression(parent)) {
        return parent.whenTrue === node || parent.whenFalse === node;
      }
      return false;
    };

    const scanLiteral = (node: ts.Node): void => {
      if (isEmptyStringFallback(node) || isManufacturedEmpty(node)) record(node);
      ts.forEachChild(node, scanLiteral);
    };

    const followCall = (call: ts.CallExpression, depth: number): boolean => {
      const callee = findCallee(call);
      if (
        callee === undefined ||
        !(ts.isMethodDeclaration(callee) || ts.isFunctionDeclaration(callee))
      ) {
        return false;
      }
      scan.helperCallsResolved += 1;
      const returns: ts.Expression[] = [];
      const collect = (n: ts.Node): void => {
        if (ts.isReturnStatement(n) && n.expression !== undefined) returns.push(n.expression);
        if (n !== callee && ts.isFunctionLike(n)) return;
        ts.forEachChild(n, collect);
      };
      collect(callee.body!);
      for (const r of returns) scanAttributesValue(r, callee, depth + 1);
      return true;
    };

    const scanCallArguments = (call: ts.CallExpression, fn: ts.Node | undefined, depth: number): void => {
      for (const arg of call.arguments) scanAttributesValue(arg, fn, depth + 1);
      const callee = unwrap(call.expression);
      if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
        const receiver = unwrap(callee.expression);
        if (receiver.kind !== ts.SyntaxKind.ThisKeyword) {
          scanAttributesValue(receiver, fn, depth + 1);
        }
      }
    };

    const scanAttributesValue = (raw: ts.Node, fn: ts.Node | undefined, depth: number): void => {
      // Do not lower the cap: spread-shaped chains reach depth 4. Skipped values are counted;
      // `visited` bounds cycles.
      if (depth > 4) {
        scan.depthDropped += 1;
        return;
      }
      if (visited.has(raw)) return;
      visited.add(raw);
      const value = unwrap(raw);
      if (ts.isIdentifier(value) && fn !== undefined) {
        const decl = findDeclaration(value.text, fn);
        if (decl === undefined) return;
        scan.hoistedResolved += 1;
        if (decl.initializer !== undefined) scanAttributesValue(decl.initializer, fn, depth + 1);
        for (const rhs of builderWrites(value.text, fn)) {
          scan.builderAssignments += 1;
          scanLiteral(rhs);
        }
        return;
      }
      if (ts.isCallExpression(value)) {
        followCall(value, depth);
        scanCallArguments(value, fn, depth);
        return;
      }
      if (ts.isObjectLiteralExpression(value)) {
        for (const prop of value.properties) {
          if (ts.isPropertyAssignment(prop)) {
            const pv = unwrap(prop.initializer);
            if (ts.isIdentifier(pv) && fn !== undefined) {
              const decl = findDeclaration(pv.text, fn);
              if (decl !== undefined) {
                scan.hoistedResolved += 1;
                if (decl.initializer !== undefined) scanLiteral(decl.initializer);
                for (const rhs of builderWrites(pv.text, fn)) scanLiteral(rhs);
              }
            } else if (ts.isCallExpression(pv)) {
              followCall(pv, depth);
              scanCallArguments(pv, fn, depth);
            } else {
              scanLiteral(prop);
            }
          } else if (ts.isShorthandPropertyAssignment(prop) && fn !== undefined) {
            const decl = findDeclaration(prop.name.text, fn);
            if (decl !== undefined) {
              scan.hoistedResolved += 1;
              if (decl.initializer !== undefined) scanLiteral(decl.initializer);
              for (const rhs of builderWrites(prop.name.text, fn)) scanLiteral(rhs);
            }
          } else if (ts.isSpreadAssignment(prop)) {
            scanAttributesValue(prop.expression, fn, depth + 1);
          } else {
            scanLiteral(prop);
          }
        }
        return;
      }
      scanLiteral(value);
    };

    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAssignment(node) && node.name.getText() === 'attributes') {
        scan.attributeValues += 1;
        scan.filesWithAttributes.add(file);
        scanAttributesValue(node.initializer, enclosingFunction(node), 0);
      }
      if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'attributes') {
        scan.attributeValues += 1;
        scan.filesWithAttributes.add(file);
        scanAttributesValue(node.name, enclosingFunction(node), 0);
      }
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'attributes' &&
        node.initializer !== undefined
      ) {
        scan.attributeValues += 1;
        scan.filesWithAttributes.add(file);
        scanAttributesValue(node.name, enclosingFunction(node), 0);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return scan;
}

const FLOORS = {
  attributeValues: 330,
  hoistedResolved: 190,
  helperCallsResolved: 90,
  builderAssignments: 76,
};
// A cap, not a floor: growth means a new deep chain the walk no longer sees, so investigate it.
// The SDK response behind each metering policy attribute is past the depth (#8878).
// Then the data lake settings ownership record, a JSON text, and the two such texts that a revert
// which wrote nothing copies back as recorded (#8998).
// So are the detector, version and event type behind each detector attribute (#9003).
// And the Ctrl-C mode an EMR and an FSx wait are passed, a literal (#9884).
// And the two arms of the declared-or-generated name a subnet group attribute carries, which
// `storedName` wraps (#9987).
const DEPTH_DROPPED_CAP = 98;

function allowListVerdict(
  scan: Scan,
  allowListed: ReadonlyArray<readonly [string, string]> = ALLOW_LISTED_SITES
): { unexpected: string[]; unconsumed: string[] } {
  const remaining = [...allowListed];
  const unexpected: string[] = [];
  for (const h of scan.hits) {
    const i = remaining.findIndex(([file, text]) => file === h.file && text === h.text);
    if (i >= 0) remaining.splice(i, 1);
    else unexpected.push(`${h.file}:${h.line}: ${h.text}`);
  }
  return { unexpected, unconsumed: remaining.map(([file, text]) => `${file}: ${text}`) };
}

describe('no provider records an attribute as `?? \'\'` (issue #3077 fence)', () => {
  const scan = scanProviders();

  it('parsed a real population of provider files, attribute values and every followed shape (parser floors)', () => {
    expect(scan.files).toBeGreaterThanOrEqual(72);
    expect(scan.attributeValues).toBeGreaterThanOrEqual(FLOORS.attributeValues);
    expect([...scan.filesWithAttributes]).toEqual(
      expect.arrayContaining([
        'dynamodb-globaltable/create-commit.ts',
        'dynamodb-globaltable/update-indexes.ts',
        'stepfunctions/update.ts',
        'stepfunctions/read-state.ts',
      ])
    );
    expect(scan.hoistedResolved).toBeGreaterThanOrEqual(FLOORS.hoistedResolved);
    expect(scan.helperCallsResolved).toBeGreaterThanOrEqual(FLOORS.helperCallsResolved);
    expect(scan.builderAssignments).toBeGreaterThanOrEqual(FLOORS.builderAssignments);
    expect(
      scan.depthDropped,
      'values past the depth cap grew: a new deep chain the walk no longer sees -- find it and either raise the cap with a reason or shorten the chain'
    ).toBeLessThanOrEqual(DEPTH_DROPPED_CAP);
  });

  it('finds no `?? \'\'` / `|| \'\'` / manufactured `\'\'` reachable from an attributes value beyond the allow-listed sites, one hit per entry', () => {
    expect(
      allowListVerdict(scan).unexpected,
      'record the attribute through `definedAttributes` (src/provisioning/attribute-map.ts) so an unassigned read-back is ABSENT, not \'\''
    ).toEqual([]);
  });

  it('still matches every allow-listed site, so a fixed site retires its entry', () => {
    expect(
      allowListVerdict(scan).unconsumed,
      'allow-list entries no longer present in the source'
    ).toEqual([]);
  });

  it('the allow-list is EMPTY: the two AWS::EC2::SecurityGroup VpcId entries were retired by issue #3097', () => {
    expect(ALLOW_LISTED_SITES).toEqual([]);
    expect(scan.hits.filter((h) => h.text.includes("properties['VpcId']"))).toEqual([]);
  });
});

const SHAPE_FIXTURES: ReadonlyArray<{ name: string; source: string; hit: string | null }> = [
  {
    name: 'literal ?? \'\'',
    source: `return { physicalId: id, attributes: { Arn: resp.arn ?? '' } };`,
    hit: "resp.arn ?? ''",
  },
  {
    name: 'literal || \'\'',
    source: `return { physicalId: id, attributes: { Arn: resp.arn || '' } };`,
    hit: "resp.arn || ''",
  },
  {
    name: 'empty template literal fallback',
    source: 'return { physicalId: id, attributes: { Arn: resp.arn ?? `` } };',
    hit: 'resp.arn ?? ``',
  },
  {
    name: 'bare \'\' property',
    source: `return { physicalId: id, attributes: { Arn: '' } };`,
    hit: "''",
  },
  {
    name: 'hoisted const ?? \'\'',
    source: `const arn = resp.arn ?? ''; return { physicalId: id, attributes: { Arn: arn } };`,
    hit: "resp.arn ?? ''",
  },
  {
    name: 'hoisted const initialized to \'\'',
    source: `const arn = ''; return { physicalId: id, attributes: { Arn: arn } };`,
    hit: "''",
  },
  {
    name: 'let initialized to \'\' then reassigned (the pre-fix VPC shape)',
    source: `let x = ''; try { x = resp.id!; } catch {} return { physicalId: id, attributes: { Arn: x } };`,
    hit: "''",
  },
  {
    name: 'let reassigned with || \'\'',
    source: `let x: string | undefined; x = resp.id || ''; return { physicalId: id, attributes: { Arn: x } };`,
    hit: "resp.id || ''",
  },
  {
    name: 'builder write ?? \'\'',
    source: `const attributes: Record<string, unknown> = {}; attributes['Arn'] = resp.arn ?? ''; return { physicalId: id, attributes };`,
    hit: "resp.arn ?? ''",
  },
  {
    name: 'builder write of bare \'\'',
    source: `const attributes: Record<string, unknown> = {}; attributes['Arn'] = ''; return { physicalId: id, attributes };`,
    hit: "''",
  },
  {
    name: 'conditional branch \'\' (then)',
    source: `return { physicalId: id, attributes: { Arn: resp.id === undefined ? '' : resp.id } };`,
    hit: "''",
  },
  {
    name: 'conditional branch \'\' (else)',
    source: `return { physicalId: id, attributes: { Arn: cond ? resp.id : '' } };`,
    hit: "''",
  },
  {
    name: 'same-file helper return',
    source: `return { physicalId: id, attributes: this.toAttributes(resp) }; } private toAttributes(r: Resp): Record<string, unknown> { return { Arn: r.arn ?? '' };`,
    hit: "r.arn ?? ''",
  },
  {
    name: 'call argument (a hoisted const inside definedAttributes)',
    source: `const arn = resp.arn ?? ''; return { physicalId: id, attributes: definedAttributes({ Arn: arn }) };`,
    hit: "resp.arn ?? ''",
  },
  {
    name: 'followed helper\'s argument',
    source: `return { physicalId: id, attributes: this.build(resp, resp.name ?? '') }; } private build(r: Resp, n: string): Record<string, unknown> { return { Name: n };`,
    hit: "resp.name ?? ''",
  },
  {
    name: 'method-call receiver',
    source: `return { physicalId: id, attributes: { Arn: [resp.arn ?? ''].join('') } };`,
    hit: "resp.arn ?? ''",
  },
  {
    name: 'spread of a helper return',
    source: `return { physicalId: id, attributes: { ...this.toAttributes(resp) } }; } private toAttributes(r: Resp): Record<string, unknown> { return definedAttributes({ Arn: r.arn ?? '' });`,
    hit: "r.arn ?? ''",
  },
  {
    name: 'NOT FOLLOWED: per-member arrow helper (ec2-provider.ts publicMember)',
    source: `const member = (v: string | undefined): string => v ?? ''; return { physicalId: id, attributes: { Arn: member(resp.arn) } };`,
    hit: null,
  },
  {
    name: 'a fallback spelled inline anywhere in a property value\'s expression IS seen',
    source: `return { physicalId: id, attributes: { Arn: 'arn:' + String(resp.arn ?? '') } };`,
    hit: "resp.arn ?? ''",
  },
  {
    name: 'NOT FOLLOWED: a call nested inside a property value\'s expression is not resolved to its body',
    source: `return { physicalId: id, attributes: { Arn: 'arn:' + this.suffix(resp) } }; } private suffix(r: Resp): string { return r.arn ?? '';`,
    hit: null,
  },
  {
    name: 'NOT a manufactured value: \'\' as a join separator',
    source: `return { physicalId: id, attributes: { Arn: [resp.a, resp.b].join('') } };`,
    hit: null,
  },
  {
    name: 'NOT FOLLOWED: a present-but-undefined key recorded without the helper',
    source: `return { physicalId: id, attributes: { Arn: resp.arn } };`,
    hit: null,
  },
  {
    name: 'NOT FOLLOWED: binding-pattern default (const { arn = \'\' } = resp)',
    source: `const { arn = '' } = resp; return { physicalId: id, attributes: { Arn: arn } };`,
    hit: null,
  },
  {
    name: 'NOT FOLLOWED: compound assignment ??= / ||= on a builder',
    source: `const attributes: Record<string, unknown> = { Arn: resp.arn }; attributes['Arn'] ??= ''; attributes['Name'] ||= ''; return { physicalId: id, attributes };`,
    hit: null,
  },
  {
    name: 'NOT FOLLOWED: Object.assign onto the builder',
    source: `const attributes: Record<string, unknown> = {}; Object.assign(attributes, { Arn: resp.arn ?? '' }); return { physicalId: id, attributes };`,
    hit: null,
  },
];

function fakeProvider(body: string): string {
  return [
    "import { definedAttributes } from '../attribute-map.js';",
    'type Resp = { arn?: string; name?: string; id?: string; a?: string; b?: string };',
    'declare const cond: boolean;',
    'export class FakeProvider {',
    '  create(id: string, resp: Resp) {',
    `    ${body}`,
    '  }',
    '}',
    '',
  ].join('\n');
}

describe('the fence reds every shape it claims to see (fixture-driven probe)', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'attribute-map-fence-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(SHAPE_FIXTURES)('$name', ({ source, hit }) => {
    const shapeDir = mkdtempSync(join(dir, 'shape-'));
    writeFileSync(join(shapeDir, 'fake-provider.ts'), fakeProvider(source));
    const scan = scanProviders(shapeDir);
    expect(scan.attributeValues, 'the fixture must reach an attributes value').toBeGreaterThanOrEqual(1);
    const texts = scan.hits.map((h) => h.text);
    if (hit === null) {
      expect(texts).toEqual([]);
    } else {
      expect(texts).toEqual([hit]);
    }
  });

  it('refuses a THIRD copy of an allow-listed text (the allow-list is an equality, not a some())', () => {
    const synthetic: ReadonlyArray<readonly [string, string]> = [
      ['ec2-provider.ts', "(properties['VpcId'] as string) ?? ''"],
      ['ec2-provider.ts', "(properties['VpcId'] as string) ?? ''"],
      // Matches no hit, so `unconsumed` stays exercised while the real list is empty.
      ['ec2-provider.ts', 'never-present'],
    ];
    const shapeDir = mkdtempSync(join(dir, 'allow-'));
    const copy = "VpcId: (properties['VpcId'] as string) ?? '',";
    writeFileSync(
      join(shapeDir, 'ec2-provider.ts'),
      [
        'export class FakeProvider {',
        '  one(properties: Record<string, unknown>) {',
        `    return { physicalId: 'a', attributes: { ${copy} } };`,
        '  }',
        '  two(properties: Record<string, unknown>) {',
        `    return { physicalId: 'b', attributes: { ${copy} } };`,
        '  }',
        '  three(properties: Record<string, unknown>) {',
        `    return { physicalId: 'c', attributes: { ${copy} } };`,
        '  }',
        '}',
        '',
      ].join('\n')
    );
    const scan = scanProviders(shapeDir);
    expect(scan.hits).toHaveLength(3);
    const verdict = allowListVerdict(scan, synthetic);
    expect(verdict.unconsumed).toEqual(['ec2-provider.ts: never-present']);
    expect(verdict.unexpected).toHaveLength(1);
    expect(verdict.unexpected[0]).toContain("(properties['VpcId'] as string) ?? ''");
    expect(allowListVerdict(scan).unexpected).toHaveLength(3);
  });
});

describe('a split provider family: a helper is followed across its companion files', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'attribute-map-family-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function family(files: Record<string, string>): string {
    const root = mkdtempSync(join(dir, 'family-'));
    for (const [path, source] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), source);
    }
    return root;
  }

  const lines = (...l: string[]): string => [...l, ''].join('\n');
  const where = (scan: Scan): Array<[string, number, string]> =>
    scan.hits.map((h) => [h.file, h.line, h.text]);

  const helper = lines(
    'export function toArn(r: { arn?: string }): string {',
    "  return r.arn ?? '';",
    '}'
  );
  const caller = (fn: string, from: string): string =>
    lines(
      `import { toArn } from '${from}';`,
      `export function ${fn}(resp: { arn?: string }) {`,
      "  return { physicalId: 'a', attributes: toArn(resp) };",
      '}'
    );

  it('follows a bare-name call into the companion that declares the helper, and reports the hit there', () => {
    const scan = scanProviders(
      family({ 'fake-provider.ts': caller('create', './fake/shared.js'), 'fake/shared.ts': helper })
    );
    expect(scan.helperCallsResolved).toBe(1);
    expect(where(scan)).toEqual([['fake/shared.ts', 2, "r.arn ?? ''"]]);
  });

  it('reports a family helper once when two members call it', () => {
    const scan = scanProviders(
      family({
        'fake-provider.ts': caller('create', './fake/shared.js'),
        'fake/update.ts': caller('update', './shared.js'),
        'fake/shared.ts': helper,
      })
    );
    expect(scan.helperCallsResolved).toBe(2);
    expect(where(scan)).toEqual([['fake/shared.ts', 2, "r.arn ?? ''"]]);
  });

  it('leaves a name two other members declare unresolved instead of picking one by file order', () => {
    const scan = scanProviders(
      family({
        'fake-provider.ts': caller('create', './fake/a.js'),
        'fake/a.ts': helper,
        'fake/b.ts': helper,
      })
    );
    expect(scan.helperCallsResolved).toBe(0);
    expect(scan.hits).toEqual([]);
  });

  it('does not follow a helper another provider declares', () => {
    const scan = scanProviders(
      family({
        'fake-provider.ts': caller('create', './other-provider.js'),
        'other-provider.ts': helper,
      })
    );
    expect(scan.helperCallsResolved).toBe(0);
    expect(scan.hits).toEqual([]);
  });

  const companionCreate = lines(
    "import type { FakeProvider } from '../fake-provider.js';",
    'export async function create(this: FakeProvider, resp: { arn?: string }) {',
    "  return { physicalId: 'a', attributes: this.attributesOf(resp) };",
    '}'
  );

  it('follows `this.m(...)` from a companion into the method the provider class keeps (the pipes `attributesOf` shape)', () => {
    const scan = scanProviders(
      family({
        'fake-provider.ts': lines(
          "import { create } from './fake/create.js';",
          'export class FakeProvider {',
          '  create(resp: { arn?: string }) {',
          '    return create.call(this, resp);',
          '  }',
          '  attributesOf(r: { arn?: string }): Record<string, unknown> {',
          "    return { Arn: r.arn ?? '' };",
          '  }',
          '}'
        ),
        'fake/create.ts': companionCreate,
      })
    );
    expect(scan.helperCallsResolved).toBe(1);
    expect(where(scan)).toEqual([['fake-provider.ts', 7, "r.arn ?? ''"]]);
  });

  it('follows `this.m(...)` through the class delegator into the companion that holds the moved body', () => {
    const scan = scanProviders(
      family({
        'fake-provider.ts': lines(
          "import { attributesOf } from './fake/shared.js';",
          'export class FakeProvider {',
          '  attributesOf(r: { arn?: string }): Record<string, unknown> {',
          '    return attributesOf.call(this, r);',
          '  }',
          '}'
        ),
        'fake/create.ts': companionCreate,
        'fake/shared.ts': lines(
          "import type { FakeProvider } from '../fake-provider.js';",
          'export function attributesOf(this: FakeProvider, r: { arn?: string }) {',
          "  return { Arn: r.arn ?? '' };",
          '}'
        ),
      })
    );
    expect(scan.helperCallsResolved).toBe(1);
    expect(where(scan)).toEqual([['fake/shared.ts', 3, "r.arn ?? ''"]]);
  });

  it("follows the provider's own `this.m(...)` through a delegator whose moved body kept the method's name", () => {
    const scan = scanProviders(
      family({
        'fake-provider.ts': lines(
          "import { attributesOf } from './fake/shared.js';",
          'export class FakeProvider {',
          '  create(resp: { arn?: string }) {',
          "    return { physicalId: 'a', attributes: this.attributesOf(resp) };",
          '  }',
          '  async attributesOf(r: { arn?: string }): Promise<Record<string, unknown>> {',
          '    return await attributesOf.call(this, r);',
          '  }',
          '}'
        ),
        'fake/shared.ts': lines(
          'export function attributesOf(r: { arn?: string }) {',
          "  return { Arn: r.arn || '' };",
          '}'
        ),
      })
    );
    expect(scan.helperCallsResolved).toBe(1);
    expect(where(scan)).toEqual([['fake/shared.ts', 2, "r.arn || ''"]]);
  });

  it('leaves `this.m(...)` unresolved when two family classes declare `m`', () => {
    const cls = (name: string): string =>
      lines(
        `export class ${name} {`,
        '  attributesOf(r: { arn?: string }): Record<string, unknown> {',
        "    return { Arn: r.arn ?? '' };",
        '  }',
        '}'
      );
    const scan = scanProviders(
      family({
        'fake-provider.ts': cls('FakeProvider'),
        'fake/other.ts': cls('Other'),
        'fake/create.ts': companionCreate,
      })
    );
    expect(scan.helperCallsResolved).toBe(0);
    expect(scan.hits).toEqual([]);
  });
});
