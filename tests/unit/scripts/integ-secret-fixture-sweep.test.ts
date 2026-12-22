import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { companionFiles } from '../../../scripts/provider-companion-files.ts';

/**
 * The state bucket is versioned: `aws s3 rm` leaves old state readable, so secret-bearing fixtures
 * must sweep versions.
 */

const INTEG_ROOT = join(import.meta.dirname, '../../../tests/integration');
const HELPER = 's3-versions.sh';

interface Pattern {
  readonly what: string;
  readonly re: RegExp;
  /**
   * Per-pattern minimum match count; raise it when fixtures are added, never lower it to turn a
   * red test green. 0 is allowed.
   */
  readonly floor: number;
  readonly sample: string;
}

const SECRET_MATERIAL: readonly Pattern[] = [
  {
    what: 'SecretValue.unsafePlainText(...) — a literal secret in the template',
    re: /unsafePlainText/,
    floor: 7,
    sample: `secretStringValue: cdk.SecretValue.unsafePlainText('x')`,
  },
  {
    what: 'SecretValue.plainText(...) — the deprecated alias, which /unsafePlainText/ does NOT match',
    re: /SecretValue\.plainText\(/,
    floor: 0,
    sample: `value: cdk.SecretValue.plainText('x')`,
  },
  {
    what: 'a hand-supplied Secret value (secretStringValue / secretObjectValue / secretStringBeta1)',
    re: /secretString(Value|Beta1)|secretObjectValue/,
    floor: 7,
    sample: 'secretObjectValue: { username: x }',
  },
  {
    what: 'a templated database master password (masterPassword / masterUserPassword)',
    // Do not require a quoted literal: a password passed as a variable lands in state too.
    re: /master(User)?Password/,
    floor: 2,
    sample: 'masterUserPassword: password,',
  },
  {
    what: 'generateSecret: true — Cognito mints a client secret that cdkd caches in state',
    re: /generateSecret:\s*true/,
    floor: 1,
    sample: 'generateSecret: true,',
  },
  {
    what: 'an IAM AccessKey — the provider caches SecretAccessKey in state attributes',
    re: /iam\.AccessKey\b|AWS::IAM::AccessKey/,
    floor: 1,
    sample: `new iam.AccessKey(this, 'K', { user })`,
  },
  {
    what: 'an AppSync ApiKey — for AppSync the key ID *is* the credential, and it is the physical id',
    re: /appsync\.CfnApiKey|AWS::AppSync::ApiKey/,
    floor: 1,
    sample: `new appsync.CfnApiKey(this, 'ApiKey', { apiId })`,
  },
  {
    what: 'an API Gateway ApiKey — no SDK provider handles it, so the Cloud Control readback stores its Value',
    re: /addApiKey\(|AWS::ApiGateway::ApiKey/,
    floor: 1,
    sample: `const key = api.addApiKey('Key', { apiKeyName })`,
  },
  {
    what: 'an ElastiCache AuthToken — a literal cache credential in the template',
    re: /[Aa]uthToken/,
    floor: 0,
    sample: 'authToken: cdk.SecretValue.unsafePlainText(pw),',
  },
  {
    what: 'an ElastiCache / MemoryDB user password list -- a literal user credential in the template',
    // Plural only: Cognito auth-flow settings spell `password: true` without any secret.
    re: /\b[Pp]asswords\b/,
    floor: 1,
    sample: "authenticationMode: { Type: 'password', Passwords: [password] },",
  },
];

interface Fixture {
  readonly name: string;
  readonly sources: string;
  readonly verify: string | undefined;
}

function readFixtures(): Fixture[] {
  return readdirSync(INTEG_ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => {
      const dir = join(INTEG_ROOT, e.name);
      const verifyPath = join(dir, 'verify.sh');
      return {
        name: e.name,
        sources: ['bin', 'lib']
          .map((sub) => join(dir, sub))
          .filter((d) => existsSync(d) && statSync(d).isDirectory())
          .flatMap((d) => readTsRecursive(d))
          .join('\n')
          .replace(/\/\*[\s\S]*?\*\//g, ' ')
          .replace(/(^|[^:])\/\/.*$/gm, '$1'),
        verify: existsSync(verifyPath) ? readFileSync(verifyPath, 'utf8') : undefined,
      };
    });
}

function readTsRecursive(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return readTsRecursive(full);
    return e.isFile() && e.name.endsWith('.ts') ? [readFileSync(full, 'utf8')] : [];
  });
}

function secretShapes(f: Fixture): string[] {
  return SECRET_MATERIAL.filter((p) => p.re.test(f.sources)).map((p) => p.what);
}

/**
 * Strip comments: fixtures mention `s3-versions.sh` in a comment above the source line, so a
 * substring check passes without it.
 */
function codeOf(script: string): string {
  return script
    .split('\n')
    .map((line) => line.replace(/(^|\s)#.*$/, ''))
    .join('\n');
}

const SOURCES_HELPER = /^[ \t]*(\.|source)[ \t]+.*s3-versions\.sh/m;
const CALLS_ASSERTION = /^[^\n]*\bs3_assert_versions_swept[ \t]+\S/m;

describe('a secret-seeding integ fixture must sweep S3 object versions', () => {
  const fixtures = readFixtures();
  const seeding = fixtures.filter((f) => secretShapes(f).length > 0);

  it('finds the files it claims to lint', () => {
    expect(existsSync(PROVIDER_SRC), `${PROVIDER_SRC} is gone`).toBe(true);
    expect(readFileSync(PROVIDER_SRC, 'utf8').length).toBeGreaterThan(1000);
    expect(existsSync(join(INTEG_ROOT, HELPER)), `${HELPER} is gone`).toBe(true);
  });

  it('finds the fixture tree', () => {
    expect(fixtures.length).toBeGreaterThan(250);
    expect(fixtures.filter((f) => f.sources.length > 0).length).toBeGreaterThan(200);
  });

  it('each pattern still matches the fixtures it was calibrated against (per-shape floors)', () => {
    const counts = SECRET_MATERIAL.map((p) => ({
      what: p.what,
      floor: p.floor,
      matched: fixtures.filter((f) => p.re.test(f.sources)).length,
    }));
    const starved = counts.filter((c) => c.matched < c.floor);
    expect(
      starved.map((c) => `${c.what}: matched ${c.matched}, floor ${c.floor}`),
      'a pattern stopped matching — it was probably narrowed, not obsoleted'
    ).toEqual([]);
  });

  it('every pattern matches its own sample, and none fires on an ordinary stack', () => {
    const dead = SECRET_MATERIAL.filter((p) => !p.re.test(p.sample)).map((p) => p.what);
    expect(dead, 'pattern does not match its own sample').toEqual([]);
    const benign = `
      const b = new s3.Bucket(this, 'B', { versioned: true });
      new lambda.Function(this, 'F', { environment: { TABLE: t.tableName } });
      new sqs.Queue(this, 'Q', { fifo: true });
    `;
    const falsePositives = SECRET_MATERIAL.filter((p) => p.re.test(benign)).map((p) => p.what);
    expect(falsePositives, 'pattern fires on an ordinary stack').toEqual([]);
    expect(
      secretShapes({
        name: 'p',
        sources: `secretStringValue: cdk.SecretValue.unsafePlainText('x')`,
        verify: '',
      })
    ).toHaveLength(2);
  });

  it('the source / assertion predicates read CODE, not comments (positive control)', () => {
    expect(SOURCES_HELPER.test(codeOf('. ../s3-versions.sh'))).toBe(true);
    expect(SOURCES_HELPER.test(codeOf('  source "${REPO_ROOT}/tests/integration/s3-versions.sh"'))).toBe(
      true
    );
    expect(SOURCES_HELPER.test(codeOf('# Shared helpers live in ../s3-versions.sh (issue #2096).'))).toBe(
      false
    );
    expect(SOURCES_HELPER.test(codeOf('echo "see ../s3-versions.sh"'))).toBe(false);
    expect(CALLS_ASSERTION.test(codeOf('s3_assert_versions_swept "$B" "$P" "x"'))).toBe(true);
    expect(CALLS_ASSERTION.test(codeOf('# then s3_assert_versions_swept runs'))).toBe(false);
  });

  it('the calibrated seeding set is the one that was audited by hand', () => {
    expect(seeding.map((f) => f.name).sort()).toEqual([
      'apigw-usage-plan-key',
      'appsync',
      'cc-final-snapshot-handlers',
      'cc-write-only-kept-beside',
      'cognito-resource-server',
      'cross-stack-secret-import',
      'deletion-policy-snapshot-heavy',
      'docdb-fix-forward-orphan',
      'docdb-global-cluster',
      'docdb-neptune',
      'docdb-restore',
      'drift-revert-nested-write-only',
      'elasticache-replicationgroup-getatt',
      'eventbridge-api-destination',
      'export',
      'final-snapshot-delete-parameters',
      'global-cluster-and-force-options',
      'iam-access-key',
      'import-migrate-appsync',
      'import-secret-observed',
      'lambda-esm-documentdb',
      'lambda-esm-self-managed-kafka',
      'local-aws-emulator',
      'local-invoke-aws-emulator-mixed-cfn',
      'local-invoke-from-state',
      'local-run-task-from-state',
      'output-never-resolved-diff',
      'rds-aurora',
      'rds-dbcluster-pitr-restore',
      'rds-dbinstance-backfill',
      'rds-fix-forward-orphan',
      'schema-v18-to-v19-migration',
      'secrets-array-nested',
      'secrets-dynamic-ref',
      'secretsmanager-update-value-source',
    ]);
  });

  it('every secret-seeding fixture has a verify.sh that sources the sweep helper', () => {
    const violations = seeding.flatMap((f) => {
      if (f.verify === undefined) {
        return [
          `${f.name}: declares secret material (${secretShapes(f).join('; ')}) but has NO verify.sh, ` +
            `so nothing can sweep its state versions — add one, or move the secret out of the fixture`,
        ];
      }
      if (!SOURCES_HELPER.test(codeOf(f.verify))) {
        return [
          `${f.name}/verify.sh: declares secret material (${secretShapes(f).join('; ')}) but never sources ` +
            `${HELPER}. The state bucket is VERSIONED: 'aws s3 rm' only writes a delete marker, so that ` +
            `secret stays readable via GetObjectVersion after a green run. See ".claude/rules/testing.md" ` +
            `-> "verify.sh must sweep S3 OBJECT VERSIONS"`,
        ];
      }
      return [];
    });
    expect(violations.sort()).toEqual([]);
  });

  it('and actually calls the assertion, not just the purge', () => {
    const violations = seeding
      .filter((f) => f.verify !== undefined && !CALLS_ASSERTION.test(codeOf(f.verify)))
      .map(
        (f) =>
          `${f.name}/verify.sh: sources ${HELPER} but never calls s3_assert_versions_swept — ` +
          `an unverified sweep is indistinguishable from no sweep`
      );
    expect(violations.sort()).toEqual([]);
  });
});

interface Exemption {
  readonly what: string;
  readonly re: RegExp;
  readonly floor: number;
  readonly sample: string;
  readonly why: string;
}

const EXEMPT_SHAPES: readonly Exemption[] = [
  {
    what: 'generateSecretString — the value is minted locally and never persisted or read back',
    re: /generateSecretString/,
    floor: 6,
    sample: 'generateSecretString: { generateStringKey: "password" },',
    why:
      'SecretsManagerSecretProvider.generateSecretString() mints the value with crypto.getRandomValues into a ' +
      'LOCAL, hands it to CreateSecret/UpdateSecret as SecretString, and returns attributes {Id} only. ' +
      'readCurrentState deliberately never calls GetSecretValue, and getDriftUnknownPaths() excludes both ' +
      'SecretString and GenerateSecretString. What state holds is the RECIPE (template, length, exclude rules) ' +
      'and not the value; the recipe does not enable prediction because the source is a CSPRNG.',
  },
];

const VALUE_CONSUMED_INTO_TEMPLATE: readonly Pattern[] = [
  {
    what: 'secretValueFromJson(...) — resolves one JSON key of a secret into a template property',
    re: /secretValueFromJson\(/,
    floor: 0,
    sample: `SECRET: secret.secretValueFromJson('password').toString()`,
  },
  {
    what: 'SecretValue.secretsManager(...) — a whole-secret dynamic reference',
    re: /SecretValue\.secretsManager\(/,
    floor: 1,
    sample: `cdk.SecretValue.secretsManager('my-secret')`,
  },
  {
    what: 'a literal {{resolve:...}} dynamic reference written into the template',
    re: /\{\{resolve:/,
    floor: 5,
    sample: '{{resolve:secretsmanager:arn:SecretString:password}}',
  },
  {
    what: 'unsafeUnwrap() — forces a SecretValue to a plain string at synth time',
    re: /unsafeUnwrap\(/,
    floor: 1,
    sample: 'secret.secretValue.unsafeUnwrap()',
  },
  {
    what: '.secretValue — the whole-secret token, which toString()s to a {{resolve:...}}',
    re: /\.secretValue\b/,
    floor: 0,
    sample: 'PW: secret.secretValue.toString(),',
  },
];

const PROVIDER_SRC = join(
  import.meta.dirname,
  '../../../src/provisioning/providers/secretsmanager-secret-provider.ts'
);

const PROVIDER_COMPANIONS = [
  'create.ts',
  'delete.ts',
  'read-state.ts',
  'secret-value.ts',
  'shared.ts',
  'update.ts',
];

describe('shapes deliberately NOT treated as seeding, and the premises behind that', () => {
  const fixtures = readFixtures();

  it('every exemption still matches the fixtures it was measured against (per-shape floor)', () => {
    const starved = EXEMPT_SHAPES.map((p) => ({
      what: p.what,
      floor: p.floor,
      matched: fixtures.filter((f) => p.re.test(f.sources)).length,
    })).filter((c) => c.matched < c.floor);
    expect(starved.map((c) => `${c.what}: matched ${c.matched}, floor ${c.floor}`)).toEqual([]);
  });

  it('every exemption matches its own sample and not an ordinary stack', () => {
    expect(EXEMPT_SHAPES.filter((p) => !p.re.test(p.sample)).map((p) => p.what)).toEqual([]);
    const benign = `new s3.Bucket(this, 'B', { versioned: true });`;
    expect(EXEMPT_SHAPES.filter((p) => p.re.test(benign)).map((p) => p.what)).toEqual([]);
  });

  function methodBodies(src: string, name: string): string[] {
    // Anchor to a declaration line: unanchored, a bare `create(` elsewhere wins and the fence
    // passes vacuously on the wrong body.
    const re = new RegExp(
      `^\\s*(?:export\\s+)?(?:private\\s+)?(?:async\\s+)?(?:function\\s+)?${name}(?:<[^>(]*>)?\\(`,
      'gm'
    );
    const out: string[] = [];
    for (const m of src.matchAll(re)) {
      const i = src.indexOf('{', m.index);
      let depth = 0;
      for (let j = i; j < src.length; j++) {
        if (src[j] === '{') depth += 1;
        else if (src[j] === '}') {
          depth -= 1;
          if (depth === 0) {
            out.push(src.slice(i, j + 1));
            break;
          }
        }
      }
      if (depth !== 0) throw new Error(`unbalanced braces in ${name}()`);
    }
    return out;
  }

  function familyBody(files: ReadonlyArray<{ rel: string; text: string }>, name: string): string {
    const delegator = new RegExp(
      `^\\{\\s*return\\s+\\(?${name}(?:<[^>(]*>)?\\)?\\.call\\(\\s*this\\b[^;{}]*\\);\\s*\\}$`
    );
    const bodies = files.flatMap((f) =>
      methodBodies(f.text, name)
        .filter((b) => !delegator.test(b))
        .map((b) => ({ rel: f.rel, b }))
    );
    expect(
      bodies.map((x) => x.rel),
      `${name}() must have exactly one body in the provider family — this fence reads a shape that has changed`
    ).toHaveLength(1);
    return bodies[0]!.b;
  }

  function returnedObjects(body: string): string[] {
    const out: string[] = [];
    const re = /return\s*\{/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(body)) !== null) {
      const open = body.indexOf('{', m.index);
      let depth = 0;
      for (let j = open; j < body.length; j++) {
        if (body[j] === '{') depth += 1;
        else if (body[j] === '}') {
          depth -= 1;
          if (depth === 0) {
            out.push(body.slice(open, j + 1));
            break;
          }
        }
      }
    }
    return out;
  }

  function topLevelKeys(obj: string): string[] {
    const inner = obj.slice(1, -1);
    const keys: string[] = [];
    let depth = 0;
    let cur = '';
    for (const ch of inner) {
      if ('{[('.includes(ch)) depth += 1;
      if ('}])'.includes(ch)) depth -= 1;
      if (ch === ',' && depth === 0) {
        keys.push(cur);
        cur = '';
        continue;
      }
      cur += ch;
    }
    keys.push(cur);
    return keys
      .map((k) => k.split(':')[0]!.trim())
      .map((k) => k.replace(/^\.\.\./, '...'))
      .filter((k) => k !== '');
  }

  it('the generateSecretString exemption premises still hold in the provider', () => {
    // A failure here means the generated secret can reach state: do not relax these assertions.
    const companions = companionFiles(PROVIDER_SRC);
    expect(
      companions.map((f) => relative(join(dirname(PROVIDER_SRC), 'secretsmanager-secret'), f)),
      'the provider gained or lost a companion file — add it to PROVIDER_COMPANIONS and check the ' +
        'premises below against it'
    ).toEqual(PROVIDER_COMPANIONS);
    const family = [PROVIDER_SRC, ...companions].map((path) => {
      const src = readFileSync(path, 'utf8');
      const code = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
      return { path, rel: relative(dirname(PROVIDER_SRC), path), src, code };
    });
    expect(
      family.filter((f) => f.code.trim().length < 1000).map((f) => f.rel),
      'a provider-family file reads as (nearly) empty — the fence would attest to nothing there'
    ).toEqual([]);
    const providerFile = family[0]!;
    const codeFiles = family.map((f) => ({ rel: f.rel, text: f.code }));
    const srcFiles = family.map((f) => ({ rel: f.rel, text: f.src }));
    const countAll = (re: RegExp): number =>
      family.reduce((n, f) => n + (f.code.match(re)?.length ?? 0), 0);

    expect(
      family.filter((f) => /GetSecretValue/i.test(f.code)).map((f) => f.rel),
      'the secret provider now reaches GetSecretValue — the value can reach state; re-open #2212'
    ).toEqual([]);

    const EFFECTIVE_PROPS_RE =
      /effectiveProperties:\s*skippedGenerate\s*\?\s*this\.retainPreviousGenerateBlock\(\s*logicalId,\s*properties,\s*previousProperties\s*\)\s*:\s*undefined\s*,/;
    const ALLOWED_RETURN_KEYS = new Set([
      'physicalId',
      'attributes',
      'wasReplaced',
      'effectiveProperties',
      // Property-name literals only, never persisted; its one value is pinned below (#8841).
      'wroteWholeValuesAt',
    ]);

    expect(
      [...familyBody(codeFiles, 'update').matchAll(/wroteWholeValuesAt:([^,]*),/g)].map((m) => m[1]!.trim()),
      'wroteWholeValuesAt is no longer the pinned SecretString path literal; re-open #2212'
    ).toEqual(["updateParams.SecretString === undefined ? undefined : [['SecretString']]"]);
    expect(
      EFFECTIVE_PROPS_RE.test(familyBody(codeFiles, 'update')),
      'effectiveProperties is no longer built by retainPreviousGenerateBlock — it may now be able ' +
        'to carry the generated secret; re-open #2212 rather than editing this expectation'
    ).toBe(true);

    const retainBody = familyBody(codeFiles, 'retainPreviousGenerateBlock');
    const stripStrings = (src: string): string =>
      src
        .replace(/\`(?:[^\`\\]|\\.)*\`/g, (t) =>
          [...t.matchAll(/\$\{([^}]*)\}/g)].map((m) => ` ${m[1]} `).join('')
        )
        .replace(/'(?:[^'\\]|\\.)*'/g, ' ')
        .replace(/"(?:[^"\\]|\\.)*"/g, ' ');
    for (const forbidden of [/generateSecretString/, /(?<!Generate)SecretString/, /\bsecretString\b/]) {
      expect(
        forbidden.exec(retainBody)?.[0],
        `retainPreviousGenerateBlock now mentions \`${forbidden.source}\` — the bag it builds may ` +
          `carry the generated secret into state; re-open #2212`
      ).toBeUndefined();
    }
    expect(
      /\bthis\b(?!\.logger\.warn\()/.exec(stripStrings(retainBody))?.[0],
      'retainPreviousGenerateBlock now reaches the instance beyond logger.warn — a delegate, a ' +
        'field or a bracket access can route the minted value into the bag it builds; re-open #2212'
    ).toBeUndefined();
    // The logger initializer is pinned verbatim: the name allow-list permits `this.logger.warn(`,
    // and a custom logger could return a stashed secret from it.
    expect(
      /^ {2}logger: ConsoleLogger = getLogger\(\)\.child\('SecretsManagerSecretProvider'\);$/m.test(
        providerFile.src
      ),
      'the logger field is no longer the verbatim getLogger().child(...) — a custom logger can ' +
        'return a stash through the one call the helper may make; re-open #2212'
    ).toBe(true);
    // Require statement position, not line start: a formatter can break after `=`, leaving the
    // call's return value used on its own line.
    const strippedRetainBody = stripStrings(retainBody);
    const warnCalls = [...strippedRetainBody.matchAll(/this\.logger\.warn\(/g)];
    for (const call of warnCalls) {
      const before = strippedRetainBody.slice(0, call.index).replace(/\s+$/, '');
      expect(
        /(?:[;{}\)\]]|\belse)$/.test(before),
        `a this.logger.warn( in retainPreviousGenerateBlock is in a VALUE position (preceded by ` +
          `\`${before.slice(-12)}\`) — its return value can carry a stash into the bag; re-open #2212`
      ).toBe(true);
    }
    expect(warnCalls.length, 'the helper lost its drop warning; see the unit suite').toBe(1);
    const freeIdentifiers = (body: string): string[] => {
      const stripped = stripStrings(body)
        .replace(/\.{3}/g, ' ')
        .replace(/\.[A-Za-z_$][\w$]*/g, ' ')
        .replace(/(?<=[{,]\s*)[A-Za-z_$][\w$]*\s*:(?!:)/g, ' ');
      return [...new Set(stripped.match(/\b[A-Za-z_$][\w$]*\b/g) ?? [])].sort();
    };
    expect(
      freeIdentifiers(retainBody),
      'retainPreviousGenerateBlock now names an identifier outside its allow-list — a new name is a ' +
        'new route by which the minted value can reach the bag it builds; trace it before widening this'
    ).toEqual([
      'const',
      'delete',
      'effective',
      'else',
      'generateMemberRefusal',
      'if',
      'logicalId',
      'previousProperties',
      'properties',
      'requireConfigObject',
      'return',
      'this',
      'undefined',
      'usableContainer',
      'usablePrevious',
    ]);
    expect(
      [...stripStrings(retainBody).matchAll(/\bconst\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]).sort(),
      'retainPreviousGenerateBlock declares a binding it did not before — a local can shadow an ' +
        'allow-listed name; trace it before widening this'
    ).toEqual(['effective', 'usableContainer', 'usablePrevious']);
    expect(
      stripStrings(retainBody).match(/=>/g)?.length,
      'retainPreviousGenerateBlock gained a closure beyond the no-op onUnusable; re-open #2212'
    ).toBe(1);
    const familyFunctions = new Set(
      family.flatMap((f) =>
        [...f.code.matchAll(/^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm)].map(
          (m) => m[1]!
        )
      )
    );
    const withoutSplitThis = (text: string): string =>
      text
        .replace(
          /(\bfunction\s+[A-Za-z_$][\w$]*(?:<[^>(]*>)?\()\s*this:\s*SecretsManagerSecretProvider\s*,/g,
          '$1'
        )
        .replace(
          /(\breturn\s+\(?([A-Za-z_$][\w$]*)(?:<[^>(]*>)?\)?\.call\()\s*this\s*,/g,
          (whole: string, head: string, fn: string) => (familyFunctions.has(fn) ? head : whole)
        );
    const valueBindings = new Set<string>([...familyFunctions, 'SecretsManagerSecretProvider']);
    for (const f of family) {
      for (const m of f.code.matchAll(/^import\s+(?!type\b)\{([^}]*)\}\s*from\s/gm)) {
        for (const spec of m[1]!.split(',')) {
          const s = spec.trim();
          if (s === '' || /^type\s/.test(s)) continue;
          valueBindings.add(s.split(/\s+as\s+/).pop()!.trim());
        }
      }
    }
    expect(
      [
        'asJson',
        'requireSecretStringShape',
        'generateMemberRefusal',
        'generateCharset',
        'randomIndex',
        'retainPreviousGenerateBlock',
        'requireConfigObject',
        'getLogger',
        'redactForState',
        'getCurrentResourceSecrets',
        'CreateSecretCommand',
        'isDeepStrictEqual',
      ].filter((n) => !valueBindings.has(n)),
      'the value-binding derivation lost names it must see — the function-object arm guards less'
    ).toEqual([]);
    const functionObjectWrite = new RegExp(
      `\\b(?:${[...valueBindings].sort().join('|')})(?:\\.\\w+|\\[[^\\]]*\\])\\s*(?:\\|\\||\\?\\?|&&|\\*\\*|<<|>>>?|[-+*\\/%&|^])?=(?!=)`
    );
    for (const f of family) {
      const codeNoStrings = withoutSplitThis(stripStrings(f.code));
      for (const escape of [
        /^(?:export\s+)?(?:const|let|var)\s/m,
        /\bstatic\s/,
        /\bglobalThis\b/,
        /\bReflect\./,
        /Object\.(?:assign|defineProperty|defineProperties)\(/,
        /\b(?:properties|previousProperties)(?:\.\w+|\[[^\]]*\])\s*(?:\|\||\?\?|&&|\*\*|<<|>>>?|[-+*\/%&|^])?=(?!=)/,
        functionObjectWrite,
        /\bthis\b(?!\.)/,
      ]) {
        expect(
          escape.exec(codeNoStrings)?.[0],
          `${f.rel} now contains \`${escape.source}\` — a value can travel outside the ` +
            `method it was minted in; re-open #2212`
        ).toBeUndefined();
      }
    }
    const KNOWN_FUNCTIONS =
      'asJson|requireSecretStringShape|generateMemberRefusal|generateCharset|randomIndex|' +
      'create|update|deleteImpl|replicaRegionsBlockingDelete|retainPreviousGenerateBlock|' +
      'changedSecretValue|asPersisted|generateSecretString|readCurrentState|importImpl|' +
      'settleSecretTags|' +
      'createPreflight';
    for (const f of family) {
      const topLevel: string[] = [];
      let depth = 0;
      for (const rawLine of stripStrings(f.code).split('\n')) {
        const line = rawLine.trim();
        if (depth === 0 && line !== '' && !/^[})\]]/.test(line)) topLevel.push(line);
        for (const ch of rawLine) {
          if (ch === '{' || ch === '(' || ch === '[') depth += 1;
          else if (ch === '}' || ch === ')' || ch === ']') depth -= 1;
        }
      }
      expect(depth, `the brace walk did not return to depth 0 in ${f.rel} — the stripper mis-read the source`).toBe(0);
      const allowed = new RegExp(
        `^(?:import\\b|${f === providerFile ? 'export\\s+class\\s+SecretsManagerSecretProvider\\b|' : ''}` +
          `(?:export\\s+)?(?:async\\s+)?function\\s+(?:${KNOWN_FUNCTIONS})(?:<[^>(]*>)?\\()`
      );
      expect(topLevel.length, `the top-level walk saw no statements in ${f.rel} — it attests to nothing`).toBeGreaterThanOrEqual(2);
      expect(
        topLevel.filter((line) => !allowed.test(line)),
        `${f.rel} gained a module-level statement — module state outlives a method and ` +
          'a resource (the provider is a singleton); re-open #2212'
      ).toEqual([]);
    }
    expect(
      countAll(/skippedGenerate:\s*true/g),
      'skippedGenerate: true appears at more than one site — each must be the { value: undefined } arm'
    ).toBe(1);
    expect(
      countAll(/\{\s*value:\s*undefined,\s*skippedGenerate:\s*true\s*\}/g),
      'the skippedGenerate: true arm no longer returns value: undefined; re-open #2212'
    ).toBe(1);
    expect(
      countAll(/\bthis\.generateSecretString\(/g),
      'generateSecretString gained a call site — trace where its value goes before changing this'
    ).toBe(2);
    expect(
      /\n {2}retainPreviousGenerateBlock\(\s*logicalId: string,\s*properties: Record<string, unknown>,\s*previousProperties: Record<string, unknown>\s*\): Record<string, unknown> \{\s*return retainPreviousGenerateBlock\.call\(this, logicalId, properties, previousProperties\);\s*\}/.test(
        providerFile.code
      ),
      'the retainPreviousGenerateBlock delegator no longer hands over exactly its three arguments; re-open #2212'
    ).toBe(true);
    expect(
      /\n {2}generateSecretString\(\s*config: Record<string, unknown>,\s*options\?: \{ onUnusable\?: \(message: string\) => void \}\s*\): string \| undefined \{\s*return generateSecretString\.call\(this, config, options\);\s*\}/.test(
        providerFile.code
      ),
      'the generateSecretString delegator changed shape — trace where its value goes before changing this'
    ).toBe(true);
    // Import sources are pinned because this fence cannot read them: before adding one, check it
    // has no state that could carry the secret.
    const providerDir = dirname(PROVIDER_SRC);
    expect(
      [
        ...new Set(
          family.flatMap((f) =>
            [...f.src.matchAll(/^import\b[\s\S]*?\bfrom\s+'([^']+)';/gm)].map((m) => {
              const spec = m[1]!;
              if (!spec.startsWith('.')) return spec;
              const rel = relative(providerDir, resolve(dirname(f.path), spec));
              return rel.startsWith('.') ? rel : `./${rel}`;
            })
          )
        ),
      ].sort(),
      'the secret provider imports from a module it did not before — trace what it brings in'
    ).toEqual([
      '../../deployment/resource-secrets-scope.js',
      '../../deployment/retryable-errors.js',
      '../../deployment/secret-redaction.js',
      '../../types/resource.js',
      '../../utils/aws-clients.js',
      '../../utils/aws-failure-text.js',
      '../../utils/display-safe.js',
      '../../utils/error-handler.js',
      '../../utils/logger.js',
      '../config-shape.js',
      '../import-helpers.js',
      '../masked-retry-logger.js',
      '../not-gone.js',
      '../region-check.js',
      '../resource-absence.js',
      '../resource-name.js',
      '../settle-after-own-write.js',
      '../tag-list.js',
      '../tags-own-write-baseline.js',
      './orphan-absence-ids.js',
      './secretsmanager-secret-provider.js',
      './secretsmanager-secret/create.js',
      './secretsmanager-secret/delete.js',
      './secretsmanager-secret/read-state.js',
      './secretsmanager-secret/secret-value.js',
      './secretsmanager-secret/shared.js',
      './secretsmanager-secret/update.js',
      '@aws-sdk/client-secrets-manager',
      'node:util',
    ]);
    const fieldWrites = (s: string): number => (s.match(/\bthis\.[\w.]+\s*=(?!=)/g) ?? []).length;
    expect(
      family.reduce((n, f) => n + fieldWrites(f.code), 0),
      'an instance field is assigned outside the constructor — a stash can carry the minted value ' +
        'across methods (and across resources: the provider is a singleton); re-open #2212'
    ).toBe(fieldWrites(familyBody(codeFiles, 'constructor')));
    for (const method of ['create', 'update']) {
      const body = familyBody(codeFiles, method);
      const objs = returnedObjects(body);
      expect(objs.length, `${method}() returns no object literal — shape changed`).toBeGreaterThanOrEqual(1);
      for (const obj of objs) {
        for (const key of topLevelKeys(obj)) {
          expect(
            ALLOWED_RETURN_KEYS.has(key),
            `${method}() now returns \`${key}\`, which the engine persists. If it can carry the ` +
              `generated secret, the #2212 exemption is void — re-open it rather than widening this set.`
          ).toBe(true);
        }
      }
      const nonEmpty = objs
        .map((o) => /attributes:\s*(\{[\s\S]*?\}|[A-Za-z_][A-Za-z0-9_]*)/.exec(o))
        .filter((m): m is RegExpExecArray => m !== null)
        .map((m) => m[1]!);
      expect(
        nonEmpty.length,
        `${method}() returns no attributes — this fence reads a shape that has changed`
      ).toBeGreaterThanOrEqual(1);
      for (const attrs of nonEmpty) {
        expect(
          attrs.startsWith('{'),
          `${method}() returns attributes via the identifier \`${attrs}\`, so this fence cannot see what ` +
            `is in it. Inline the object literal, or extend the fence to follow the binding.`
        ).toBe(true);
        expect(topLevelKeys(attrs), `${method}() returns attributes beyond Id: ${attrs}`).toEqual(['Id']);
        const idValue = /Id:\s*([A-Za-z_$][A-Za-z0-9_$.]*)\s*,?\s*$/m.exec(attrs)?.[1];
        expect(
          idValue !== undefined && ['secretArn', 'physicalId'].includes(idValue),
          `${method}() binds attributes.Id to \`${idValue ?? attrs}\`, which is not the physical id. ` +
            `If that expression can carry the generated secret, the #2212 exemption is void.`
        ).toBe(true);
      }
    }

    expect(providerFile.code).toMatch(/getDriftUnknownPaths\(\)[\s\S]{0,200}return \['SecretString', 'GenerateSecretString'\]/);

    expect(
      family.filter((f) => /secretString = this\.generateSecretString\(generateConfig\)/.test(f.code))
        .length
    ).toBe(1);
    for (const method of ['create', 'update']) {
      for (const obj of returnedObjects(familyBody(srcFiles, method))) {
        expect(
          /\bsecretString\b/.test(obj),
          `${method}() now returns the minted value: ${obj.slice(0, 120)}`
        ).toBe(false);
      }
    }
  });

  function exemptionRevoked(fs: Fixture[]): string[] {
    return fs
      .filter((f) => EXEMPT_SHAPES.some((p) => p.re.test(f.sources)))
      .flatMap((f) => {
        const consumed = VALUE_CONSUMED_INTO_TEMPLATE.filter((p) => p.re.test(f.sources)).map((p) => p.what);
        if (consumed.length === 0) return [];
        if (
          f.verify !== undefined &&
          SOURCES_HELPER.test(codeOf(f.verify)) &&
          CALLS_ASSERTION.test(codeOf(f.verify))
        ) {
          return [];
        }
        return [
          `${f.name}: generates a secret AND consumes its VALUE into a template property ` +
            `(${consumed.join('; ')}), so the generateSecretString exemption does not apply — it must source ` +
            `${HELPER} and call s3_assert_versions_swept`,
        ];
      });
  }

  it('no exempt fixture ALSO consumes the secret value into a template property', () => {
    expect(exemptionRevoked(fixtures).sort()).toEqual([]);
  });

  it('the revocation branch actually BUILDS its message (it is otherwise dead code)', () => {
    const synthetic: Fixture = {
      name: 'synthetic-generates-and-consumes',
      sources: `
        const secret = new secretsmanager.Secret(this, 'S', {
          generateSecretString: { generateStringKey: 'password' },
        });
        new ssm.CfnParameter(this, 'P', { value: secret.secretValue.toString() });
      `,
      verify: '#!/usr/bin/env bash\necho hi\n',
    };
    const v = exemptionRevoked([synthetic]);
    expect(v).toHaveLength(1);
    expect(v[0]).toContain('synthetic-generates-and-consumes');
    expect(v[0]).toContain('the generateSecretString exemption does not apply');
    expect(v[0]).toContain('.secretValue');
    expect(
      exemptionRevoked([
        {
          ...synthetic,
          verify: '. ../s3-versions.sh\ns3_assert_versions_swept "$B" "$P" "x"\n',
        },
      ])
    ).toEqual([]);
  });

  it('the exemption is CONDITIONAL, not blanket (positive control)', () => {
    const combined = `
      const secret = new secretsmanager.Secret(this, 'S', {
        generateSecretString: { generateStringKey: 'password' },
      });
      new lambda.Function(this, 'F', {
        environment: { PW: secret.secretValueFromJson('password').toString() },
      });
    `;
    expect(EXEMPT_SHAPES.some((p) => p.re.test(combined))).toBe(true);
    expect(VALUE_CONSUMED_INTO_TEMPLATE.filter((p) => p.re.test(combined)).map((p) => p.what)).toEqual([
      'secretValueFromJson(...) — resolves one JSON key of a secret into a template property',
    ]);
    for (const name of ['composite-stack', 'event-driven', 'full-stack-demo', 'secrets-rotation-schedule']) {
      const f = fixtures.find((x) => x.name === name);
      expect(f, `${name} vanished from the fixture tree`).toBeDefined();
      expect(EXEMPT_SHAPES.some((p) => p.re.test(f!.sources)), `${name} no longer generates a secret`).toBe(true);
      expect(
        VALUE_CONSUMED_INTO_TEMPLATE.filter((p) => p.re.test(f!.sources)).map((p) => p.what),
        `${name} started consuming the secret VALUE — it now needs a sweep`
      ).toEqual([]);
      expect(f!.sources, `${name} should reference the secret by ARN`).toMatch(/secretArn/);
    }
  });

  it('the value-consuming patterns still match the fixtures they were measured against', () => {
    const starved = VALUE_CONSUMED_INTO_TEMPLATE.map((p) => ({
      what: p.what,
      floor: p.floor,
      matched: fixtures.filter((f) => p.re.test(f.sources)).length,
    })).filter((c) => c.matched < c.floor);
    expect(starved.map((c) => `${c.what}: matched ${c.matched}, floor ${c.floor}`)).toEqual([]);
    expect(VALUE_CONSUMED_INTO_TEMPLATE.filter((p) => !p.re.test(p.sample)).map((p) => p.what)).toEqual([]);
  });
});

describe('a fixture that resolves a secret DYNAMIC REFERENCE must sweep too', () => {
  const fixtures = readFixtures();
  const consuming = fixtures.filter((f) => VALUE_CONSUMED_INTO_TEMPLATE.some((p) => p.re.test(f.sources)));

  it('finds the dynamic-reference population', () => {
    expect(consuming.length).toBeGreaterThanOrEqual(6);
    const names = consuming.map((f) => f.name).sort();
    for (const required of [
      'cross-stack-secret-import',
      'dynamic-ref-cross-region',
      'nested-stack-3level',
      'nested-stack-secret',
      'rollback-cross-region-secret',
      'secrets-array-nested',
      'secrets-dynamic-ref',
    ]) {
      expect(names, `${required} stopped resolving a secret dynamic reference`).toContain(required);
    }
  });

  it('every one of them sources the sweep helper and calls the assertion', () => {
    const violations = consuming.flatMap((f) => {
      const shapes = VALUE_CONSUMED_INTO_TEMPLATE.filter((p) => p.re.test(f.sources))
        .map((p) => p.what)
        .join('; ');
      if (f.verify === undefined) {
        return [
          `${f.name}: resolves a secret dynamic reference (${shapes}) but has NO verify.sh, so nothing ` +
            `can sweep its state versions`,
        ];
      }
      const code = codeOf(f.verify);
      if (!SOURCES_HELPER.test(code)) {
        return [
          `${f.name}/verify.sh: resolves a secret dynamic reference (${shapes}) but never sources ${HELPER}. ` +
            `cdkd issues a real GetSecretValue for that reference, and only the GHSA redaction stands between ` +
            `it and state — a redaction that certifies positions rather than guaranteeing an outcome, and a ` +
            `versioned bucket keeps whatever a broken one wrote, forever. ` +
            `Its five siblings sweep for this reason`,
        ];
      }
      if (!CALLS_ASSERTION.test(code)) {
        return [
          `${f.name}/verify.sh: sources ${HELPER} but never calls s3_assert_versions_swept — an unverified ` +
            `sweep is indistinguishable from no sweep`,
        ];
      }
      return [];
    });
    expect(violations.sort()).toEqual([]);
  });

  it('the rule reads CODE and rejects the near-misses (shape probes)', () => {
    for (const spelling of [
      `const pw = secret.secretValueFromJson('password').toString();`,
      `const pw = secret.secretValueFromJson('password').unsafeUnwrap();`,
      `value: cdk.SecretValue.secretsManager('my-secret').toString(),`,
      `value: cdk.SecretValue.secretsManager('my-secret', { jsonField: 'pw' }).unsafeUnwrap(),`,
      `const pw = secret.secretValue.unsafeUnwrap();`,
      `stringValue: '{{resolve:secretsmanager:arn:SecretString:password}}',`,
      `stringValue: \`{{resolve:ssm:\${PARAM}}}\`,`,
    ]) {
      expect(
        VALUE_CONSUMED_INTO_TEMPLATE.some((p) => p.re.test(spelling)),
        `not recognised as consuming a secret value: ${spelling}`
      ).toBe(true);
    }
    for (const benign of [
      `new cdk.CfnOutput(this, 'SecretArn', { value: secret.secretArn });`,
      `fn.addEnvironment('SECRET_ARN', secret.secretArn);`,
      `secret.grantRead(fn);`,
      `const name = secret.secretName;`,
    ]) {
      expect(
        VALUE_CONSUMED_INTO_TEMPLATE.filter((p) => p.re.test(benign)).map((p) => p.what),
        `ARN-only usage must not count as consuming a value: ${benign}`
      ).toEqual([]);
    }
  });
});
