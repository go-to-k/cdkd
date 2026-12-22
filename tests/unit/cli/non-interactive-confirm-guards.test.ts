import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { setStdinIsTty } from '../../stdin-tty.js';

const readlineQuestion = vi.hoisted(() => vi.fn<(prompt: string) => Promise<string>>());
const readlineClose = vi.hoisted(() => vi.fn());
const createInterfaceMock = vi.hoisted(() =>
  vi.fn((_opts: { input: unknown; output: unknown }) => ({
    question: readlineQuestion,
    close: readlineClose,
  }))
);
vi.mock('node:readline/promises', () => ({
  default: { createInterface: createInterfaceMock },
  createInterface: createInterfaceMock,
}));

import { CdkdError } from '../../../src/utils/error-handler.js';
import { confirm as rollbackConfirm } from '../../../src/cli/commands/rollback.js';
import {
  confirmStateOrphanRemoval,
  confirmRefresh,
} from '../../../src/cli/commands/state.js';
import { confirmPrompt as orphanConfirm } from '../../../src/cli/commands/orphan.js';
import { confirmPrompt as importConfirm } from '../../../src/cli/commands/import.js';
import { confirmPrompt as exportConfirm } from '../../../src/cli/commands/export.js';
import { confirmPrompt as driftConfirm } from '../../../src/cli/commands/drift.js';
import { confirmPrompt as retireConfirm } from '../../../src/cli/commands/retire-cfn-stack.js';
import { confirmPrompt as stateMigrateConfirm } from '../../../src/cli/commands/state-migrate.js';
import { confirmPrompt as eventsPruneConfirm } from '../../../src/cli/commands/events.js';

const DRIFT_SINK = { write: (): void => {}, stream: process.stderr };

interface Site {
  readonly command: string;
  readonly call: (prompt: string) => Promise<boolean>;
  readonly rendered: string;
  readonly names: readonly string[];
  readonly absentNames?: readonly string[];
}

const SITES: readonly Site[] = [
  {
    command: 'cdkd rollback',
    call: rollbackConfirm,
    rendered: 'Proceed? (y/N): ',
    names: ['cdkd rollback', '--force', '-y / --yes'],
  },
  {
    command: 'cdkd state orphan',
    call: confirmStateOrphanRemoval,
    rendered: 'Proceed? (y/N): ',
    names: ['cdkd state orphan', '-y / --yes', '-f / --force'],
  },
  {
    command: 'cdkd state refresh-observed',
    call: confirmRefresh,
    rendered: 'Proceed? [y/N] ',
    names: ['cdkd state refresh-observed', '-y / --yes'],
  },
  {
    command: 'cdkd orphan',
    call: orphanConfirm,
    rendered: 'Proceed? [y/N] ',
    names: ['cdkd orphan', '-y / --yes', '-f / --force'],
  },
  {
    command: 'cdkd import',
    call: importConfirm,
    rendered: 'Proceed? [y/N] ',
    names: ['cdkd import', '-y / --yes'],
  },
  {
    command: 'cdkd export',
    call: exportConfirm,
    rendered: 'Proceed? [y/N] ',
    names: ['cdkd export', '-y / --yes'],
  },
  {
    command: 'cdkd drift --accept / --revert',
    call: (prompt: string) => driftConfirm(prompt, DRIFT_SINK),
    rendered: 'Proceed? [y/N] ',
    names: ['cdkd drift', '-y / --yes'],
  },
  {
    command: 'cdkd import --migrate-from-cloudformation (CFn stack retirement)',
    call: retireConfirm,
    rendered: 'Proceed? [y/N] ',
    names: [
      'CloudFormation stack retirement',
      '-y / --yes',
      'cdkd import --migrate-from-cloudformation',
      'Nothing has been written yet',
    ],
    // No trailing space, or a sentence-final `cdkd migrate.` slips through.
    absentNames: ['cdkd migrate'],
  },
  {
    command: 'cdkd state migrate',
    call: stateMigrateConfirm,
    rendered: 'Proceed? [y/N] ',
    names: ['cdkd state migrate', '-y / --yes'],
  },
  {
    command: 'cdkd events prune',
    call: eventsPruneConfirm,
    rendered: 'Proceed? [y/N] ',
    names: ['cdkd events prune', '-y / --yes', 'Nothing has been deleted'],
  },
];

let originalIsTTY: boolean | undefined;

beforeEach(() => {
  originalIsTTY = process.stdin.isTTY;
  vi.clearAllMocks();
});

afterEach(() => {
  setStdinIsTty(originalIsTTY);
});

describe('every mutating confirmation prompt refuses a non-interactive stdin (issue #2275)', () => {
  it('covers all ten sites that route through the guarded helper', () => {
    expect(SITES).toHaveLength(10);
    expect(new Set(SITES.map((s) => s.command)).size).toBe(10);
  });

  it.each(SITES.map((s) => [s.command, s] as const))(
    '%s REFUSES instead of hanging on a question that never settles',
    async (_command, site) => {
      setStdinIsTty(undefined);
      // Never settles, like EOF stdin: without the guard the case hangs and the timeout is the
      // failure.
      readlineQuestion.mockImplementation(async () => await new Promise<string>(() => {}));

      const error = await site.call('Proceed?').catch((e: unknown) => e);

      expect(error).toBeInstanceOf(CdkdError);
      expect((error as CdkdError).code).toBe('NON_INTERACTIVE_CONFIRM');

      expect(createInterfaceMock).not.toHaveBeenCalled();
      expect(readlineQuestion).not.toHaveBeenCalled();
    },
    5000
  );

  it.each(SITES.map((s) => [s.command, s] as const))(
    '%s names itself and every flag that avoids the prompt',
    async (_command, site) => {
      setStdinIsTty(undefined);

      const error = await site.call('Proceed?').catch((e: unknown) => e);
      const message = (error as Error).message;

      for (const needle of site.names) {
        expect(message, `refusal did not name ${needle}`).toContain(needle);
      }
      for (const needle of site.absentNames ?? []) {
        expect(
          message,
          `refusal still advertises "${needle}", which no longer exists`
        ).not.toContain(needle);
      }
      expect(message).toContain('non-interactive environment');
    }
  );

  it.each(SITES.map((s) => [s.command, s] as const))(
    '%s still prompts on a TTY, with its shipped prompt string byte-exact',
    async (_command, site) => {
      setStdinIsTty(true);
      readlineQuestion.mockResolvedValue('y');

      await expect(site.call('Proceed?')).resolves.toBe(true);

      expect(readlineQuestion).toHaveBeenCalledTimes(1);
      expect(readlineQuestion).toHaveBeenCalledWith(site.rendered);
      expect(readlineClose).toHaveBeenCalledTimes(1);
    }
  );

  it.each(SITES.map((s) => [s.command, s] as const))(
    '%s still DECLINES on a TTY when the user says no',
    async (_command, site) => {
      setStdinIsTty(true);
      readlineQuestion.mockResolvedValue('n');

      await expect(site.call('Proceed?')).resolves.toBe(false);
    }
  );

  it('drift attaches its prompt to the sink stream, not to stdout', async () => {
    setStdinIsTty(true);
    readlineQuestion.mockResolvedValue('y');

    await driftConfirm('Proceed?', { write: (): void => {}, stream: process.stderr });

    expect(createInterfaceMock.mock.calls[0]?.[0]?.output).toBe(process.stderr);
  });
});
