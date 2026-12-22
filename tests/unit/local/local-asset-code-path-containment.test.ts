import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveLambdaTarget } from '../../../src/local/lambda-resolver.js';
import { resolveLambdaByLogicalId } from '../../../src/cli/commands/local-start-api.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import { getLogger } from '../../../src/utils/logger.js';

function tmp(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'cdkd-local-asset-')));
}

interface Assembly {
  outdir: string;
  manifestDir: string;
  outer: string;
  stack: StackInfo;
}

function assembly(
  assetPath: string,
  opts: { stage?: boolean; omitBound?: boolean; layer?: boolean } = {}
): Assembly {
  const outer = tmp();
  const outdir = join(outer, 'cdk.out');
  const manifestDir = opts.stage ? join(outdir, 'assembly-MyStage') : outdir;
  mkdirSync(manifestDir, { recursive: true });
  // The victim must exist, or the invoke resolver's `existsSync` error masks the containment
  // verdict.
  mkdirSync(join(outer, 'throwaway-victim'));
  mkdirSync(join(outdir, 'asset.abc123'));
  mkdirSync(join(outdir, 'nested'), { recursive: true });
  writeFileSync(join(manifestDir, 'Stk.assets.json'), JSON.stringify({ version: '54.0.0' }));

  const fn = {
    Type: 'AWS::Lambda::Function',
    Properties: {
      Runtime: 'nodejs20.x',
      Handler: 'index.handler',
      Code: {},
      ...(opts.layer ? { Layers: [{ Ref: 'Lyr' }] } : {}),
    },
    // In layer cases the function's own path must be benign and resolve from the manifest
    // directory.
    Metadata: {
      'aws:asset:path': opts.layer
        ? opts.stage
          ? '../asset.abc123'
          : 'asset.abc123'
        : assetPath,
    },
  };
  const resources: Record<string, unknown> = { Fn: fn };
  if (opts.layer) {
    resources['Lyr'] = {
      Type: 'AWS::Lambda::LayerVersion',
      Properties: {},
      Metadata: { 'aws:asset:path': assetPath },
    };
  }

  const stack = {
    stackName: 'Stk',
    displayName: 'Stk',
    artifactId: 'Stk',
    assetManifestPath: join(manifestDir, 'Stk.assets.json'),
    ...(opts.omitBound ? {} : { assetOutdir: outdir }),
    dependencyNames: [],
    template: { Resources: resources },
  } as unknown as StackInfo;

  return { outdir, manifestDir, outer, stack };
}

afterEach(() => {
  vi.restoreAllMocks();
});

const SITES = [
  {
    name: 'cdkd local invoke (lambda-resolver)',
    call: (a: Assembly): string =>
      (resolveLambdaTarget('Stk:Fn', [a.stack]) as { codePath: string }).codePath,
  },
  {
    name: 'cdkd local start-api',
    call: (a: Assembly): string =>
      (resolveLambdaByLogicalId('Fn', [a.stack]) as { codePath: string }).codePath,
  },
] as const;

for (const site of SITES) {
  describe(`aws:asset:path containment — ${site.name}`, () => {
    it('ACCEPTS an absolute value that escapes, and WARNS naming the path', () => {
      const a = assembly('/placeholder');
      const victim = join(a.outer, 'throwaway-victim');
      (
        (a.stack.template.Resources!['Fn']!.Metadata as Record<string, string>)
      )['aws:asset:path'] = victim;
      const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});

      expect(site.call(a)).toBe(victim);

      const said = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(said).toMatch(/absolute/);
      expect(said).toContain(victim);
      expect(said).toMatch(/--no-staging/);
    });

    it('ACCEPTS an absolute value INSIDE the outdir, and stays SILENT', () => {
      const a = assembly('/placeholder');
      const inside = join(a.outdir, 'asset.abc123');
      (
        (a.stack.template.Resources!['Fn']!.Metadata as Record<string, string>)
      )['aws:asset:path'] = inside;
      const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});

      expect(site.call(a)).toBe(inside);
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/aws:asset:path/);
    });

    it('WARNS for an absolute path INSIDE the outdir that leads out via a symlink', () => {
      const a = assembly('/placeholder');
      const link = join(a.outdir, 'asset.link');
      symlinkSync(join(a.outer, 'throwaway-victim'), link, 'dir');
      (
        (a.stack.template.Resources!['Fn']!.Metadata as Record<string, string>)
      )['aws:asset:path'] = link;
      const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});

      expect(site.call(a)).toBe(link);

      const said = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(said).toMatch(/through a symbolic link to/);
      expect(said).toContain(join(a.outer, 'throwaway-victim'));
    });

    it('ACCEPTS a value naming the asset outdir ITSELF, by either spelling', () => {
      const rel = assembly('.');
      expect(site.call(rel)).toBe(rel.outdir);

      const abs = assembly('/placeholder');
      (
        (abs.stack.template.Resources!['Fn']!.Metadata as Record<string, string>)
      )['aws:asset:path'] = abs.outdir;
      const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
      expect(site.call(abs)).toBe(abs.outdir);
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/aws:asset:path/);
    });

    it('ACCEPTS the outdir reached through a symlink to itself, without warning', () => {
      // The link must live inside the outdir, or the lexical check returns before the real-path
      // check runs.
      const a = assembly('/placeholder');
      const selfLink = join(a.outdir, 'self-link');
      symlinkSync(a.outdir, selfLink, 'dir');
      (
        (a.stack.template.Resources!['Fn']!.Metadata as Record<string, string>)
      )['aws:asset:path'] = selfLink;
      const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});

      expect(site.call(a)).toBe(selfLink);
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/aws:asset:path/);
    });

    it('REFUSES an escaping relative value, with the containment wording', () => {
      const a = assembly('../throwaway-victim');

      expect(() => site.call(a)).toThrow(/, outside ["/]/);
      expect(() => site.call(a)).toThrow(/hand-modified or generated by a non-CDK toolchain/);
      const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
      expect(() => site.call(a)).toThrow();
      expect(warn).not.toHaveBeenCalled();
    });

    it('REFUSES one that stays inside lexically but leads out through a symlink', () => {
      const a = assembly('link/throwaway-victim');
      symlinkSync(a.outer, join(a.manifestDir, 'link'), 'dir');

      expect(() => site.call(a)).toThrow(/leads through a symbolic link to/);
    });

    it('still ACCEPTS an ordinary sibling asset directory', () => {
      const a = assembly('asset.abc123');

      expect(site.call(a)).toBe(join(a.outdir, 'asset.abc123'));
    });

    it('still ACCEPTS one that normalises back inside', () => {
      const a = assembly('nested/../asset.abc123');

      expect(site.call(a)).toBe(join(a.outdir, 'asset.abc123'));
    });

    it("WIRING: ACCEPTS a Stage's `../asset.<hash>`, bounded by the app outdir", () => {
      const a = assembly('../asset.abc123', { stage: true });

      expect(site.call(a)).toBe(join(a.outdir, 'asset.abc123'));
    });

    it('WIRING: REFUSES `../../throwaway-victim` from that same Stage manifest', () => {
      const a = assembly('../../throwaway-victim', { stage: true });

      expect(() => site.call(a)).toThrow(/, outside ["/]/);
    });

    it("WIRING: an absolute path in the app outdir is SILENT below a Stage manifest", () => {
      const a = assembly('/placeholder', { stage: true });
      const inside = join(a.outdir, 'asset.abc123');
      (
        (a.stack.template.Resources!['Fn']!.Metadata as Record<string, string>)
      )['aws:asset:path'] = inside;
      const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});

      expect(site.call(a)).toBe(inside);
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/aws:asset:path/);
    });

    it('WIRING: with no assetManifestPath, the BASE falls back to the outdir, not the cwd', () => {
      const a = assembly('asset.abc123');
      delete (a.stack as { assetManifestPath?: string }).assetManifestPath;

      expect(site.call(a)).toBe(join(a.outdir, 'asset.abc123'));
    });

    it('WIRING: a StackInfo with no assetOutdir falls back to the manifest directory', () => {
      const a = assembly('../asset.abc123', { stage: true, omitBound: true });

      expect(() => site.call(a)).toThrow(/, outside ["/]/);
    });
  });
}

describe('aws:asset:path containment — cdkd local invoke layer assets', () => {
  const layerPath = (a: Assembly): string =>
    (resolveLambdaTarget('Stk:Fn', [a.stack]) as { layers: { assetPath: string }[] })
      .layers[0]!.assetPath;

  it('ACCEPTS an absolute layer asset path, and WARNS naming it', () => {
    const a = assembly('/placeholder', { layer: true });
    const victim = join(a.outer, 'throwaway-victim');
    (
      (a.stack.template.Resources!['Lyr']!.Metadata as Record<string, string>)
    )['aws:asset:path'] = victim;
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});

    expect(layerPath(a)).toBe(victim);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(victim);
  });

  it('REFUSES an escaping layer asset path', () => {
    const a = assembly('../throwaway-victim', { layer: true });

    expect(() => layerPath(a)).toThrow(/, outside ["/]/);
  });

  it("ACCEPTS a Stage's `../asset.<hash>` layer, bounded by the app outdir", () => {
    const a = assembly('../asset.abc123', { layer: true, stage: true });

    expect(layerPath(a)).toBe(join(a.outdir, 'asset.abc123'));
  });
});
