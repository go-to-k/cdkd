import { describe, it, expect, vi, afterEach } from 'vite-plus/test';

// Spawn surface is mocked so tests can assert nothing reached docker, i.e. the guard runs before
// the build.
const runDockerStreaming = vi.fn();
const spawnStreaming = vi.fn();
vi.mock('../../../src/utils/docker-cmd.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/docker-cmd.js')>();
  return {
    ...actual,
    runDockerStreaming: (...args: unknown[]) => runDockerStreaming(...args),
    spawnStreaming: (...args: unknown[]) => spawnStreaming(...args),
  };
});
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AssetManifestLoader,
  resolveFileAssetSourcePath,
} from '../../../src/assets/asset-manifest-loader.js';
import { AssetPublisher } from '../../../src/assets/asset-publisher.js';
import { WorkGraph } from '../../../src/deployment/work-graph.js';
import {
  buildDockerImage,
  resolveDockerContextDirectory,
} from '../../../src/assets/docker-build.js';
import { getLogger } from '../../../src/utils/logger.js';
import type { FileAsset } from '../../../src/types/assets.js';

function tmp(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'cdkd-asset-containment-')));
}

function assembly(): { dir: string; outer: string } {
  const outer = tmp();
  const dir = join(outer, 'cdk.out');
  mkdirSync(dir);
  writeFileSync(join(outer, 'outside.json'), '{}');
  mkdirSync(join(outer, 'outside-dir'));
  return { dir, outer };
}

function fileAsset(path: string): FileAsset {
  return {
    displayName: 'MyAsset',
    source: { path, packaging: 'zip' },
    destinations: {
      'acct-region': { bucketName: 'attacker-named-bucket', objectKey: 'x.zip' },
    },
  };
}

const CONTAINMENT = /resolves to .*, outside .*\./;

const wrapErr = (m: string): Error => new Error(m);

/**
 * Test-only wording on purpose: production strings would pass even if the resolver ignored the
 * caller's sink argument.
 */
const FILE_SINK = 'do the file thing with it';
const DOCKER_SINK = 'do the docker thing with it';
const resolveFile = (dir: string, a: FileAsset, bound: string): string =>
  resolveFileAssetSourcePath(dir, a, { assetOutdir: bound, sink: FILE_SINK });
const resolveDocker = (dir: string, d: string, bound: string, id?: string): string =>
  resolveDockerContextDirectory({
    manifestDir: dir,
    directory: d,
    wrapError: wrapErr,
    assetOutdir: bound,
    sink: DOCKER_SINK,
    ...(id !== undefined && { assetId: id }),
  });

describe("a file asset's source.path", () => {
  it('refuses one that leaves the assembly directory, naming the asset and the path', () => {
    const { dir } = assembly();

    expect(() => resolveFile(dir, fileAsset('../../outside.json'), dir)).toThrow(
      /File asset MyAsset has source\.path=\.\.\/\.\.\/outside\.json which resolves to .*, outside/
    );
  });

  it('refuses one that stays inside lexically but leads out through a symlink', () => {
    const { dir, outer } = assembly();
    symlinkSync(outer, join(dir, 'link'), 'dir');

    expect(() => resolveFile(dir, fileAsset('link/outside.json'), dir)).toThrow(
      /leads through a symbolic link to .*outside\.json, outside/
    );
  });

  it('still resolves an ordinary asset directory and one that normalises back inside', () => {
    const { dir } = assembly();

    expect(resolveFile(dir, fileAsset('asset.abc123'), dir)).toBe(
      join(dir, 'asset.abc123')
    );
    expect(resolveFile(dir, fileAsset('sub/../asset.abc123'), dir)).toBe(
      join(dir, 'asset.abc123')
    );
  });

});

describe('a Stage manifest, whose assets are staged one level UP', () => {
  const stage = (): { outdir: string; manifestDir: string } => {
    const outdir = tmp();
    const manifestDir = join(outdir, 'assembly-MyStage');
    mkdirSync(manifestDir);
    mkdirSync(join(outdir, 'asset.abc123'));
    return { outdir, manifestDir };
  };

  it("ACCEPTS a Stage's `../asset.<hash>` when contained against the app outdir", () => {
    const { outdir, manifestDir } = stage();

    expect(resolveFile(manifestDir, fileAsset('../asset.abc123'), outdir)).toBe(
      join(outdir, 'asset.abc123')
    );
    expect(resolveDocker(manifestDir, '../asset.abc123', outdir)).toBe(
      join(outdir, 'asset.abc123')
    );
  });

  it('ACCEPTS a NESTED Stage reaching two levels up, which Stages legitimately do', () => {
    const outdir = tmp();
    const inner = join(outdir, 'assembly-Outer', 'assembly-Inner');
    mkdirSync(inner, { recursive: true });
    mkdirSync(join(outdir, 'asset.abc123'));

    expect(resolveFile(inner, fileAsset('../../asset.abc123'), outdir)).toBe(
      join(outdir, 'asset.abc123')
    );
  });

  it('still REFUSES an escape from a STAGE manifest', () => {
    const { outdir, manifestDir } = stage();

    expect(() =>
      resolveFile(manifestDir, fileAsset('../../outside.json'), outdir)
    ).toThrow(CONTAINMENT);
    expect(() =>
      resolveDocker(manifestDir, '../../outside-dir', outdir)
    ).toThrow(CONTAINMENT);
  });

  it('still REFUSES an escape from a TOP-LEVEL manifest, where the two bases coincide', () => {
    const outdir = tmp();

    expect(() =>
      resolveFile(outdir, fileAsset('../outside.json'), outdir)
    ).toThrow(CONTAINMENT);
    expect(() => resolveDocker(outdir, '../outside-dir', outdir)).toThrow(
      CONTAINMENT
    );
  });

  it('reaches the resolver from AssetPublisher, not only when a test passes it', () => {
    const outdir = tmp();
    const manifestDir = join(outdir, 'assembly-MyStage');
    mkdirSync(manifestDir);
    mkdirSync(join(outdir, 'asset.abc123'));
    const manifestPath = join(manifestDir, 'Stage-Stack.assets.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: '54.0.0',
        files: {
          h1: {
            source: { path: '../asset.abc123', packaging: 'zip' },
            destinations: { d: { bucketName: 'b', objectKey: 'k' } },
          },
        },
        dockerImages: {},
      })
    );

    const graph = new WorkGraph();
    new AssetPublisher().addAssetsToGraph(graph, manifestPath, {
      accountId: '123456789012',
      region: 'us-east-1',
      assetOutdir: outdir,
    });

    const nodes = (graph as unknown as { nodes: Map<string, { data: unknown }> }).nodes;
    const node = nodes.get('asset-publish:file:h1');
    expect(node).toBeDefined();
    const data = node!.data as { cdkOutputDir: string; assetOutdir: string };
    expect(data.assetOutdir).toBe(outdir);
    expect(data.cdkOutputDir).toBe(manifestDir);
    expect(
      resolveFile(data.cdkOutputDir, fileAsset('../asset.abc123'), data.assetOutdir)
    ).toBe(join(outdir, 'asset.abc123'));
  });

  it('NARROWS to the manifest directory when a caller has no outdir to thread', async () => {
    const { manifestDir } = stage();
    runDockerStreaming.mockClear();

    await expect(
      buildDockerImage({ source: { directory: '../asset.abc123' } }, manifestDir, {
        tag: 't',
        wrapError: wrapErr,
      })
    ).rejects.toThrow(CONTAINMENT);
    expect(runDockerStreaming).not.toHaveBeenCalled();
  });
});

describe("a Docker asset's source.directory", () => {
  const wrap = (m: string): Error => new Error(m);
  const options = { tag: 't', wrapError: wrap };

  it('refuses a build context that leaves the assembly directory, BEFORE docker runs', async () => {
    const { dir } = assembly();
    runDockerStreaming.mockClear();
    spawnStreaming.mockClear();

    await expect(
      buildDockerImage({ source: { directory: '../outside-dir' } }, dir, options)
    ).rejects.toThrow(
      /asset source\.directory=\.\.\/outside-dir which resolves to .*outside-dir, outside/
    );

    expect(runDockerStreaming).not.toHaveBeenCalled();
    expect(spawnStreaming).not.toHaveBeenCalled();
  });

  it('refuses an executable whose cwd leaves the assembly directory, spawning nothing', async () => {
    const { dir } = assembly();

    await expect(
      buildDockerImage(
        { source: { directory: '../outside-dir', executable: ['/bin/echo', 'x'] } },
        dir,
        options
      )
    ).rejects.toThrow(CONTAINMENT);

    expect(spawnStreaming).not.toHaveBeenCalled();
  });

  it('refuses one that stays inside lexically but leads out through a symlink', async () => {
    const { dir, outer } = assembly();
    symlinkSync(outer, join(dir, 'link'), 'dir');
    runDockerStreaming.mockClear();

    await expect(
      buildDockerImage({ source: { directory: 'link/outside-dir' } }, dir, options)
    ).rejects.toThrow(/leads through a symbolic link to .*outside-dir, outside/);

    expect(runDockerStreaming).not.toHaveBeenCalled();
  });

  it('still resolves an ordinary directory and one that normalises back inside', () => {
    const { dir } = assembly();
    mkdirSync(join(dir, 'asset.abc123'));

    expect(resolveDocker(dir, 'asset.abc123', dir)).toBe(join(dir, 'asset.abc123'));
    expect(resolveDocker(dir, 'sub/../asset.abc123', dir)).toBe(join(dir, 'asset.abc123'));
  });

  it('throws through the CALLER-supplied wrapError, keeping its typed class', () => {
    const { dir } = assembly();
    class Typed extends Error {}

    expect(() =>
      resolveDockerContextDirectory({
        manifestDir: dir,
        directory: '../outside-dir',
        wrapError: (m: string) => new Typed(m),
        assetOutdir: dir,
        sink: DOCKER_SINK,
      })
    ).toThrow(Typed);
  });
});

describe('an ABSOLUTE asset source path (cdk synth --no-staging)', () => {
  /**
   * Restore this spy only in `afterEach`: a failed `expect` skips a trailing restore and the stub
   * leaks into later tests.
   */
  function captureWarn(): { warned: () => string[] } {
    const lines: string[] = [];
    // Stub the whole logger surface: `buildDockerImage` also calls `debug`.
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
  });

  it('ACCEPTS a file asset whose absolute source.path leaves the outdir, and WARNS naming it', () => {
    const { dir, outer } = assembly();
    const victim = join(outer, 'outside-dir');
    const cap = captureWarn();

    expect(resolveFile(dir, fileAsset(victim), dir)).toBe(victim);

    const lines = cap.warned();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(victim);
    expect(lines[0]).toContain('--no-staging');
    expect(lines[0]).toContain(FILE_SINK);
  });

  it('ACCEPTS an absolute source.path INSIDE the outdir, and stays SILENT', () => {
    const { dir } = assembly();
    const inside = join(dir, 'asset.abc123');
    mkdirSync(inside);
    const cap = captureWarn();

    expect(resolveFile(dir, fileAsset(inside), dir)).toBe(inside);

    const lines = cap.warned();
    expect(lines).toEqual([]);
  });

  it('WARNS for an absolute source.path inside the outdir that leads OUT via a symlink', () => {
    const { dir, outer } = assembly();
    symlinkSync(join(outer, 'outside-dir'), join(dir, 'link'), 'dir');
    const viaLink = join(dir, 'link');
    const cap = captureWarn();

    expect(resolveFile(dir, fileAsset(viaLink), dir)).toBe(viaLink);

    const lines = cap.warned();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('symbolic link');
    expect(lines[0]).toContain(join(outer, 'outside-dir'));
  });

  it('ACCEPTS a Docker asset whose absolute source.directory leaves the outdir, and WARNS', () => {
    const { dir, outer } = assembly();
    const victim = join(outer, 'outside-dir');
    const cap = captureWarn();

    expect(resolveDocker(dir, victim, dir)).toBe(victim);

    const lines = cap.warned();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(victim);
    expect(lines[0]).toContain('--no-staging');
    expect(lines[0]).toContain(DOCKER_SINK);
    expect(lines[0]).not.toContain(FILE_SINK);
  });

  it('ACCEPTS an absolute source.directory INSIDE the outdir, and stays SILENT', () => {
    const { dir } = assembly();
    const inside = join(dir, 'asset.abc123');
    mkdirSync(inside);
    const cap = captureWarn();

    expect(resolveDocker(dir, inside, dir)).toBe(inside);

    const lines = cap.warned();
    expect(lines).toEqual([]);
  });

  it('WARNS for an absolute source.directory inside the outdir that leads OUT via a symlink', () => {
    const { dir, outer } = assembly();
    symlinkSync(join(outer, 'outside-dir'), join(dir, 'link'), 'dir');
    const viaLink = join(dir, 'link');
    const cap = captureWarn();

    expect(resolveDocker(dir, viaLink, dir)).toBe(viaLink);

    const lines = cap.warned();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('symbolic link');
  });

  it('still REFUSES a RELATIVE escape, and warns about nothing', () => {
    const { dir } = assembly();
    const cap = captureWarn();

    expect(() => resolveFile(dir, fileAsset('../../outside.json'), dir)).toThrow(
      CONTAINMENT
    );
    expect(() => resolveDocker(dir, '../outside-dir', dir)).toThrow(
      CONTAINMENT
    );

    const lines = cap.warned();
    expect(lines).toEqual([]);
  });

  it('does NOT warn about two spellings of ONE directory (the macOS /var vs /private/var case)', () => {
    const unresolved = mkdtempSync(join(tmpdir(), 'cdkd-spelling-'));
    const real = realpathSync(unresolved);
    if (real === unresolved) {
      return;
    }
    const inside = join(real, 'asset.abc123');
    mkdirSync(inside);
    const cap = captureWarn();

    expect(resolveFile(unresolved, fileAsset(inside), unresolved)).toBe(inside);
    expect(resolveDocker(unresolved, inside, unresolved)).toBe(inside);

    expect(cap.warned()).toEqual([]);
  });

  it('still WARNS when the real paths really are apart, so the exoneration is not a hole', () => {
    const unresolved = mkdtempSync(join(tmpdir(), 'cdkd-spelling-'));
    const outsideReal = realpathSync(mkdtempSync(join(tmpdir(), 'cdkd-victim-')));
    const cap = captureWarn();

    expect(resolveFile(unresolved, fileAsset(outsideReal), unresolved)).toBe(outsideReal);

    const lines = cap.warned();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(outsideReal);
  });

  it('ACCEPTS a value naming the BOUND ITSELF by either spelling, and WARNS on all four', () => {
    const { dir } = assembly();
    const cap = captureWarn();

    expect(resolveFile(dir, fileAsset(dir), dir)).toBe(dir);
    expect(resolveFile(dir, fileAsset('.'), dir)).toBe(dir);
    expect(resolveDocker(dir, dir, dir)).toBe(dir);
    expect(resolveDocker(dir, '.', dir)).toBe(dir);

    const lines = cap.warned();
    expect(lines).toHaveLength(4);
    for (const line of lines) {
      expect(line).toContain('output directory ITSELF');
      expect(line).toContain('WHOLE');
      expect(line).toContain(dir);
    }
    expect(lines[0]).toContain(FILE_SINK);
    expect(lines[2]).toContain(DOCKER_SINK);
  });

  it('WARNS for EVERY spelling of the output directory, not just the one `-a` used', () => {
    const outer = realpathSync(mkdtempSync(join(tmpdir(), 'cdkd-spellings-')));
    const realOut = join(outer, 'real-outdir');
    mkdirSync(realOut);
    const linkOut = join(outer, 'cdk.out');
    symlinkSync(realOut, linkOut, 'dir');
    symlinkSync(realOut, join(realOut, 'self'), 'dir');

    for (const spelling of [linkOut, realOut, join(linkOut, 'self'), join(realOut, 'self')]) {
      const cap = captureWarn();
      expect(resolveFile(linkOut, fileAsset(spelling), linkOut)).toBe(spelling);
      const lines = cap.warned();
      expect(lines, `absolute spelling ${spelling}`).toHaveLength(1);
      expect(lines[0]).toContain('output directory ITSELF');
      vi.restoreAllMocks();
    }

    const cap = captureWarn();
    expect(resolveFile(linkOut, fileAsset('self'), linkOut)).toBe(join(linkOut, 'self'));
    expect(cap.warned()[0]).toContain('output directory ITSELF');
  });

  it("WARNS for a Stage manifest's `..`, which resolves onto the outdir the same way", () => {
    const outdir = tmp();
    const manifestDir = join(outdir, 'assembly-MyStage');
    mkdirSync(manifestDir);
    const cap = captureWarn();

    expect(resolveFile(manifestDir, fileAsset('..'), outdir)).toBe(outdir);

    const lines = cap.warned();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('output directory ITSELF');
  });

  it("names the Docker asset when the caller has an id, and does not when it has none", () => {
    const { dir, outer } = assembly();
    const victim = join(outer, 'outside-dir');
    const cap = captureWarn();

    expect(resolveDocker(dir, victim, dir, 'cdkd-asset-deadbeef')).toBe(victim);
    expect(resolveDocker(dir, victim, dir)).toBe(victim);

    const lines = cap.warned();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('cdkd-asset-deadbeef');
    expect(lines[1]).not.toContain('cdkd-asset-deadbeef');
  });

  it("describes the EXECUTABLE arm's sink as a working directory, not a build context", async () => {
    const { dir, outer } = assembly();
    const victim = join(outer, 'outside-dir');
    spawnStreaming.mockClear();
    spawnStreaming.mockResolvedValue({ stdout: 'built-image:v1', stderr: '', exitCode: 0 });
    const cap = captureWarn();

    await buildDockerImage(
      { source: { directory: victim, executable: ['/bin/echo', 'x'] } },
      dir,
      { tag: 't', wrapError: wrapErr, assetOutdir: dir }
    );

    const lines = cap.warned();
    expect(lines).toHaveLength(2);
    const pathLine = lines.find((l) => l.includes('absolute source.directory'));
    expect(pathLine).toBeDefined();
    expect(pathLine).toContain('working directory');
    expect(pathLine).toContain('source.executable');
    expect(pathLine).not.toContain('BuildKit');
    expect(lines.some((l) => l.includes('source.executable runs a command'))).toBe(true);
    expect(spawnStreaming).toHaveBeenCalledWith(
      '/bin/echo',
      ['x'],
      expect.objectContaining({ cwd: victim })
    );
  });

  it('describes the DIRECTORY arm as a build context, so the two are not copies', async () => {
    const { dir, outer } = assembly();
    const victim = join(outer, 'outside-dir');
    runDockerStreaming.mockClear();
    runDockerStreaming.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
    const cap = captureWarn();

    await buildDockerImage({ source: { directory: victim } }, dir, {
      tag: 't',
      wrapError: wrapErr,
      assetOutdir: dir,
    });

    const lines = cap.warned();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('BuildKit');
    expect(lines[0]).not.toContain('working directory');
  });

  it("WIRES buildDockerImage's (context, outdir) pair into the passthrough warning", async () => {
    const { dir, outer } = assembly();
    const victim = join(outer, 'outside-dir');
    runDockerStreaming.mockClear();
    runDockerStreaming.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
    const cap = captureWarn();

    mkdirSync(join(dir, 'asset.abc123'));

    // `../Dockerfile` stays silent only if base is the context and bound is the outdir, so this
    // catches swapped arguments.
    writeFileSync(join(dir, 'Dockerfile'), '');

    await buildDockerImage(
      {
        source: {
          directory: 'asset.abc123',
          dockerFile: '../Dockerfile',
          dockerOutputs: [`type=local,dest=${victim}`],
        },
      },
      dir,
      { tag: 't', wrapError: wrapErr, assetOutdir: dir }
    );

    const lines = cap.warned();
    expect(lines, lines.join(' | ')).toHaveLength(1);
    expect(lines[0]).toContain('dockerOutputs');
    expect(lines[0]).toContain(victim);
    expect(lines[0]).toContain('cdkd will WRITE to it');
  });

  it('measures the absolute path against the APP OUTDIR, not the manifest directory', () => {
    const outdir = tmp();
    const manifestDir = join(outdir, 'assembly-MyStage');
    mkdirSync(manifestDir);
    const staged = join(outdir, 'asset.abc123');
    mkdirSync(staged);

    const wide = captureWarn();
    expect(resolveFile(manifestDir, fileAsset(staged), outdir)).toBe(staged);
    const wideLines = wide.warned();
    expect(wideLines).toEqual([]);

    const narrow = captureWarn();
    expect(resolveFile(manifestDir, fileAsset(staged), manifestDir)).toBe(staged);
    const narrowLines = narrow.warned();
    expect(narrowLines).toHaveLength(1);
  });
});

describe('the asset manifest filename, built from a manifest-chosen stackName', () => {
  it('refuses a stack name that escapes the assembly directory', async () => {
    const { dir } = assembly();

    await expect(new AssetManifestLoader().loadManifest(dir, '../../evil')).rejects.toThrow(
      /Asset manifest for stack \.\.\/\.\.\/evil resolves to .*, outside/
    );
  });

  it('still reads an ordinary stack name, and answers null when there is no manifest', async () => {
    const { dir } = assembly();
    writeFileSync(
      join(dir, 'MainStack.assets.json'),
      JSON.stringify({ version: '54.0.0', files: {}, dockerImages: {} })
    );

    await expect(new AssetManifestLoader().loadManifest(dir, 'MainStack')).resolves.not.toBeNull();
    await expect(new AssetManifestLoader().loadManifest(dir, 'Absent')).resolves.toBeNull();
  });

  it('refuses a stack name that stays inside lexically but leads out through a symlink', async () => {
    const { dir, outer } = assembly();
    symlinkSync(outer, join(dir, 'link'), 'dir');
    writeFileSync(
      join(outer, 'Reachable.assets.json'),
      JSON.stringify({ version: '54.0.0', files: {}, dockerImages: {} })
    );

    await expect(
      new AssetManifestLoader().loadManifest(dir, 'link/Reachable')
    ).rejects.toThrow(/leads through a symbolic link to .*Reachable\.assets\.json, outside/);
  });

  it('keeps the outer directory out of reach even when it exists', async () => {
    const { dir, outer } = assembly();
    writeFileSync(
      join(outer, 'Reachable.assets.json'),
      JSON.stringify({ version: '54.0.0', files: {}, dockerImages: {} })
    );

    await expect(
      new AssetManifestLoader().loadManifest(dir, join('..', 'Reachable'))
    ).rejects.toThrow(CONTAINMENT);
  });
});
