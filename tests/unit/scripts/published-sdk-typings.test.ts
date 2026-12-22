/**
 * Inject only the download: stubbing collectSdkInterfaces would hide an index shaped unlike the
 * checker's.
 */
import { describe, it, expect } from 'vite-plus/test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  publishedModelsDir,
  publishedSdkInterfaces,
} from '../../../scripts/published-sdk-typings.ts';
import type { CommandRunner } from '../../../scripts/published-sdk-typings.ts';

const withTempDir = <T>(fn: (dir: string) => T): T => {
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-pst-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const MODELS_IN_ARCHIVE = ['package', 'dist-types', 'models'];

const succeedingRunner = (declaration: string): { run: CommandRunner; calls: string[][] } => {
  const calls: string[][] = [];
  const run: CommandRunner = (command, args) => {
    calls.push([command, ...args]);
    if (command === 'npm') {
      const dest = args[args.indexOf('--pack-destination') + 1];
      writeFileSync(join(dest, 'aws-sdk-client-glue-9.9.9.tgz'), 'not-really-a-tarball');
      return;
    }
    if (command === 'tar') {
      const dest = args[args.indexOf('-C') + 1];
      const models = join(dest, ...MODELS_IN_ARCHIVE);
      mkdirSync(models, { recursive: true });
      writeFileSync(join(models, 'models_0.d.ts'), declaration);
      return;
    }
    throw new Error(`unexpected command ${command}`);
  };
  return { run, calls };
};

const GLUE_DECLARATION = `
export interface AuthenticationConfiguration {
  AuthenticationType?: string;
  BasicAuthenticationCredentials?: string;
}
export interface OAuth2Properties {
  OAuth2GrantType?: string;
}
`;

describe('publishedModelsDir', () => {
  it('packs without scripts, extracts only the models path, and returns it', () => {
    withTempDir((dir) => {
      const { run, calls } = succeedingRunner(GLUE_DECLARATION);
      const result = publishedModelsDir('@aws-sdk/client-glue', '9.9.9', dir, run);

      expect(result).toBe(join(dir, ...MODELS_IN_ARCHIVE));
      expect(existsSync(result!)).toBe(true);

      const [pack, extract] = calls;
      expect(pack).toEqual([
        'npm',
        'pack',
        '@aws-sdk/client-glue@9.9.9',
        '--ignore-scripts',
        '--pack-destination',
        dir,
      ]);
      expect(extract).toEqual([
        'tar',
        '-xzf',
        join(dir, 'aws-sdk-client-glue-9.9.9.tgz'),
        '-C',
        dir,
        'package/dist-types/models',
      ]);
    });
  });

  it('refuses anything that is not a first-party client at a plain version', () => {
    withTempDir((dir) => {
      // The runner must succeed: a throwing one yields undefined even with the guard deleted.
      const { run, calls } = succeedingRunner(GLUE_DECLARATION);
      for (const [client, version] of [
        ['express', '9.9.9'],
        ['@aws-sdk/client-glue-evil/../../x', '9.9.9'],
        ['@aws-sdk/CLIENT-glue', '9.9.9'],
        ['-rf', '9.9.9'],
        ['@evil/client-glue', '9.9.9'],
        ['@aws-sdk/client-glue', '--registry=http://evil'],
        ['@aws-sdk/client-glue', '-9.9.9'],
        ['@aws-sdk/client-glue', 'latest'],
      ] as const) {
        expect(
          publishedModelsDir(client, version, dir, run),
          `accepted ${client}@${version}`
        ).toBeUndefined();
      }
      expect(calls, 'a refused spec still spawned a process').toEqual([]);

      expect(publishedModelsDir('@aws-sdk/client-glue', '3.1127.0', dir, run)).toBeDefined();
      expect(calls.map((c) => c[0])).toEqual(['npm', 'tar']);
    });
  });

  it('returns undefined when the pack fails', () => {
    withTempDir((dir) => {
      const run: CommandRunner = (command) => {
        if (command === 'npm') throw new Error('E404 Not Found');
        throw new Error('tar must not run after a failed pack');
      };
      expect(publishedModelsDir('@aws-sdk/client-nope', '9.9.9', dir, run)).toBeUndefined();
    });
  });

  it('returns undefined when the pack produced no tarball', () => {
    withTempDir((dir) => {
      const run: CommandRunner = (command) => {
        if (command === 'npm') return;
        throw new Error('tar must not run with no tarball');
      };
      expect(publishedModelsDir('@aws-sdk/client-glue', '9.9.9', dir, run)).toBeUndefined();
    });
  });

  it('returns undefined when the archive has no models path', () => {
    withTempDir((dir) => {
      const run: CommandRunner = (command, args) => {
        if (command === 'npm') {
          const dest = args[args.indexOf('--pack-destination') + 1];
          writeFileSync(join(dest, 'x.tgz'), '');
          return;
        }
        throw new Error('tar: package/dist-types/models: Not found in archive');
      };
      expect(publishedModelsDir('@aws-sdk/client-glue', '9.9.9', dir, run)).toBeUndefined();
    });
  });

  it('returns undefined when tar exits 0 without creating the directory', () => {
    withTempDir((dir) => {
      const run: CommandRunner = (command, args) => {
        if (command === 'npm') {
          const dest = args[args.indexOf('--pack-destination') + 1];
          writeFileSync(join(dest, 'x.tgz'), '');
        }
      };
      expect(publishedModelsDir('@aws-sdk/client-glue', '9.9.9', dir, run)).toBeUndefined();
    });
  });
});

describe('publishedSdkInterfaces', () => {
  it('builds the checker’s own interface index from the unpacked typings', () => {
    const { run } = succeedingRunner(GLUE_DECLARATION);
    const interfaces = publishedSdkInterfaces('@aws-sdk/client-glue', '9.9.9', (c, v, workDir) =>
      publishedModelsDir(c, v, workDir, run)
    );

    expect(interfaces?.get('AuthenticationConfiguration')?.has('BasicAuthenticationCredentials')).toBe(
      true
    );
    expect(interfaces?.get('AuthenticationConfiguration')?.has('CustomAuthenticationCredentials')).toBe(
      false
    );
    expect(interfaces?.get('OAuth2Properties')?.has('BasicAuthenticationCredentials')).toBe(false);
  });

  it('returns undefined when the typings could not be materialized', () => {
    expect(publishedSdkInterfaces('@aws-sdk/client-glue', '9.9.9', () => undefined)).toBeUndefined();
  });

  it('returns undefined rather than throwing when materialization throws', () => {
    expect(
      publishedSdkInterfaces('@aws-sdk/client-glue', '9.9.9', () => {
        throw new Error('network is unreachable');
      })
    ).toBeUndefined();
  });

  it('still returns an index when the work directory cannot be removed', () => {
    // Inject the remove failure: rmSync with force does not throw on a missing path.
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-pst-locked-'));
    let leaked: string | undefined;
    try {
      const models = join(dir, ...MODELS_IN_ARCHIVE);
      mkdirSync(models, { recursive: true });
      writeFileSync(join(models, 'models_0.d.ts'), GLUE_DECLARATION);
      let attempted = 0;
      const interfaces = publishedSdkInterfaces(
        '@aws-sdk/client-glue',
        '9.9.9',
        () => models,
        (workDir) => {
          attempted += 1;
          leaked = workDir;
          const err: NodeJS.ErrnoException = new Error('EPERM: operation not permitted');
          err.code = 'EPERM';
          throw err;
        }
      );
      expect(attempted, 'the cleanup was never attempted, so the swallow is unproven').toBe(1);
      expect(interfaces?.get('AuthenticationConfiguration')?.has('BasicAuthenticationCredentials')).toBe(
        true
      );
    } finally {
      if (leaked !== undefined) rmSync(leaked, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('removes its work directory on both the success and the failure path', () => {
    const seen: string[] = [];

    publishedSdkInterfaces('@aws-sdk/client-glue', '9.9.9', (c, v, workDir) => {
      seen.push(workDir);
      const models = join(workDir, ...MODELS_IN_ARCHIVE);
      mkdirSync(models, { recursive: true });
      writeFileSync(join(models, 'models_0.d.ts'), GLUE_DECLARATION);
      return models;
    });
    publishedSdkInterfaces('@aws-sdk/client-glue', '9.9.9', (c, v, workDir) => {
      seen.push(workDir);
      throw new Error('boom');
    });

    // Don't scan the temp root by prefix: concurrent runs on the same machine share it.
    expect(new Set(seen).size).toBe(2);
    for (const dir of seen) expect(existsSync(dir)).toBe(false);
  });
});
