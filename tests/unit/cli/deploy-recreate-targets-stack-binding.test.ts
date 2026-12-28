import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const DEPLOY_TS = join(here, '../../../src/cli/commands/deploy/stack-deploy.ts');

describe('deploy.ts binds the recreate target set to the stack it deploys (#2567)', () => {
  const source = readFileSync(DEPLOY_TS, 'utf8');

  const plan = readFileSync(join(dirname(DEPLOY_TS), 'recreate-plan.ts'), 'utf8');

  const assignments = [
    ...plan.matchAll(/const targets: RecreateTargetSet = \{\s*stackName:\s*([^,\n]+),/g),
  ];

  const deployCalls = [...source.matchAll(/\bstackDeployEngine\.deploy\(\s*([^,)]+)\s*,/g)];

  it('finds exactly one of each site — the floor that keeps the rest non-vacuous', () => {
    expect(
      assignments.length,
      'expected exactly one `const targets: RecreateTargetSet = { stackName: ... }` in recreate-plan.ts'
    ).toBe(1);
    expect(
      deployCalls.length,
      'expected exactly one `stackDeployEngine.deploy(<stackName>, ...)` call in deploy.ts'
    ).toBe(1);
  });

  it('stamps the target set with the SAME expression it deploys', () => {
    const stamped = assignments[0]![1]!.trim();
    const deployed = deployCalls[0]![1]!.trim();
    expect(
      stamped,
      'the recreate target set names a different stack than the engine deploys — ' +
        'both --recreate-via-* flags would be silently inert (issue #2567)'
    ).toBe(deployed);
  });

  it("takes the set planned for the stack it deploys", () => {
    expect(source).toMatch(
      /await plannedRecreate\?\.recheck\(\);\s*const recreateTargets = plannedRecreate\?\.targets;/
    );
    expect(source).toContain('const plannedRecreate = ctx.recreateTargets.get(stackInfo);');
  });

  it('threads the object into the engine options — the second inert spelling', () => {
    const literalStart = source.indexOf('const deployEngineOptions: DeployEngineOptions = {');
    expect(literalStart, 'the deployEngineOptions literal was not found').toBeGreaterThan(-1);
    const literalEnd = source.indexOf('\n    };', literalStart);
    expect(literalEnd, 'the deployEngineOptions literal close was not found').toBeGreaterThan(
      literalStart
    );
    const literal = source.slice(literalStart, literalEnd);
    expect(
      literal,
      'the deployEngineOptions literal does not carry `recreateTargets` as a member — ' +
        'the engine receives no target set and both --recreate-via-* flags are inert'
    ).toMatch(/^\s*recreateTargets,\s*$/m);
    // Pin the whole spread verbatim: substring checks cannot reject an added operand or negation.
    const spreadStart = literal.indexOf('...(recreateTargets');
    expect(spreadStart, 'no `...(recreateTargets` spread in the option literal').toBeGreaterThan(
      -1
    );
    const spreadEnd = literal.indexOf('}),', spreadStart);
    expect(spreadEnd, 'the recreateTargets spread has no `}),` close').toBeGreaterThan(spreadStart);
    const spread = literal
      .slice(spreadStart, spreadEnd + '}),'.length)
      .replace(/\s+/g, ' ')
      .trim();
    expect(
      spread,
      'the `recreateTargets` spread is not the expected expression. It must open with ' +
        '`recreateTargets`, test at least one direction set for being NON-empty, join the two ' +
        'tests with `||`, carry NO other operand and no negation, and thread exactly the ' +
        'option object — anything else threads it in the wrong cases and silently disables ' +
        'both --recreate-via-* flags. If you rewrote it deliberately (hoisting the guard into ' +
        'a named const, say), update this expectation to the new text rather than deleting ' +
        'the check.'
    ).toBe(
      '...(recreateTargets && (recreateTargets.viaCcApi.size > 0 || ' +
        'recreateTargets.viaSdkProvider.size > 0) && { recreateTargets, }),'
    );

    // Count every occurrence, not just line starts: a later spread could override the key.
    const shorthand = [...literal.matchAll(/\brecreateTargets\s*,/g)].length;
    const colonForm = [...literal.matchAll(/\brecreateTargets\s*:/g)].length;
    expect(
      { shorthand, colonForm },
      'the option literal assigns `recreateTargets` more than once — a later assignment ' +
        'overrides the pinned spread and disables both --recreate-via-* flags'
    ).toEqual({ shorthand: 1, colonForm: 0 });
  });

  it('nothing mutates the option object between the literal and the engine', () => {
    const literalStart = source.indexOf('const deployEngineOptions: DeployEngineOptions = {');
    const engineStart = source.indexOf('new DeployEngine(', literalStart);
    expect(engineStart, 'no `new DeployEngine(` after the option literal').toBeGreaterThan(
      literalStart
    );
    const between = source.slice(literalStart, engineStart);
    expect(
      between,
      'the option object is mutated after it is built and before the engine receives it — ' +
        'a delete or reassignment there disables both --recreate-via-* flags with the ' +
        'literal itself untouched'
    ).not.toMatch(/\bdeployEngineOptions\s*(?:\.|\[)/);
    expect(between, 'the option object is `delete`d from after construction').not.toMatch(
      /\bdelete\s+deployEngineOptions\b/
    );
  });

  it('binds an expression, not a literal', () => {
    const stamped = assignments[0]![1]!.trim();
    expect(stamped).not.toMatch(/^['"`]/);
    expect(stamped.length).toBeGreaterThan(0);
  });
});
