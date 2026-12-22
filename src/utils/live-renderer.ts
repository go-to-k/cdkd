import { getCurrentStackName } from '../provisioning/resource-name.js';
import { displaySafe, displayStackName } from './display-safe.js';

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const FRAME_INTERVAL_MS = 80;
const ESC = '\x1b[';

interface Task {
  label: string;
  startedAt: number;
  /** Captured at addTask time: the redraw timer has no async context. */
  stackName: string | undefined;
}

function scopedKey(id: string, stackName: string | undefined): string {
  return stackName ? `${stackName}:${id}` : id;
}

export class LiveRenderer {
  private tasks = new Map<string, Task>();
  private active = false;
  private suspended = false;
  private spinnerIndex = 0;
  private interval: NodeJS.Timeout | null = null;
  private linesDrawn = 0;
  private cursorHidden = false;
  private exitListener: (() => void) | null = null;
  private readonly stream: NodeJS.WriteStream;

  constructor(stream: NodeJS.WriteStream = process.stdout) {
    this.stream = stream;
  }

  isActive(): boolean {
    return this.active;
  }

  start(): boolean {
    if (this.active) return true;
    if (!this.stream.isTTY) return false;
    if (process.env['CDKD_NO_LIVE'] === '1') return false;

    this.active = true;
    this.hideCursor();
    if (!this.exitListener) {
      this.exitListener = () => this.showCursor();
      process.on('exit', this.exitListener);
    }
    this.interval = setInterval(() => this.draw(), FRAME_INTERVAL_MS);
    if (typeof this.interval.unref === 'function') this.interval.unref();
    return true;
  }

  stop(): void {
    if (!this.active) return;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    this.clear();
    this.showCursor();
    if (this.exitListener) {
      process.removeListener('exit', this.exitListener);
      this.exitListener = null;
    }
    this.tasks.clear();
    this.active = false;
  }

  addTask(id: string, label: string): void {
    const stackName = getCurrentStackName();
    this.tasks.set(scopedKey(id, stackName), { label, startedAt: Date.now(), stackName });
    if (this.active) this.draw();
  }

  removeTask(id: string): void {
    const stackName = getCurrentStackName();
    if (!this.tasks.delete(scopedKey(id, stackName))) return;
    if (this.active) this.draw();
  }

  updateTaskLabel(id: string, label: string): void {
    const stackName = getCurrentStackName();
    const task = this.tasks.get(scopedKey(id, stackName));
    if (!task) return;
    task.label = label;
    if (this.active) this.draw();
  }

  printAbove(write: () => void): void {
    if (!this.active || this.suspended) {
      write();
      return;
    }
    this.clear();
    write();
    this.draw();
  }

  private clear(): void {
    if (this.linesDrawn === 0) return;
    this.stream.write('\r');
    for (let i = 0; i < this.linesDrawn; i++) {
      this.stream.write(`${ESC}1A${ESC}2K`);
    }
    this.linesDrawn = 0;
  }

  async suspendWhile<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.active || this.suspended) return fn();
    this.suspended = true;
    this.clear();
    this.showCursor();
    try {
      return await fn();
    } finally {
      this.suspended = false;
      if (this.active) {
        this.hideCursor();
        this.draw();
      }
    }
  }

  private draw(): void {
    if (!this.active || this.suspended) return;
    this.clear();
    if (this.tasks.size === 0) return;

    const frame = SPINNER_FRAMES[this.spinnerIndex % SPINNER_FRAMES.length]!;
    this.spinnerIndex++;

    const distinctStacks = new Set<string | undefined>();
    for (const task of this.tasks.values()) distinctStacks.add(task.stackName);
    const showStackPrefix = distinctStacks.size > 1;

    const cols = this.stream.columns ?? 80;
    const lines: string[] = [];
    for (const task of this.tasks.values()) {
      const elapsed = ((Date.now() - task.startedAt) / 1000).toFixed(1);
      // Labels and stack names can come from S3 state: sanitize them.
      const prefix =
        showStackPrefix && task.stackName ? `[${displayStackName(task.stackName)}] ` : '';
      const raw = `  ${frame} ${prefix}${displaySafe(task.label)} (${elapsed}s)`;
      lines.push(this.truncate(raw, cols));
    }
    this.stream.write(lines.join('\n') + '\n');
    this.linesDrawn = lines.length;
  }

  private truncate(s: string, maxLen: number): string {
    if (s.length <= maxLen) return s;
    if (maxLen <= 1) return '…';
    return s.substring(0, maxLen - 1) + '…';
  }

  private hideCursor(): void {
    if (this.cursorHidden) return;
    this.stream.write(`${ESC}?25l`);
    this.cursorHidden = true;
  }

  private showCursor(): void {
    if (!this.cursorHidden) return;
    this.stream.write(`${ESC}?25h`);
    this.cursorHidden = false;
  }
}

let globalRenderer: LiveRenderer | null = null;

export function getLiveRenderer(): LiveRenderer {
  if (!globalRenderer) globalRenderer = new LiveRenderer();
  return globalRenderer;
}

export function resetLiveRenderer(): void {
  if (globalRenderer) globalRenderer.stop();
  globalRenderer = null;
}
