/**
 * Re-asks the checker's interface-member question at the published SDK; a name merely existing is
 * not enough. Every failure returns undefined.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { collectSdkInterfaces } from './gen-nested-key-coverage.ts';
import type { SdkMemberType } from './gen-nested-key-coverage.ts';

export type CommandRunner = (command: string, args: readonly string[]) => void;

const defaultRun: CommandRunner = (command, args) => {
  execFileSync(command, [...args], {
    timeout: 120_000,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
};

/**
 * The tarball is found by listing workDir, not by predicting npm's filename; the caller must pass
 * a fresh empty directory.
 */
export function publishedModelsDir(
  client: string,
  version: string,
  workDir: string,
  run: CommandRunner = defaultRun
): string | undefined {
  // Security: these anchors limit the fetch to first-party @aws-sdk clients and keep either
  // operand from being read as an npm flag.
  if (!/^@aws-sdk\/client-[a-z0-9-]+$/.test(client)) return undefined;
  if (!/^\d+\.\d+\.\d+[\w.+-]*$/.test(version)) return undefined;

  try {
    run('npm', ['pack', `${client}@${version}`, '--ignore-scripts', '--pack-destination', workDir]);
  } catch {
    return undefined;
  }

  let tarball: string | undefined;
  try {
    tarball = readdirSync(workDir).find((f) => f.endsWith('.tgz'));
  } catch {
    return undefined;
  }
  if (tarball === undefined) return undefined;

  const modelsInArchive = 'package/dist-types/models';
  try {
    run('tar', ['-xzf', join(workDir, tarball), '-C', workDir, modelsInArchive]);
  } catch {
    return undefined;
  }

  // tar can exit 0 having only warned, and a missing directory would make collectSdkInterfaces
  // throw.
  const modelsDir = join(workDir, ...modelsInArchive.split('/'));
  return existsSync(modelsDir) ? modelsDir : undefined;
}

export function publishedSdkInterfaces(
  client: string,
  version: string,
  materialize: (
    client: string,
    version: string,
    workDir: string
  ) => string | undefined = publishedModelsDir,
  remove: (dir: string) => void = (dir) => rmSync(dir, { recursive: true, force: true })
): Map<string, Map<string, SdkMemberType>> | undefined {
  let workDir: string | undefined;
  try {
    workDir = mkdtempSync(join(tmpdir(), 'cdkd-published-sdk-'));
  } catch {
    return undefined;
  }
  try {
    const modelsDir = materialize(client, version, workDir);
    if (modelsDir === undefined) return undefined;
    return collectSdkInterfaces(modelsDir);
  } catch {
    return undefined;
  } finally {
    // A throw from finally would escape the degrade-to-undefined contract and abort the report.
    try {
      remove(workDir);
    } catch {
      /** the OS will reclaim it; losing the report would not be reclaimed */
    }
  }
}
