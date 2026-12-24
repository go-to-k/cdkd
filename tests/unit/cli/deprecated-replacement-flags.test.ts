import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../../../src/utils/logger.js', async (importOriginal) => {
  const logger = { warn, debug: () => {}, info: () => {}, error: () => {}, setLevel: () => {}, child: () => logger };
  return {
    ...(await importOriginal<typeof import('../../../src/utils/logger.js')>()),
    getLogger: () => logger,
  };
});

import { createDeployCommand } from '../../../src/cli/commands/deploy.js';
import { createDiffCommand } from '../../../src/cli/commands/diff.js';
import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';
import {
  type ReplacementFlagOptions,
  warnDeprecatedReplacementFlags,
} from '../../../src/cli/deprecated-replacement-flags.js';

await loadProviderClasses();

function deployOptionsOf(args: string[]): ReplacementFlagOptions {
  const command = createDeployCommand();
  command.action(() => {});
  command.parse(args, { from: 'user' });
  return command.opts<ReplacementFlagOptions>();
}

function diffOptionsOf(args: string[]): ReplacementFlagOptions {
  const command = createDiffCommand();
  command.action(() => {});
  command.parse(args, { from: 'user' });
  return command.opts<ReplacementFlagOptions>();
}

describe('warnDeprecatedReplacementFlags', () => {
  beforeEach(() => warn.mockClear());

  it.each([
    [['--replace'], ': --replace. '],
    [['--replace-resource', 'Topic'], ': --replace-resource. '],
    [['--force-stateful-recreation'], ': --force-stateful-recreation. '],
    [
      ['--force-stateful-recreation', '--replace', '--replace-resource', 'A', '--replace-resource', 'B'],
      ': --replace, --replace-resource, --force-stateful-recreation. ',
    ],
  ])('deploy %j warns once, naming the flags and both checks', (args, named) => {
    warnDeprecatedReplacementFlags(deployOptionsOf(args));
    expect(warn).toHaveBeenCalledTimes(1);
    const text = warn.mock.calls[0]![0] as string;
    expect(text).toContain(named);
    expect(text).toContain('removed in v1.0.0');
    expect(text).toContain('cdkd diff --fail-on=destructive');
    expect(text).toContain('"requireApproval": "destructive"');
  });

  it('diff --replace-resource warns', () => {
    warnDeprecatedReplacementFlags(diffOptionsOf(['--replace-resource', 'Topic']));
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('the deploy command itself warns, before it touches AWS', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
    const args = ['--replace', '--resource-timeout', '1m', '--resource-warn-after', '2m'];
    await expect(createDeployCommand().parseAsync(args, { from: 'user' })).rejects.toThrow('__exit__');
    exit.mockRestore();
    expect(warn.mock.calls.filter(([text]) => String(text).startsWith('Deprecated'))).toHaveLength(1);
  });

  it('says nothing for a run that passes none of them', () => {
    warnDeprecatedReplacementFlags(deployOptionsOf(['--yes']));
    warnDeprecatedReplacementFlags(diffOptionsOf(['--fail-on=destructive']));
    expect(warn).not.toHaveBeenCalled();
  });
});
