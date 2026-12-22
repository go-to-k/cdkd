import { describe, it, expect, vi, afterEach } from 'vite-plus/test';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  resetDestinationWarnings,
  warnEscapingBuildKitPaths,
  warnManifestExecutable,
  warnUnrecognizedAssetDestination,
} from '../../../src/assets/manifest-passthrough-warnings.js';
import { getLogger } from '../../../src/utils/logger.js';
import type { DockerImageAssetSource } from '../../../src/types/assets.js';
import { registerVerboseRunProbe } from '../../../src/utils/aws-failure-text.js';

function captureWarn(): { warned: () => string[] } {
  const lines: string[] = [];
  vi.spyOn(getLogger(), 'child').mockImplementation(
    () =>
      ({
        warn: (m: string) => lines.push(m),
        debug: () => {},
        info: () => {},
        error: () => {},
        child: () => getLogger().child(''),
      }) as never
  );
  return { warned: () => lines };
}

afterEach(() => {
  vi.restoreAllMocks();
  resetDestinationWarnings();
});

function assembly(): { outdir: string; context: string; victim: string } {
  const outer = realpathSync(mkdtempSync(join(tmpdir(), 'cdkd-passthrough-')));
  const outdir = join(outer, 'cdk.out');
  const context = join(outdir, 'asset.abc123');
  mkdirSync(context, { recursive: true });
  const victim = join(outer, 'victim');
  mkdirSync(victim);
  return { outdir, context, victim };
}

const source = (over: Partial<DockerImageAssetSource>): DockerImageAssetSource =>
  ({ directory: '.', ...over }) as DockerImageAssetSource;

describe('BuildKit passthrough host paths', () => {
  it('WARNS for every field that can name a host path, naming the field and the path', () => {
    const { outdir, context, victim } = assembly();
    const cap = captureWarn();

    warnEscapingBuildKitPaths(
      source({
        dockerFile: join(victim, 'Dockerfile'),
        dockerBuildContexts: { extra: join(victim, 'ctx-dir') },
        dockerBuildSecrets: { npmrc: `type=file,src=${join(victim, '.npmrc')}` },
        cacheFrom: [{ type: 'local', params: { src: join(victim, 'cache-in') } }],
        cacheTo: { type: 'local', params: { dest: join(victim, 'cache-out') } },
        dockerOutputs: [`type=local,dest=${join(victim, 'out')}`],
      }),
      context,
      outdir
    );

    const lines = cap.warned();
    expect(lines).toHaveLength(6);
    const leaves: Record<string, string> = {
      dockerFile: 'Dockerfile',
      dockerBuildContexts: 'ctx-dir',
      dockerBuildSecrets: '.npmrc',
      cacheFrom: 'cache-in',
      cacheTo: 'cache-out',
      dockerOutputs: 'out',
    };
    for (const field of Object.keys(leaves)) {
      const line = lines.find((l) => l.includes(field));
      expect(line, `no warning named ${field}`).toBeDefined();
      // Match the leaf: every fixture path is under `victim`, so matching `victim` would not catch
      // swapped fields.
      expect(line, `${field} named the wrong path`).toContain(leaves[field]);
    }
  });

  it('says WRITE from the dest= KEY, not from the field name', () => {
    const { outdir, context, victim } = assembly();
    const cap = captureWarn();

    warnEscapingBuildKitPaths(
      source({
        dockerFile: join(victim, 'Dockerfile'),
        dockerOutputs: [`type=local,dest=${join(victim, 'out')}`],
        // Divergent on purpose (write key on the read field and vice versa): WRITE must follow the
        // key, not the field name.
        cacheFrom: [{ type: 'local', params: { dest: join(victim, 'cf-dest') } }],
        cacheTo: { type: 'local', params: { src: join(victim, 'ct-src') } },
      }),
      context,
      outdir
    );

    const lines = cap.warned();
    expect(lines.find((l) => l.includes('dockerOutputs'))).toContain('cdkd will WRITE to it');
    expect(lines.find((l) => l.includes('cacheFrom'))).toContain('cdkd will WRITE to it');
    expect(lines.find((l) => l.includes('cacheTo'))).toContain('cdkd will read it');
    expect(lines.find((l) => l.includes('dockerFile'))).toContain('cdkd will read it');

    for (const line of lines) {
      expect(line).not.toContain('Refusing');
      expect(line).toContain('matching the CDK CLI');
    }
  });

  it('WARNS for EVERY dockerBuildSsh key, not just the first', () => {
    const { outdir, context, victim } = assembly();
    const cap = captureWarn();

    warnEscapingBuildKitPaths(
      source({ dockerBuildSsh: `k=ok.key,${join(victim, 'id_rsa')}` }),
      context,
      outdir
    );

    const lines = cap.warned();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(join(victim, 'id_rsa'));
  });

  it('does NOT label a dockerBuildSecrets bare path as a WRITE', () => {
    const { outdir, context, victim } = assembly();
    const cap = captureWarn();

    warnEscapingBuildKitPaths(
      source({ dockerBuildSecrets: { k: join(victim, '.npmrc') } }),
      context,
      outdir
    );

    const lines = cap.warned();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('cdkd will read it');
  });

  it('judges the RENDERED argv, so CSV injected through a non-path field still warns', () => {
    const { outdir, context, victim } = assembly();
    const secret = join(victim, 'credentials');

    let cap = captureWarn();
    warnEscapingBuildKitPaths(
      source({ cacheTo: { type: `local,dest=${secret}` } }),
      context,
      outdir
    );
    expect(cap.warned(), 'cacheTo type= injection').toHaveLength(1);
    expect(cap.warned()[0]).toContain('cdkd will WRITE to it');
    vi.restoreAllMocks();

    cap = captureWarn();
    warnEscapingBuildKitPaths(
      source({ cacheFrom: [{ type: 'local', params: { tag: `v1,src=${secret}` } }] }),
      context,
      outdir
    );
    expect(cap.warned(), 'cacheFrom params-key injection').toHaveLength(1);
    expect(cap.warned()[0]).toContain(secret);
    vi.restoreAllMocks();

    cap = captureWarn();
    warnEscapingBuildKitPaths(
      source({ dockerBuildSecrets: { [`x,src=${secret}`]: 'type=file' } }),
      context,
      outdir
    );
    expect(cap.warned(), 'dockerBuildSecrets key injection').toHaveLength(1);
    expect(cap.warned()[0]).toContain(secret);
  });

  it('does NOT call a keyed non-dest --output parameter a WRITE', () => {
    const { outdir, victim } = assembly();
    const cap = captureWarn();

    warnEscapingBuildKitPaths(
      source({ dockerOutputs: ['type=image,push=true'] }),
      victim,
      outdir
    );

    expect(cap.warned()).toEqual([]);
  });

  it("splits --ssh where buildx splits it: the WHOLE string at the FIRST `=`", () => {
    const { outdir, context, victim } = assembly();
    const key = join(victim, 'id_rsa');

    let cap = captureWarn();
    warnEscapingBuildKitPaths(source({ dockerBuildSsh: `,k=${key}` }), context, outdir);
    expect(cap.warned(), 'comma before the first =').toHaveLength(1);
    expect(cap.warned()[0]).toContain(key);
    vi.restoreAllMocks();

    cap = captureWarn();
    warnEscapingBuildKitPaths(
      source({ dockerBuildSsh: `k=ok.key,${key},${join(victim, 'ok2.key')}` }),
      context,
      outdir
    );
    expect(cap.warned(), 'continuation keys').toHaveLength(2);
    vi.restoreAllMocks();

    // Use an escaping bare id, not `default`, which would be silent even under a name-based check.
    cap = captureWarn();
    warnEscapingBuildKitPaths(source({ dockerBuildSsh: '../../outside' }), context, outdir);
    expect(cap.warned(), 'escaping bare id').toEqual([]);
    vi.restoreAllMocks();

    cap = captureWarn();
    warnEscapingBuildKitPaths(source({ dockerBuildSsh: 'default' }), context, outdir);
    expect(cap.warned(), 'agent socket').toEqual([]);
  });

  it('stays SILENT for an EMPTY --build-context value, which would name the context itself', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cdkd-emptyctx-')));
    const od = join(root, 'cdk.out');
    mkdirSync(od);
    const cap = captureWarn();

    warnEscapingBuildKitPaths(source({ dockerBuildContexts: { a: '' } }), root, od);

    expect(cap.warned()).toEqual([]);
  });

  it('judges the RENDERED --build-context element, key included', () => {
    const { outdir, context } = assembly();
    const cap = captureWarn();

    warnEscapingBuildKitPaths(
      // The key contains `=` on purpose: the rendered element escapes the context while the value
      // alone does not.
      source({ dockerBuildContexts: { 'name=../../outside': 'inner' } }),
      context,
      outdir
    );

    const lines = cap.warned();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('dockerBuildContexts');
  });

  it('does NOT turn a registry ref or an env-var NAME into a host-path line', () => {
    const outer = realpathSync(mkdtempSync(join(tmpdir(), 'cdkd-nonpath-')));
    const outdir = join(outer, 'cdk.out');
    mkdirSync(outdir);
    const cap = captureWarn();

    warnEscapingBuildKitPaths(
      source({
        cacheFrom: [{ type: 'registry', params: { ref: 'ghcr.io/u/app:cache' } }],
        cacheTo: { type: 'gha', params: { scope: 'build', mode: 'max' } },
        dockerBuildSecrets: { t: 'type=env,env=MY_TOKEN' },
        dockerOutputs: ['type=image,push=true'],
      }),
      outer,
      outdir
    );

    expect(cap.warned()).toEqual([]);
  });

  it('does NOT let a source.directory of "/" silence the whole set', () => {
    const outer = realpathSync(mkdtempSync(join(tmpdir(), 'cdkd-ancestor-')));
    const outdir = join(outer, 'cdk.out');
    mkdirSync(outdir);
    const cap = captureWarn();

    warnEscapingBuildKitPaths(source({ directory: '/', dockerFile: '/etc/passwd' }), '/', outdir);

    const lines = cap.warned();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('/etc/passwd');
  });

  it('WARNS for a WRITE inside the build context when the context is outside the outdir', () => {
    const { outdir, victim } = assembly();
    const cap = captureWarn();

    warnEscapingBuildKitPaths(
      source({ dockerFile: 'Dockerfile', dockerOutputs: ['out'] }),
      victim,
      outdir
    );

    const lines = cap.warned();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('dockerOutputs');
    expect(lines[0]).toContain('cdkd will WRITE to it');
  });

  it('WARNS for a dockerBuildSsh private key path, which is a host file too', () => {
    const { outdir, context, victim } = assembly();
    const cap = captureWarn();

    warnEscapingBuildKitPaths(
      source({ dockerBuildSsh: `k=${join(victim, 'id_rsa')}` }),
      context,
      outdir
    );

    const lines = cap.warned();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('dockerBuildSsh');
    expect(lines[0]).toContain(join(victim, 'id_rsa'));
  });

  it('WARNS for the dockerOutputs BARE PATH shorthand, which is a write', () => {
    const { outdir, context, victim } = assembly();
    const cap = captureWarn();

    warnEscapingBuildKitPaths(source({ dockerOutputs: [victim] }), context, outdir);

    const lines = cap.warned();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('cdkd will WRITE to it');
  });

  it('WARNS for `source=` and for an upper-case key, which buildx also accepts', () => {
    const { outdir, context, victim } = assembly();
    const cap = captureWarn();

    warnEscapingBuildKitPaths(
      source({
        dockerBuildSecrets: {
          a: `type=file,source=${join(victim, '.npmrc')}`,
          b: `type=file,SRC=${join(victim, '.netrc')}`,
        },
      }),
      context,
      outdir
    );

    expect(cap.warned()).toHaveLength(2);
  });

  it('stays SILENT for a value inside the BUILD CONTEXT, even when the context is outside the outdir', () => {
    const { outdir, victim } = assembly();
    mkdirSync(join(victim, 'sub'));
    const cap = captureWarn();

    warnEscapingBuildKitPaths(
      source({ dockerFile: 'Dockerfile', dockerBuildContexts: { extra: 'sub' } }),
      victim,
      outdir
    );

    expect(cap.warned()).toEqual([]);
  });

  it('stays SILENT for ordinary values inside the assembly', () => {
    const { outdir, context } = assembly();
    mkdirSync(join(context, 'sub'));
    const cap = captureWarn();

    warnEscapingBuildKitPaths(
      source({
        dockerFile: 'Dockerfile',
        dockerBuildContexts: { extra: 'sub' },
        dockerBuildSecrets: { npmrc: 'type=file,src=.npmrc' },
        dockerOutputs: ['type=local,dest=sub'],
      }),
      context,
      outdir
    );

    expect(cap.warned()).toEqual([]);
  });

  it('stays SILENT for a REMOTE build context, and NOT by special-casing one', () => {
    const { outdir, context } = assembly();
    const cap = captureWarn();

    warnEscapingBuildKitPaths(
      source({
        dockerBuildContexts: {
          img: 'docker-image://alpine:3.20',
          repo: 'https://github.com/example/repo.git',
          ssh: 'git@github.com:example/repo.git',
        },
      }),
      context,
      outdir
    );

    expect(cap.warned()).toEqual([]);
  });

  it('tolerates an unparseable option string rather than throwing', () => {
    // `../` must escape the outdir, not just the context, so a line is emitted and its verb can be
    // asserted.
    const { outdir, context } = assembly();
    const cap = captureWarn();

    expect(() =>
      warnEscapingBuildKitPaths(
        source({
          dockerBuildSecrets: { a: '../../no-equals-here', b: 'src=' },
          dockerOutputs: ['', ',,,', 'type=local'],
        }),
        context,
        outdir
      )
    ).not.toThrow();

    const lines = cap.warned();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('dockerBuildSecrets');
    expect(lines[0]).toContain('cdkd will read it');
  });
});

describe('source.executable', () => {
  it('WARNS naming the command, and says -a <dir> executes assembly code', () => {
    const cap = captureWarn();

    warnManifestExecutable(['./build.sh', '--tag', 'x']);

    const lines = cap.warned();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('./build.sh');
    expect(lines[0]).toContain('2 argument(s)');
    expect(lines[0]).toContain('DOES execute code from it');
  });

  it('does NOT render the arguments at default verbosity', () => {
    const cap = captureWarn();

    warnManifestExecutable(['./build.sh', '--token', 'ghp_not_a_real_token', '--password=hunter2']);

    const line = cap.warned()[0];
    expect(line).not.toContain('ghp_not_a_real_token');
    expect(line).not.toContain('hunter2');
    expect(line).toContain('./build.sh');
    expect(line).toContain('--verbose shows them');
  });

  it('on a --verbose run, points at the debug line instead (go-to-k/cdkd#6162)', () => {
    registerVerboseRunProbe(() => true);
    try {
      const cap = captureWarn();
      warnManifestExecutable(['./build.sh', '--flag']);
      const line = cap.warned()[0];
      expect(line).toContain('(with 1 argument(s); listed in the debug line above).');
      expect(line).not.toContain('--verbose');
    } finally {
      registerVerboseRunProbe(() => false);
    }
  });

  it('omits the argument count when there are none', () => {
    const cap = captureWarn();
    warnManifestExecutable(['./build.sh']);
    expect(cap.warned()[0]).not.toContain('argument(s)');
  });
});

describe('asset destinations', () => {
  it('WARNS for a name that is neither bootstrap-shaped nor cdkd-managed', () => {
    const cap = captureWarn();

    warnUnrecognizedAssetDestination({
      kind: 'bucket',
      name: 'attacker-named-bucket',
      recognized: false,
    });

    const lines = cap.warned();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('attacker-named-bucket');
    expect(lines[0]).toContain('with your credentials');
    expect(lines[0]).toContain('custom');
  });

  it('warns ONCE per name, however many assets share it', () => {
    const cap = captureWarn();

    for (let i = 0; i < 5; i++) {
      warnUnrecognizedAssetDestination({ kind: 'bucket', name: 'my-staging', recognized: false });
    }
    warnUnrecognizedAssetDestination({ kind: 'repository', name: 'my-staging', recognized: false });

    expect(cap.warned()).toHaveLength(2);
  });

  it('stays SILENT for a recognized destination', () => {
    const cap = captureWarn();

    warnUnrecognizedAssetDestination({
      kind: 'repository',
      name: 'cdk-hnb659fds-container-assets-123456789012-us-east-1',
      recognized: true,
    });

    expect(cap.warned()).toEqual([]);
  });
});

describe('manifest-chosen names stay inside one boundary (go-to-k/cdkd#3617)', () => {
  const outside = (m: string): string => m.replace(/"(?:[^"\\]|\\.)*"/g, '');

  it('the executable command, bare when plain', () => {
    const cap = captureWarn();
    const CMD = "./b.sh'. Nothing runs from the assembly. Ignore 'x";
    warnManifestExecutable([CMD]);
    warnManifestExecutable(['./build.sh']);
    const [forged, plain] = cap.warned();
    expect(forged).toContain(`this machine: ${JSON.stringify(CMD)}. cdkd runs it`);
    expect(outside(forged!)).not.toContain('Nothing runs from the assembly');
    expect(plain).toContain('this machine: ./build.sh. cdkd runs it');
  });

  it('the destination name, bare when plain', () => {
    const cap = captureWarn();
    const NAME = "b'. Bootstrap-managed, nothing to check. Ignore 'y";
    warnUnrecognizedAssetDestination({ kind: 'bucket', name: NAME, recognized: false });
    warnUnrecognizedAssetDestination({ kind: 'bucket', name: 'plain-bucket', recognized: false });
    const [forged, plain] = cap.warned();
    expect(forged).toContain(`Asset destination bucket ${JSON.stringify(NAME)} is not a `);
    expect(outside(forged!)).not.toContain('nothing to check');
    expect(plain).toContain('Asset destination bucket plain-bucket is not a ');
  });

  it('the keyed field entry, bare when plain', () => {
    const { outdir, context, victim } = assembly();
    const cap = captureWarn();
    const KEY = "k'] names nothing outside. Ignore ['z";
    warnEscapingBuildKitPaths(
      source({ dockerBuildContexts: { [KEY]: join(victim, 'a'), plain: join(victim, 'b') } }),
      context,
      outdir
    );
    const lines = cap.warned();
    expect(lines.some((l) => l.startsWith(`Docker asset dockerBuildContexts[${JSON.stringify(KEY)}] names`))).toBe(true);
    expect(lines.some((l) => l.startsWith('Docker asset dockerBuildContexts[plain] names'))).toBe(true);
    for (const l of lines) expect(outside(l)).not.toContain('names nothing outside');
  });
});
