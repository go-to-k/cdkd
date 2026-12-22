import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

/**
 * Literals on purpose: a directory scan would miss a dropped fixture and add ones unverified on
 * arm64.
 */
/**
 * Fixtures with a prebuilt binary or DockerImageFunction cannot join: their arch follows the
 * build.
 */
const FIXTURE_STACKS = [
  'tests/integration/local-start-api/lib/local-start-api-stack.ts',
  'tests/integration/local-invoke/lib/local-invoke-stack.ts',
  'tests/integration/local-invoke-layers/lib/local-invoke-layers-stack.ts',
  'tests/integration/local-invoke-dotnet/lib/local-invoke-dotnet-stack.ts',
  'tests/integration/local-invoke-java/lib/local-invoke-java-stack.ts',
  'tests/integration/local-invoke-stage/lib/local-invoke-stage-stack.ts',
  'tests/integration/local-start-api-websocket/lib/stack.ts',
  'tests/integration/local-invoke-ruby/lib/local-invoke-ruby-stack.ts',
];

const CANONICAL_CTOR = 'new lambda.Function(';

const ACCEPTED_CTORS: ReadonlyArray<readonly [ctor: string, required: string]> = [
  [CANONICAL_CTOR, 'architecture: HOST_ARCHITECTURE'],
  ['new lambda.CfnFunction(', 'architectures: [HOST_ARCHITECTURE.name]'],
];

/** The namespace group needs `*`, not `?`, or `new cdk.aws_lambda.Function(` passes unseen. */
const ANY_FUNCTION_CTOR = /new\s+(?:[A-Za-z_$][\w$]*\s*\.\s*)*[\w$]*Function\s*\(/g;

/**
 * Hardcoding either arch only moves emulation to the other host; only the host-derived form is
 * native on both.
 */
const HOST_ARCH_DERIVATION =
  "const HOST_ARCHITECTURE = process.arch === 'arm64' ? " +
  'lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;';

function lambdaFunctionCalls(source: string, ctor: string): string[] {
  const calls: string[] = [];
  let from = 0;
  for (;;) {
    const start = source.indexOf(ctor, from);
    if (start === -1) break;
    let depth = 0;
    let end = start + ctor.length - 1;
    for (let i = start + ctor.length - 1; i < source.length; i++) {
      const ch = source[i];
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    calls.push(source.slice(start, end + 1));
    from = end + 1;
  }
  return calls;
}

describe('integ fixture Lambdas run at the host architecture (go-to-k/cdk-local#560)', () => {
  for (const relPath of FIXTURE_STACKS) {
    describe(relPath, () => {
      const read = (): string => readFileSync(join(REPO_ROOT, relPath), 'utf8');

      it('derives HOST_ARCHITECTURE from process.arch rather than hardcoding either value', () => {
        expect(
          read().replace(/\s+/g, ' '),
          `${relPath} must define HOST_ARCHITECTURE from process.arch. Hardcoding ` +
            `ARM_64 makes an amd64 CI runner emulate; hardcoding X86_64 is the default ` +
            `that caused go-to-k/cdk-local#560 on arm64.`
        ).toContain(HOST_ARCH_DERIVATION);
      });

      it('defines its Lambdas only via the accepted spellings (`new lambda.Function(` / `new lambda.CfnFunction(`)', () => {
        const source = read();
        const found = [...source.matchAll(ANY_FUNCTION_CTOR)].map((m) => m[0]);
        const accepted = new Set(ACCEPTED_CTORS.map(([ctor]) => ctor));
        const unknown = found.filter((spelling) => !accepted.has(spelling));
        expect(
          unknown,
          `${relPath}: found Lambda constructor spelling(s) this fence does not ` +
            `understand. Either use one of ${[...accepted].join(' / ')}, or teach ` +
            `ACCEPTED_CTORS the new spelling and what it must declare -- otherwise ` +
            `the architecture check silently skips those constructs.`
        ).toEqual([]);
        expect(found.length, `${relPath} should declare at least one Lambda`).toBeGreaterThan(0);
      });

      it('declares the host architecture on every accepted constructor', () => {
        const source = read();
        const found = [...source.matchAll(ANY_FUNCTION_CTOR)].map((m) => m[0]);
        const accepted = new Set(ACCEPTED_CTORS.map(([ctor]) => ctor));
        let total = 0;
        const missing: string[] = [];
        for (const [ctor, required] of ACCEPTED_CTORS) {
          const calls = lambdaFunctionCalls(source, ctor);
          total += calls.length;
          for (const call of calls) {
            if (call.includes(required)) continue;
            const id = /\(\s*this,\s*['"]([^'"]+)['"]/.exec(call)?.[1] ?? call.slice(0, 80);
            missing.push(`${id} (${ctor.slice(4, -1)} needs \`${required}\`)`);
          }
        }
        if (found.every((spelling) => accepted.has(spelling))) {
          expect(total, `${relPath}: paren matcher and regex disagree on the Lambda count`).toBe(
            found.length
          );
        }
        expect(total, `${relPath} should declare at least one Lambda`).toBeGreaterThan(0);
        expect(
          missing,
          `${relPath}: these constructs do not declare the host architecture, which ` +
            `reintroduces the amd64-emulation fault on arm64 hosts for them ` +
            `(go-to-k/cdk-local#560). Note this passes on CI, where amd64 IS the default.`
        ).toEqual([]);
      });
    });
  }

  it('pins the fixture count, so a fixture silently leaving the list is loud', () => {
    expect(FIXTURE_STACKS.length).toBe(8);
    expect(new Set(FIXTURE_STACKS).size).toBe(FIXTURE_STACKS.length);
  });
});
