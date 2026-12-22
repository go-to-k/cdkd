import { displayIdent, displaySafe, STACK_REF_MAX_CODE_POINTS } from '../utils/display-safe.js';
import { SynthesisError } from '../utils/error-handler.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';

/** A separate class so `destroy` can refuse on it instead of falling back to state. */
export class StageLoadError extends SynthesisError {
  constructor(message: string) {
    super(message);
    this.name = 'StageLoadError';
    Object.setPrototypeOf(this, StageLoadError.prototype);
  }
}

export function stageLoadError(stagePath: string, reason: string): SynthesisError {
  const error = new StageLoadError(
    `Stage ${renderStagePath(stagePath)} failed to load: ${reason}. ` +
      'Every stack under it is missing from the cloud assembly, so cdkd will not act on the app. ' +
      'Re-synthesize the app so the Stage is written, or point --app at a complete cloud assembly.'
  );
  markStageScoped(error);
  return error;
}

const STAGE_SCOPED_MARKER = Symbol.for('cdkd.stageScopedError');

export function stageScopedError(stagePath: string, error: unknown): unknown {
  if (error instanceof Error && STAGE_SCOPED_MARKER in error) return error;

  const message = displaySafe(describeAwsFailure(error).detail);
  const scoped = new SynthesisError(`Stage ${renderStagePath(stagePath)}: ${message}`);
  if (error instanceof Error && typeof error.stack === 'string') {
    const headerLines = `${error.name}: ${error.message}`.split('\n').length;
    const frames = error.stack.split('\n').slice(headerLines).join('\n');
    if (frames.length > 0) scoped.stack = `${scoped.name}: ${scoped.message}\n${frames}`;
  }
  markStageScoped(scoped);
  return scoped;
}

function markStageScoped(error: Error): void {
  if (Object.isExtensible(error)) {
    Object.defineProperty(error, STAGE_SCOPED_MARKER, {
      value: true,
      enumerable: false,
      configurable: true,
      writable: false,
    });
  }
}

export function renderStagePath(stagePath: string): string {
  return displayIdent(stagePath, { maxCodePoints: STACK_REF_MAX_CODE_POINTS });
}
