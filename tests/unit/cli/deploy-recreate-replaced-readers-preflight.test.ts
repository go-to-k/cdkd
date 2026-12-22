import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '../../../src/cli/commands/deploy/stack-deploy.ts'), 'utf8');

describe('deploy.ts names the replaced readers of a recreate target in its prompt (go-to-k/cdkd#4383)', () => {
  const errorsAt = source.indexOf("throw new CdkdError(errorBlock, 'RECREATE_TARGETS_INVALID');");
  const findAt = source.indexOf('await findReplacedReadersOfRecreateTargets({', errorsAt);
  const promptAt = source.indexOf('await promptRecreateConfirm({', findAt);

  it('reads them after the target validation and before the prompt', () => {
    expect(errorsAt, 'the recreate-target refusal was renamed').toBeGreaterThan(-1);
    expect(findAt, 'the finder no longer follows it').toBeGreaterThan(errorsAt);
    expect(promptAt, 'the prompt no longer follows the finder').toBeGreaterThan(findAt);
  });

  it('for the validated targets, and hands the result to the prompt', () => {
    const call = source.slice(findAt, source.indexOf('});', findAt));
    expect(call).toContain('targetIds: validation.targets.map((t) => t.logicalId)');
    expect(call).toContain('template: stackInfo.template');
    expect(source.slice(findAt - 60, findAt)).toContain('const replacedReaders =');
    const prompt = source.slice(promptAt, source.indexOf('});', promptAt));
    expect(prompt).toMatch(/\breplacedReaders,/);
  });
});
