import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join as joinPath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';

import {
  createLocalStateProvider,
  isCfnFlagPresent,
  resolveCfnStackName,
  resolveCfnRegion,
  rejectExplicitCfnStackWithMultipleStacks,
  LocalStateSourceError,
  CfnLocalStateProvider,
  type LocalStateSourceOptions,
} from '../../../src/cli/commands/local-state-source.js';
import { S3LocalStateProvider } from '../../../src/local/s3-local-state-provider.js';

const REPO_ROOT_FOR_API_FENCE = joinPath(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..'
);

describe('resolveCfnStackName', () => {
  it('returns the explicit string value when --from-cfn-stack <name> was passed', () => {
    expect(resolveCfnStackName('explicit-cfn-name', 'CdkdStack')).toBe('explicit-cfn-name');
  });

  it('falls back to the cdkd stack name when --from-cfn-stack bare (boolean true) was passed', () => {
    expect(resolveCfnStackName(true, 'CdkdStack')).toBe('CdkdStack');
  });

  it('falls back to the cdkd stack name when fromCfnStack is false (defensive)', () => {
    expect(resolveCfnStackName(false, 'CdkdStack')).toBe('CdkdStack');
  });
});

describe('resolveCfnRegion', () => {
  const ORIGINAL_AWS_REGION = process.env['AWS_REGION'];
  const ORIGINAL_AWS_DEFAULT_REGION = process.env['AWS_DEFAULT_REGION'];

  beforeEach(() => {
    delete process.env['AWS_REGION'];
    delete process.env['AWS_DEFAULT_REGION'];
  });

  afterEach(() => {
    if (ORIGINAL_AWS_REGION !== undefined) process.env['AWS_REGION'] = ORIGINAL_AWS_REGION;
    else delete process.env['AWS_REGION'];
    if (ORIGINAL_AWS_DEFAULT_REGION !== undefined)
      process.env['AWS_DEFAULT_REGION'] = ORIGINAL_AWS_DEFAULT_REGION;
    else delete process.env['AWS_DEFAULT_REGION'];
  });

  it('prefers --stack-region above everything', () => {
    process.env['AWS_REGION'] = 'env-region';
    expect(
      resolveCfnRegion({ stackRegion: 'eu-west-1', region: 'us-east-1' }, 'synth-region')
    ).toBe('eu-west-1');
  });

  it('falls back to --region when --stack-region is unset', () => {
    process.env['AWS_REGION'] = 'env-region';
    expect(resolveCfnRegion({ region: 'us-east-1' }, 'synth-region')).toBe('us-east-1');
  });

  it('falls back to AWS_REGION when --stack-region and --region are unset', () => {
    process.env['AWS_REGION'] = 'env-region';
    expect(resolveCfnRegion({}, 'synth-region')).toBe('env-region');
  });

  it('falls back to AWS_DEFAULT_REGION when --stack-region / --region / AWS_REGION are unset', () => {
    process.env['AWS_DEFAULT_REGION'] = 'default-env-region';
    expect(resolveCfnRegion({}, 'synth-region')).toBe('default-env-region');
  });

  it('falls back to the synth-derived region when nothing else is set', () => {
    expect(resolveCfnRegion({}, 'synth-region')).toBe('synth-region');
  });

  it('throws LocalStateSourceError when no region signal is available at all', () => {
    expect(() => resolveCfnRegion({}, undefined)).toThrow(LocalStateSourceError);
    expect(() => resolveCfnRegion({}, undefined)).toThrow(
      /--from-cfn-stack requires a region/
    );
  });
});

describe('rejectExplicitCfnStackWithMultipleStacks', () => {
  it('throws when explicit --from-cfn-stack <name> + >1 routed stack', () => {
    expect(() =>
      rejectExplicitCfnStackWithMultipleStacks({ fromCfnStack: 'my-cfn-stack' }, 2)
    ).toThrow(LocalStateSourceError);
    expect(() =>
      rejectExplicitCfnStackWithMultipleStacks({ fromCfnStack: 'my-cfn-stack' }, 2)
    ).toThrow(/cannot be used with multiple routed stacks/);
  });

  it('permits explicit --from-cfn-stack <name> with exactly 1 routed stack', () => {
    expect(() =>
      rejectExplicitCfnStackWithMultipleStacks({ fromCfnStack: 'my-cfn-stack' }, 1)
    ).not.toThrow();
  });

  it('permits explicit --from-cfn-stack <name> with 0 routed stacks (no-op early exit)', () => {
    expect(() =>
      rejectExplicitCfnStackWithMultipleStacks({ fromCfnStack: 'my-cfn-stack' }, 0)
    ).not.toThrow();
  });

  it('permits bare --from-cfn-stack (boolean true) with multiple routed stacks', () => {
    expect(() =>
      rejectExplicitCfnStackWithMultipleStacks({ fromCfnStack: true }, 5)
    ).not.toThrow();
  });

  it('permits --from-cfn-stack absent (undefined) with multiple routed stacks', () => {
    expect(() =>
      rejectExplicitCfnStackWithMultipleStacks({ fromCfnStack: undefined }, 5)
    ).not.toThrow();
  });

  it('permits --from-cfn-stack false (defensive — commander never emits this) with multi-stack', () => {
    expect(() =>
      rejectExplicitCfnStackWithMultipleStacks({ fromCfnStack: false }, 5)
    ).not.toThrow();
  });
});

describe('createLocalStateProvider — mutual exclusion', () => {
  it('throws LocalStateSourceError when both --from-state and --from-cfn-stack are set', () => {
    const opts: LocalStateSourceOptions = {
      fromState: true,
      fromCfnStack: 'X',
      statePrefix: 'cdkd',
    };
    expect(() => createLocalStateProvider(opts, 'X', 'us-east-1')).toThrow(LocalStateSourceError);
    expect(() => createLocalStateProvider(opts, 'X', 'us-east-1')).toThrow(
      /mutually exclusive/
    );
  });

  it('throws when --from-state + bare --from-cfn-stack (boolean true)', () => {
    const opts: LocalStateSourceOptions = {
      fromState: true,
      fromCfnStack: true,
      statePrefix: 'cdkd',
    };
    expect(() => createLocalStateProvider(opts, 'X', 'us-east-1')).toThrow(LocalStateSourceError);
  });

  it('allows --from-state alone (returns S3LocalStateProvider)', () => {
    const provider = createLocalStateProvider(
      {
        fromState: true,
        statePrefix: 'cdkd',
      },
      'X',
      'us-east-1'
    );
    expect(provider).toBeInstanceOf(S3LocalStateProvider);
    provider?.dispose();
  });

  it('allows --from-cfn-stack alone (returns CfnLocalStateProvider)', () => {
    const provider = createLocalStateProvider(
      {
        fromState: false,
        fromCfnStack: 'MyCfnStack',
        statePrefix: 'cdkd',
      },
      'CdkdStack',
      'us-east-1'
    );
    expect(provider).toBeInstanceOf(CfnLocalStateProvider);
    provider?.dispose();
  });
});

describe('createLocalStateProvider — undefined when no flag is set', () => {
  it('returns undefined when neither flag is set', () => {
    const provider = createLocalStateProvider(
      {
        fromState: false,
        statePrefix: 'cdkd',
      },
      'X',
      'us-east-1'
    );
    expect(provider).toBeUndefined();
  });

  it('returns undefined when fromState=false and fromCfnStack=undefined', () => {
    const provider = createLocalStateProvider(
      {
        fromState: false,
        statePrefix: 'cdkd',
      },
      'X',
      undefined
    );
    expect(provider).toBeUndefined();
  });

  it('returns undefined when fromCfnStack=false (defensive — Commander never emits this)', () => {
    const provider = createLocalStateProvider(
      {
        fromState: false,
        fromCfnStack: false,
        statePrefix: 'cdkd',
      },
      'X',
      undefined
    );
    expect(provider).toBeUndefined();
  });
});

describe('createLocalStateProvider — bare --from-cfn-stack uses cdkd stack name', () => {
  it('bare flag (true) → CfnLocalStateProvider with cfnStackName = cdkd stack name', () => {
    const provider = createLocalStateProvider(
      {
        fromState: false,
        fromCfnStack: true,
        statePrefix: 'cdkd',
      },
      'MyCdkdStack',
      'us-east-1'
    );
    expect(provider).toBeInstanceOf(CfnLocalStateProvider);
    expect(provider!.label).toBe('--from-cfn-stack');
    provider!.dispose();
  });

  it('explicit string value → CfnLocalStateProvider with the supplied name', () => {
    const provider = createLocalStateProvider(
      {
        fromState: false,
        fromCfnStack: 'explicit-cfn-name',
        statePrefix: 'cdkd',
      },
      'CdkdStack',
      'us-east-1'
    );
    expect(provider).toBeInstanceOf(CfnLocalStateProvider);
    expect(provider!.label).toBe('--from-cfn-stack');
    provider!.dispose();
  });
});

describe('createLocalStateProvider — labels distinguish source for warn attribution', () => {
  it('--from-state path returns a provider labeled "--from-state"', () => {
    const provider = createLocalStateProvider(
      {
        fromState: true,
        statePrefix: 'cdkd',
      },
      'X',
      'us-east-1'
    );
    expect(provider!.label).toBe('--from-state');
    provider!.dispose();
  });

  it('--from-cfn-stack path returns a provider labeled "--from-cfn-stack"', () => {
    const provider = createLocalStateProvider(
      {
        fromState: false,
        fromCfnStack: 'X',
        statePrefix: 'cdkd',
      },
      'X',
      'us-east-1'
    );
    expect(provider!.label).toBe('--from-cfn-stack');
    provider!.dispose();
  });
});

describe('isCfnFlagPresent helper (Issue #611 NIT 5)', () => {
  it('returns false when fromCfnStack is undefined (flag absent)', () => {
    expect(isCfnFlagPresent({ fromCfnStack: undefined })).toBe(false);
  });

  it('returns true when fromCfnStack === true (bare flag)', () => {
    expect(isCfnFlagPresent({ fromCfnStack: true })).toBe(true);
  });

  it('returns false when fromCfnStack === false (defensive; commander never emits)', () => {
    expect(isCfnFlagPresent({ fromCfnStack: false })).toBe(false);
  });

  it('returns true when fromCfnStack is a string (explicit value)', () => {
    expect(isCfnFlagPresent({ fromCfnStack: 'my-cfn-stack' })).toBe(true);
  });

  it('returns true even when fromCfnStack is the empty string', () => {
    expect(isCfnFlagPresent({ fromCfnStack: '' })).toBe(true);
  });
});

describe('createLocalStateProvider — empty --from-cfn-stack rejection (Issue #611 NIT 1)', () => {
  it('throws LocalStateSourceError when fromCfnStack is the empty string', () => {
    expect(() =>
      createLocalStateProvider(
        { fromState: false, fromCfnStack: '', statePrefix: 'cdkd' },
        'CdkdStack',
        'us-east-1'
      )
    ).toThrow(LocalStateSourceError);
  });

  it('surfaces a remediation message naming the drop-the-value alternative', () => {
    expect(() =>
      createLocalStateProvider(
        { fromState: false, fromCfnStack: '', statePrefix: 'cdkd' },
        'CdkdStack',
        'us-east-1'
      )
    ).toThrow(/non-empty stack name/);
    expect(() =>
      createLocalStateProvider(
        { fromState: false, fromCfnStack: '', statePrefix: 'cdkd' },
        'CdkdStack',
        'us-east-1'
      )
    ).toThrow(/Drop the value to use the resolved stack name/);
  });

  it('rejects empty string even when --from-state is also set (mutex check fires first)', () => {
    expect(() =>
      createLocalStateProvider(
        { fromState: true, fromCfnStack: '', statePrefix: 'cdkd' },
        'CdkdStack',
        'us-east-1'
      )
    ).toThrow(LocalStateSourceError);
  });
});

describe('CfnLocalStateProvider comes from cdk-local, not from a cdkd fork (#2527)', () => {
  it('the re-exported class is the same object cdk-local exports', async () => {
    const upstream = await import('cdk-local');
    expect(CfnLocalStateProvider).toBe(upstream.CfnLocalStateProvider);
  });

  it('nothing under src/ imports a local cfn-local-state-provider module any more', async () => {
    const { readFileSync, readdirSync } = await import('node:fs');
    const { join, dirname } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(full));
        else if (entry.name.endsWith('.ts')) out.push(full);
      }
      return out;
    };
    const sources = walk(join(repoRoot, 'src'));
    expect(sources.length).toBeGreaterThanOrEqual(200);
    const offenders = sources.filter((file) =>
      readFileSync(file, 'utf8').includes('cfn-local-state-provider')
    );
    expect(offenders).toEqual([]);
  });
});

describe('the local --from-cfn-stack surface names the API that actually runs (#2527)', () => {
  const WRONG_API = 'DescribeStackResources';
  const RIGHT_API = 'ListStackResources';

  const srcFiles = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = joinPath(dir, entry.name);
      if (entry.isDirectory()) out.push(...srcFiles(full));
      else if (entry.name.endsWith('.ts')) out.push(full);
    }
    return out;
  };

  const SRC = joinPath(REPO_ROOT_FOR_API_FENCE, 'src');

  /** Require an SDK import and a `new` call (aliases allowed), so prose cannot exclude a file. */
  const reallyCallsDescribeStackResources = (text: string): boolean =>
    new RegExp(String.raw`new\s+\w*${WRONG_API}\w*\(`).test(text) &&
    /from '@aws-sdk\/client-cloudformation'/.test(text);

  const population = srcFiles(SRC).filter((file) => {
    const text = readFileSync(file, 'utf8');
    const talksAboutTheFlag =
      text.includes('fromCfnStack') || text.includes('--from-cfn-stack');
    return talksAboutTheFlag && !reallyCallsDescribeStackResources(text);
  });

  it('finds the --from-cfn-stack surface — floor, so an empty population cannot pass', () => {
    expect(population.length).toBeGreaterThanOrEqual(10);
  });

  /** An exact set, not a floor: an extra file must not buy slack for a deletion elsewhere. */
  const MUST_NAME_THE_API = [
    'src/cli/commands/local-invoke-agentcore.ts',
    'src/cli/commands/local-invoke.ts',
    'src/cli/commands/local-run-task.ts',
    'src/cli/commands/local-start-api.ts',
  ];

  it('the surface POSITIVELY names the API that runs, not merely nothing', () => {
    const naming = population
      .filter((file) => readFileSync(file, 'utf8').includes(RIGHT_API))
      .map((file) => file.slice(REPO_ROOT_FOR_API_FENCE.length + 1))
      .sort();
    expect(
      naming,
      'the set of files naming ListStackResources changed. A file DROPPED it: a fence that only ' +
        'forbids the wrong name is satisfied by deleting the sentence, which leaves the reader no ' +
        'better informed. A file GAINED it, or was renamed: update MUST_NAME_THE_API deliberately.'
    ).toEqual([...MUST_NAME_THE_API].sort());
  });

  it.each(population.map((f) => [f.slice(REPO_ROOT_FOR_API_FENCE.length + 1), f] as const))(
    '%s does not name DescribeStackResources',
    (label, file) => {
      const offending = readFileSync(file, 'utf8')
        .split('\n')
        .map((text, index) => [index + 1, text] as const)
        .filter(([, text]) => text.includes(WRONG_API))
        .map(([line, text]) => `${line}: ${text.trim()}`);
      expect(
        offending,
        `${label} names ${WRONG_API}, but --from-cfn-stack routes through cdk-local's ` +
          `CfnLocalStateProvider, which calls the paginated ${RIGHT_API} (issue #2527).`
      ).toEqual([]);
    }
  );

  it("cdkd's own DescribeStackResources caller is outside the population, on its own", () => {
    const retire = joinPath(SRC, 'cli', 'commands', 'retire-cfn-stack', 'resource-tree.ts');
    expect(reallyCallsDescribeStackResources(readFileSync(retire, 'utf8'))).toBe(true);
    expect(population).not.toContain(retire);
  });

  it('the exclusion cannot be bought by NAMING the API in prose', () => {
    const proseOnly = [
      "import { CloudFormationClient } from '@aws-sdk/client-cloudformation';",
      ' * reads the deployed stack with a single DescribeStackResourcesCommand call',
    ].join('\n');
    expect(reallyCallsDescribeStackResources(proseOnly)).toBe(false);

    const realCaller = [
      "import { DescribeStackResourcesCommand } from '@aws-sdk/client-cloudformation';",
      'await client.send(new DescribeStackResourcesCommand({ StackName: name }));',
    ].join('\n');
    expect(reallyCallsDescribeStackResources(realCaller)).toBe(true);

    const aliased = [
      "import { DescribeStackResourcesCommand as DescribeStackResourcesCmd } from '@aws-sdk/client-cloudformation';",
      'await client.send(new DescribeStackResourcesCmd({ StackName: name }));',
    ].join('\n');
    expect(reallyCallsDescribeStackResources(aliased)).toBe(true);

    const noImport = 'await run(new DescribeStackResourcesCommand({ StackName: name }));';
    expect(reallyCallsDescribeStackResources(noImport)).toBe(false);
  });

  it('the shipped provider really does call ListStackResources', () => {
    // The cdk-local chunk filename is content-hashed, so scan the dist directory.
    const dist = joinPath(REPO_ROOT_FOR_API_FENCE, 'node_modules/cdk-local/dist');
    const chunks = readdirSync(dist).filter((f) => f.endsWith('.js'));
    expect(chunks.length, 'cdk-local/dist has no .js chunks — is it installed?').toBeGreaterThan(0);
    const bundled = chunks.map((f) => readFileSync(joinPath(dist, f), 'utf8')).join('\n');
    expect(bundled).toContain(`${RIGHT_API}Command`);
    expect(bundled).not.toContain(`${WRONG_API}Command`);
  });
});

