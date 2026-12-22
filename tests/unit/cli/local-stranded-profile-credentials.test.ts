import { describe, expect, it } from 'vite-plus/test';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';

import { strandedProfileCredentialsNotice } from '../../../src/cli/commands/local-profile-credentials-file.js';
import { forceExitShutdownWarning } from '../../../src/cli/commands/local-start-api.js';

const COMMANDS_DIR = fileURLToPath(new URL('../../../src/cli/commands/', import.meta.url));

/** A split command keeps its handler under `<stem>/`, so both must be read. */
function fileAt(name: string): string {
  const dir = path.join(COMMANDS_DIR, name.replace(/\.ts$/, ''));
  const members =
    existsSync(dir) && statSync(dir).isDirectory()
      ? readdirSync(dir, { recursive: true, encoding: 'utf8' })
          .filter((member) => member.endsWith('.ts'))
          .map((member) => member.split('\\').join('/'))
          .sort()
          .map((member) => path.join(dir, member))
      : [];
  return [path.join(COMMANDS_DIR, name), ...members]
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
}

describe('strandedProfileCredentialsNotice (go-to-k/cdkd#3410)', () => {
  it('names the path and says what to do with it', () => {
    const notice = strandedProfileCredentialsNotice(
      '/tmp/cdkd-profile-creds-abc123/credentials'
    );

    expect(notice).toBeDefined();
    expect(notice).toContain('/tmp/cdkd-profile-creds-abc123/credentials');
    expect(notice).toContain('delete');
    expect(notice).toContain('credentials file');
  });

  it('returns undefined when there is no path', () => {
    expect(strandedProfileCredentialsNotice(undefined)).toBeUndefined();
  });

  it('renders the path through displayIdent, so a hostile one cannot redraw the line', () => {
    const ESC = String.fromCharCode(0x1b);
    const notice = strandedProfileCredentialsNotice(`/tmp/x${ESC}[2K\rEvil/credentials`);

    expect(notice).toBeDefined();
    expect(notice, 'a raw ESC reached the message').not.toContain(ESC);
    expect(notice, 'a raw CR reached the message').not.toContain('\r');
    expect(notice).toContain('Evil');
  });

  it('is the IDENTITY on a real tmpdir path, so no operator has to un-quote one', () => {
    const real = '/var/folders/9z/T/cdkd-profile-creds-Ab12Cd/credentials';
    const notice = strandedProfileCredentialsNotice(real);

    expect(notice).toContain(` ${real} `);
    expect(notice).not.toContain(`"${real}"`);
  });
});

describe('forceExitShutdownWarning — the start-api arm, made testable (go-to-k/cdkd#3435)', () => {
  it('names the containers AND the credentials file', () => {
    const line = forceExitShutdownWarning(
      'SIGINT',
      '/tmp/cdkd-profile-creds-abc123/credentials'
    );

    expect(line).toContain('Received second SIGINT');
    expect(line).toContain('docker ps --filter name=cdkd-local-');
    expect(line).toContain('/tmp/cdkd-profile-creds-abc123/credentials');
    expect(line).toContain('delete');
  });

  it('says nothing about a credentials file when none was written', () => {
    const line = forceExitShutdownWarning('SIGTERM', undefined);

    expect(line).toContain('Received second SIGTERM');
    expect(line).toContain('docker ps --filter name=cdkd-local-');
    expect(line).not.toContain('credentials');
    expect(line).not.toContain('undefined');
    expect(line.endsWith('clean up.')).toBe(true);
  });

  it('sanitizes a hostile path, like every other site on this surface', () => {
    const ESC = String.fromCharCode(0x1b);
    const line = forceExitShutdownWarning('SIGINT', `/tmp/x${ESC}[2K\rEvil/credentials`);

    expect(line).not.toContain(ESC);
    expect(line).not.toContain('\r');
    expect(line).toContain('Evil');
  });
});

describe('every force-exit arm that can strand the file consults the builder', () => {
  function credentialsHoldingCommands(): string[] {
    return readdirSync(COMMANDS_DIR)
      .filter((name) => name.endsWith('.ts'))
      .filter((name) => name !== 'local-profile-credentials-file.ts')
      .filter((name) => fileAt(name).includes('writeProfileCredentialsFile'));
  }

  function forceExitCommands(): string[] {
    return credentialsHoldingCommands().filter((name) => /force-exit/i.test(fileAt(name)));
  }

  it('the population is non-empty and contains the commands it is meant to', () => {
    const population = credentialsHoldingCommands();
    expect(
      population.length,
      'no command writes a profile credentials file — the scan stopped matching'
    ).toBeGreaterThanOrEqual(4);
    for (const expected of [
      'local-run-task.ts',
      'local-start-api.ts',
      'local-invoke.ts',
      'local-invoke-agentcore.ts',
    ]) {
      expect(population, `${expected} dropped out of the population`).toContain(expected);
    }
  });

  it('both known force-exit arms are found, and nothing else is', () => {
    const forceExit = forceExitCommands();
    expect([...forceExit].sort()).toEqual(['local-run-task.ts', 'local-start-api.ts']);
  });

  it('each of them CALLS the shared notice builder', () => {
    const forceExit = forceExitCommands();
    expect(forceExit.length).toBeGreaterThanOrEqual(2);
    for (const name of forceExit) {
      // Strip imports so only a call matches; `^` keeps a dynamic `import()` from swallowing the
      // call site.
      const withoutImports = fileAt(name).replace(/^import\s[\s\S]*?from '[^']*';/gm, '');
      expect(
        /strandedProfileCredentialsNotice\(/.test(withoutImports),
        `${name} has a force-exit arm but never builds the stranded-credentials notice. ` +
          'process.exit runs no finally, so the mode-0600 credentials tmpdir survives with live ' +
          'AWS credentials in it and nothing tells the operator where it is (go-to-k/cdkd#3410).'
      ).toBe(true);
    }
  });

  it("run-task's force-exit reads the EARLY binding, not the resolved file", () => {
    // Source check: tests cannot tell this from the resolved hostPath; they differ only mid-write.
    expect(
      fileAt('local-run-task.ts').includes(
        'strandedProfileCredentialsNotice(credsHostPath)'
      ),
      "local-run-task.ts's force-exit arm no longer reads the binding onDirCreated sets. " +
        'Reading it off `channels` instead is silent: it renders identically once the write ' +
        'has resolved, and names NOTHING for a ^C delivered during it (go-to-k/cdkd#3435).'
    ).toBe(true);
  });

  it("start-api's force-exit arm is WIRED to the builder, not to an inline string", () => {
    expect(
      fileAt('local-start-api.ts').includes(
        'logger.warn(forceExitShutdownWarning(signal, credsHostPath));'
      ),
      "local-start-api.ts's force-exit arm no longer renders through " +
        'forceExitShutdownWarning. If the line was merely reformatted, update this needle; if ' +
        'the composition was inlined, the arm is unfenced again (go-to-k/cdkd#3435).'
    ).toBe(true);
  });

  it('the commands with NO force-exit arm are the ones whose second ^C re-enters cleanup', () => {
    for (const name of ['local-invoke.ts', 'local-invoke-agentcore.ts']) {
      const source = fileAt(name);
      expect(source, `${name} grew a force-exit arm`).not.toMatch(/force-exit/i);
      const collapsed = source.replace(/\s+/g, ' ');
      expect(
        /void cleanup\(\)\.then\(\(\) => \{? ?process\.exit\(shutdownSignalExitCode\(signal\)\)/.test(
          collapsed
        ),
        `${name} no longer routes its signal handler through cleanup(), so a second ^C may now ` +
          'skip the dispose — it needs the force-exit notice, or its handler restored.'
      ).toBe(true);
    }
  });
});
