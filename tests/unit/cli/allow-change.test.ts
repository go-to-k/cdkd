import { Command } from 'commander';
import { describe, expect, it, vi } from 'vite-plus/test';
import { loadCdkJson } from '../../../src/cli/config-loader.js';
import { allowChangeOption, resolveAllowChange } from '../../../src/cli/commands/allow-change.js';

vi.mock('../../../src/cli/config-loader.js', () => ({ loadCdkJson: vi.fn() }));

describe('allowChange configuration', () => {
  it('collects repeated flags without swallowing positional stack names and replaces cdk.json', () => {
    vi.mocked(loadCdkJson).mockReturnValue({ allowChange: ['Other/**'] });
    const cli = new Command().addOption(allowChangeOption()).argument('[stacks...]');
    cli.parse(['node', 'cdkd', '--allow-change=AWS::S3::Bucket', '--allow-change', 'Stack/Fn#Code', 'Stack']);
    expect(cli.args).toEqual(['Stack']);
    expect(resolveAllowChange(cli.opts().allowChange)?.unmatchedRules).toEqual([
      'AWS::S3::Bucket',
      'Stack/Fn#Code',
    ]);
    expect(resolveAllowChange(undefined)?.unmatchedRules).toEqual(['Other/**']);
  });
  it('treats numeric selectors as text and missing or empty settings as no rules', () => {
    vi.mocked(loadCdkJson).mockReturnValue(null);
    expect(resolveAllowChange(undefined)).toBeUndefined();
    vi.mocked(loadCdkJson).mockReturnValue({ allowChange: ['AWS::S3::Bucket', 123] });
    expect(resolveAllowChange(undefined)?.unmatchedRules).toEqual(['AWS::S3::Bucket', '123']);
    expect(resolveAllowChange([])).toBeUndefined();
  });
  it('validates before planning, including check names and configuration types', () => {
    for (const allowChange of [null, {}, '**', ['**', {}], [false], [null], ['destructve=Stack/**']]) {
      vi.mocked(loadCdkJson).mockReturnValue({ allowChange });
      expect(() => resolveAllowChange(undefined)).toThrow(/allowChange/);
    }
    expect(resolveAllowChange([])).toBeUndefined();
  });
});
