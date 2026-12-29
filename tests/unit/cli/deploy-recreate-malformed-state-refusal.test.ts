import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readDeployModule, readDeploySource } from './_deploy-source.js';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '../../../src/cli/commands/deploy/recreate-plan.ts'), 'utf8');
const stackDeploy = readDeployModule('stack-deploy.ts');

describe('deploy.ts refuses a malformed record on the pre-lock recreate check (go-to-k/cdkd#3202)', () => {
  const readAt = source.indexOf('const stateForRecreateCheck = await input.stateBackend.getState(');
  // The span ends at the result's declaration so the tail check sees none of the validator call.
  const validateAt = source.indexOf('const syncValidation = validateRecreateTargets({', readAt);

  it('finds the pre-lock read and the validator call, in that order — the floor', () => {
    expect(readAt, 'the pre-lock getState for the recreate check was renamed').toBeGreaterThan(-1);
    expect(
      validateAt,
      '`const syncValidation = validateRecreateTargets({` no longer follows the read'
    ).toBeGreaterThan(readAt);
  });

  const between = source.slice(readAt, validateAt);

  it('refuses the BAG and the ROWS of the record that read returned, before validating', () => {
    expect(between).toMatch(
      /refuseMalformedResourcesForDeploy\(\s*stateForRecreateCheck\.state,\s*stackInfo\.stackName,\s*stackRegion,\s*refusalRecovery\s*\)/
    );
    expect(between).toMatch(
      /refuseMalformedResourceEntriesForDeploy\(\s*stateForRecreateCheck\.state,\s*stackInfo\.stackName,\s*stackRegion,\s*refusalRecovery\s*\)/
    );
    expect(between.indexOf('refuseMalformedResourcesForDeploy(')).toBeLessThan(
      between.indexOf('refuseMalformedResourceEntriesForDeploy(')
    );
  });

  it('guards on the read having returned a record — a first deploy has none to refuse', () => {
    expect(between).toMatch(/if \(stateForRecreateCheck\) \{/);
  });

  it('the guard block holds exactly the two refusals and nothing that could gate them', () => {
    const open = between.indexOf('if (stateForRecreateCheck) {');
    expect(open).toBeGreaterThan(-1);
    let depth = 0;
    let close = -1;
    for (let i = between.indexOf('{', open); i < between.length; i++) {
      if (between[i] === '{') depth++;
      else if (between[i] === '}' && --depth === 0) {
        close = i;
        break;
      }
    }
    expect(close, 'the guard block never closes inside the read→validate span').toBeGreaterThan(open);
    const body = between.slice(between.indexOf('{', open) + 1, close);
    const executable = body
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('//'))
      .join(' ')
      .replace(/\s+/g, ' ')
      .replace(/\(\s+/g, '(')
      .replace(/\s+\)/g, ')');
    expect(executable).toBe(
      'refuseMalformedResourcesForDeploy(stateForRecreateCheck.state, stackInfo.stackName, stackRegion, refusalRecovery); ' +
        'refuseMalformedResourceEntriesForDeploy(stateForRecreateCheck.state, stackInfo.stackName, stackRegion, refusalRecovery);'
    );
    for (const call of ['refuseMalformedResourcesForDeploy(', 'refuseMalformedResourceEntriesForDeploy(']) {
      expect(between.split(call).length - 1, `${call} appears more than once in the span`).toBe(1);
    }
    const readEnd = between.indexOf(');') + 2;
    const gap = between
      .slice(readEnd, open)
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('//'));
    expect(gap, 'something executable sits between the getState read and its guard').toEqual([]);
    const tail = between
      .slice(close + 1)
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('//'));
    // Only the default for a first deploy may sit here.
    expect(tail[0]).toBe('const state = stateForRecreateCheck?.state ?? {');
    expect(tail.at(-1)).toBe('};');
    expect(tail.join(' '), 'a call sits between the guard block and the validator').not.toMatch(
      /await|return|throw/
    );
  });

  it('carries the same account flags the engine refuses with — one binding for both', () => {
    const handler = readDeployModule('command.ts');
    expect(readDeploySource().split('const refusalRecovery: LockRecoveryContext = {').length - 1).toBe(1);
    expect(handler).toMatch(
      /const refusalRecovery: LockRecoveryContext = \{\s*profile: options\.profile,\s*stateBucket,\s*statePrefix: options\.statePrefix,\s*\};/
    );
    const optionsAt = stackDeploy.indexOf('const deployEngineOptions: DeployEngineOptions = {');
    expect(optionsAt).toBeGreaterThan(-1);
    const optionsBody = stackDeploy.slice(optionsAt, stackDeploy.indexOf('\n    };', optionsAt));
    expect(optionsBody).toMatch(/^\s*refusalRecovery,$/m);
    const builtAt = handler.indexOf('const refusalRecovery');
    expect(builtAt).toBeGreaterThan(
      handler.indexOf('const { stateBucket, preflightStateBackend, exportIndexStore } = statePrep;')
    );
    const contextAt = handler.indexOf('const stackDeployContext: DeployStackContext = {');
    expect(contextAt).toBeGreaterThan(builtAt);
    expect(handler.slice(contextAt, handler.indexOf('\n    };', contextAt))).toMatch(
      /^\s*refusalRecovery,$/m
    );
    expect(stackDeploy.slice(0, optionsAt)).toMatch(/const \{[^}]*\brefusalRecovery,[^}]*\} = ctx;/);
    expect(source.slice(0, readAt)).toMatch(/const \{[^}]*\brefusalRecovery\b[^}]*\} = input;/);
    const planAt = handler.indexOf('await planRecreateTargets({');
    expect(planAt).toBeGreaterThan(builtAt);
    expect(handler.slice(planAt, handler.indexOf('\n    });', planAt))).toMatch(
      /^\s*refusalRecovery,$/m
    );
  });

  it('is the SAME pair the engine raises, imported from the module rather than re-spelled', () => {
    expect(source).toMatch(
      /import \{\s*refuseMalformedResourceEntriesForDeploy,\s*refuseMalformedResourcesForDeploy,\s*\} from '\.\.\/\.\.\/\.\.\/state\/malformed-resources-bag\.js';/
    );
  });
});
