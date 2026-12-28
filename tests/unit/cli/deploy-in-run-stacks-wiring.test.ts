import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readDeployModule } from './_deploy-source.js';

const here = dirname(fileURLToPath(import.meta.url));
const stackDeploy = readFileSync(
  join(here, '../../../src/cli/commands/deploy/stack-deploy.ts'),
  'utf8'
);

describe('cdkd deploy hands every stack of the run to each engine (go-to-k/cdkd#6088)', () => {
  it('builds the set from EVERY target stack, each at the region it deploys to', () => {
    const handler = readDeployModule('command.ts');
    const contextAt = handler.indexOf('const stackDeployContext: DeployStackContext = {');
    expect(contextAt).toBeGreaterThan(-1);
    const context = handler.slice(contextAt, handler.indexOf('\n    };', contextAt));
    expect(context).toMatch(
      /inRunStacks: new Set\(\s*targetStacks\.map\(\(s\) =>\s*inRunStackKey\(s\.stackName, stackRegions\.get\(s\) \?\? deployStackRegion\(s, baseRegion\)\)\s*\)\s*\),/
    );
    expect(handler).toMatch(
      /const stackRegion = stackRegions\.get\(stackInfo\) \?\? deployStackRegion\(stackInfo, baseRegion\);/
    );
  });

  it('orders the in-use export exemption by the same edges as the work graph (go-to-k/cdkd#9250)', () => {
    const handler = readDeployModule('command.ts');
    expect(handler).toMatch(
      /dependencyStacks: \(stack, inferred, pool\) =>\s*dependenciesInPool\(stack, inferred, pool, allStacks, leftOutStacks\),\s*inferredCrossStackDeps,/
    );
    expect(handler).toMatch(
      /const inRunConsumers = deployRunConsumers\(\{\s*targetStacks,\s*allStacks,\s*inferred: inferredCrossStackDeps,\s*leftOut: leftOutStacks,\s*keyOf: \(s\) => inRunStackKey\(s\.stackName, regionOf\(s\)\),\s*\}\);/
    );
    expect(handler).toMatch(
      /const regionOf = [^=]*=>\s*stackRegions\.get\(s\) \?\? deployStackRegion\(s, baseRegion\);/
    );
    expect(handler.match(/^\s*inRunConsumers,$/gm)).toHaveLength(2);
    expect(handler).toMatch(/addStacksToWorkGraph\(\{\s*targetStacks,/);
    expect(stackDeploy).toMatch(/^\s*inRunConsumers: ctx\.inRunConsumers\(stackInfo\),$/m);
  });

  it('passes the set into the engine options', () => {
    const optionsAt = stackDeploy.indexOf('const deployEngineOptions: DeployEngineOptions = {');
    expect(optionsAt).toBeGreaterThan(-1);
    const options = stackDeploy.slice(optionsAt, stackDeploy.indexOf('\n    };', optionsAt));
    expect(options).toMatch(/^\s*inRunStacks: ctx\.inRunStacks,$/m);
  });
});
