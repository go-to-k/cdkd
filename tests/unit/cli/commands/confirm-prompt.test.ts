import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { setStdinIsTty } from '../../../stdin-tty.js';

const readlineQuestion = vi.hoisted(() => vi.fn<(prompt: string) => Promise<string>>());
const readlineClose = vi.hoisted(() => vi.fn());
const createInterfaceMock = vi.hoisted(() =>
  // Keep the parameter typed: otherwise `mock.calls` is an empty tuple and `calls[0][0]` fails to
  // type-check.
  vi.fn((_opts: { input: unknown; output: unknown }) => ({
    question: readlineQuestion,
    close: readlineClose,
  }))
);
vi.mock('node:readline/promises', () => ({
  default: { createInterface: createInterfaceMock },
  createInterface: createInterfaceMock,
}));

const { promptYesNo, confirmOrRefuse, DEFAULT_CONFIRM_SUFFIX } = await import(
  '../../../../src/cli/commands/confirm-prompt.js'
);
const { CdkdError } = await import('../../../../src/utils/error-handler.js');

let originalIsTTY: boolean | undefined;

beforeEach(() => {
  originalIsTTY = process.stdin.isTTY;
  vi.clearAllMocks();
});

afterEach(() => {
  setStdinIsTty(originalIsTTY);
});

describe('promptYesNo', () => {
  beforeEach(() => {
    setStdinIsTty(true);
  });

  it.each([
    ['', true],
    ['y', true],
    ['Y', true],
    ['yes', true],
    ['YES', true],
    ['  y  ', true],
    ['n', false],
    ['no', false],
    ['nope', false],
    ['yess', false],
  ])('input %j -> %s', async (input, expected) => {
    readlineQuestion.mockResolvedValue(input);
    await expect(promptYesNo('Create it?')).resolves.toBe(expected);
    expect(readlineClose).toHaveBeenCalledTimes(1);
  });

  it('renders the [Y/n] default-yes suffix', async () => {
    readlineQuestion.mockResolvedValue('');
    await promptYesNo('Create it?');
    expect(readlineQuestion).toHaveBeenCalledWith('Create it? [Y/n] ');
  });

  it('closes the interface even when question rejects', async () => {
    readlineQuestion.mockRejectedValue(new Error('stdin closed'));
    await expect(promptYesNo('Create it?')).rejects.toThrow('stdin closed');
    expect(readlineClose).toHaveBeenCalledTimes(1);
  });

  it('still prompts on a NON-TTY stdin — the deliberate unguarded carve-out', async () => {
    setStdinIsTty(undefined);
    readlineQuestion.mockResolvedValue('y');
    await expect(promptYesNo('Create it?')).resolves.toBe(true);
    expect(createInterfaceMock).toHaveBeenCalledTimes(1);
  });
});

const REFUSAL = 'The cdkd probe confirmation prompt cannot run non-interactively. Pass --probe-flag.';

describe('confirmOrRefuse (issue #2275)', () => {
  it(
    'REFUSES on a non-TTY stdin instead of hanging on a question that never settles',
    async () => {
      setStdinIsTty(undefined);
      // The question never settles, like EOF stdin: without the guard this case hangs until the
      // timeout.
      readlineQuestion.mockImplementation(async () => await new Promise<string>(() => {}));

      await expect(confirmOrRefuse('Proceed?', { refusal: REFUSAL })).rejects.toThrow(
        /cannot run non-interactively/
      );

      expect(createInterfaceMock).not.toHaveBeenCalled();
      expect(readlineQuestion).not.toHaveBeenCalled();
    },
    5000
  );

  it('throws CdkdError with the NON_INTERACTIVE_CONFIRM code so CI can branch on it', async () => {
    setStdinIsTty(undefined);

    const error = await confirmOrRefuse('Proceed?', { refusal: REFUSAL }).catch(
      (e: unknown) => e
    );

    expect(error).toBeInstanceOf(CdkdError);
    expect((error as InstanceType<typeof CdkdError>).code).toBe('NON_INTERACTIVE_CONFIRM');
  });

  it('throws the caller-supplied refusal VERBATIM, so each site names its own flag', async () => {
    setStdinIsTty(false);

    await expect(confirmOrRefuse('Proceed?', { refusal: REFUSAL })).rejects.toThrow(REFUSAL);
  });

  it.each([
    ['y', true],
    ['Y', true],
    ['yes', true],
    ['YES', true],
    ['  yes  ', true],
    ['', false],
    ['n', false],
    ['no', false],
    ['nope', false],
    ['yess', false],
  ])('TTY input %j -> %s (default-NO, empty declines)', async (input, expected) => {
    setStdinIsTty(true);
    readlineQuestion.mockResolvedValue(input);
    await expect(confirmOrRefuse('Proceed?', { refusal: REFUSAL })).resolves.toBe(expected);
    expect(readlineClose).toHaveBeenCalledTimes(1);
  });

  it('renders the [y/N] default-no suffix when none is given', async () => {
    setStdinIsTty(true);
    readlineQuestion.mockResolvedValue('y');
    await confirmOrRefuse('Proceed?', { refusal: REFUSAL });
    expect(readlineQuestion).toHaveBeenCalledWith('Proceed? [y/N] ');
    expect(DEFAULT_CONFIRM_SUFFIX).toBe(' [y/N] ');
  });

  it('renders a caller-supplied suffix verbatim, so the (y/N): sites keep their wording', async () => {
    setStdinIsTty(true);
    readlineQuestion.mockResolvedValue('y');
    await confirmOrRefuse('Proceed?', { refusal: REFUSAL, suffix: ' (y/N): ' });
    expect(readlineQuestion).toHaveBeenCalledWith('Proceed? (y/N): ');
  });

  it('attaches the interface to process.stdout by default', async () => {
    setStdinIsTty(true);
    readlineQuestion.mockResolvedValue('y');
    await confirmOrRefuse('Proceed?', { refusal: REFUSAL });
    expect(createInterfaceMock.mock.calls[0]?.[0]?.output).toBe(process.stdout);
  });

  it('attaches the interface to a caller-supplied stream, which is how drift --json works', async () => {
    setStdinIsTty(true);
    readlineQuestion.mockResolvedValue('y');
    await confirmOrRefuse('Proceed?', { refusal: REFUSAL, output: process.stderr });
    expect(createInterfaceMock.mock.calls[0]?.[0]?.output).toBe(process.stderr);
    expect(createInterfaceMock.mock.calls[0]?.[0]?.input).toBe(process.stdin);
  });

  it('closes the interface even when question rejects', async () => {
    setStdinIsTty(true);
    readlineQuestion.mockRejectedValue(new Error('stdin closed'));
    await expect(confirmOrRefuse('Proceed?', { refusal: REFUSAL })).rejects.toThrow(
      'stdin closed'
    );
    expect(readlineClose).toHaveBeenCalledTimes(1);
  });
});
