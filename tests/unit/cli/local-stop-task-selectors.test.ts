import { Command } from 'commander';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// go-to-k/cdkd#8402: `stop-task` takes exactly one of a task ID, --target or --all.
const { stopTask, stopTasks } = vi.hoisted(() => ({
  stopTask: vi.fn(async (_id: string) => {}),
  stopTasks: vi.fn(async (_selector: unknown) => {}),
}));
vi.mock('../../../src/local/detached-tasks.js', () => ({ stopTask, listTasks: vi.fn() }));
vi.mock('../../../src/local/detached-task-batch.js', () => ({ stopTasks }));
// Surface the action's error instead of exiting the process.
vi.mock('../../../src/utils/error-handler.js', () => ({
  withErrorHandling: (fn: unknown) => fn,
}));

const { registerTaskCommands } = await import('../../../src/cli/commands/local-detached-tasks.js');

async function stop(args: string[]): Promise<void> {
  const local = new Command('local').exitOverride();
  registerTaskCommands(local);
  for (const c of local.commands) c.exitOverride();
  await local.parseAsync(['stop-task', ...args], { from: 'user' });
}

const id = '0123456789abcdef0123456789abcdef';

beforeEach(() => {
  stopTask.mockClear();
  stopTasks.mockClear();
});

describe('cdkd local stop-task selectors', () => {
  it('stops one task by ID', async () => {
    await stop([id]);
    expect(stopTask).toHaveBeenCalledExactlyOnceWith(id);
    expect(stopTasks).not.toHaveBeenCalled();
  });
  it('stops every task of a target', async () => {
    await stop(['--target', 'MyStack/Worker']);
    expect(stopTasks).toHaveBeenCalledExactlyOnceWith({ target: 'MyStack/Worker' });
    expect(stopTask).not.toHaveBeenCalled();
  });
  it('stops every task on the engine', async () => {
    await stop(['--all']);
    expect(stopTasks).toHaveBeenCalledExactlyOnceWith({ all: true });
  });
  it('refuses anything but exactly one selector before touching any task', async () => {
    const message = 'Pass exactly one of a task ID, --target <target> or --all.';
    await expect(stop([])).rejects.toThrow(message);
    await expect(stop([id, '--all'])).rejects.toThrow(message);
    await expect(stop([id, '--target', 'A'])).rejects.toThrow(message);
    await expect(stop(['--all', '--target', 'A'])).rejects.toThrow(message);
    expect(stopTask).not.toHaveBeenCalled();
    expect(stopTasks).not.toHaveBeenCalled();
  });
});
