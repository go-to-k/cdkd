import { displayAssemblyPath, type ResolvedAssemblyPath } from '../utils/assembly-path.js';
import { getLogger } from '../utils/logger.js';

export interface AbsoluteAssetPathWarning {
  subject: string;
  field: 'source.path' | 'source.directory';
  /** Pass it raw; it is rendered here. */
  absolute: string;
  escape: Extract<ResolvedAssemblyPath, { contained: false }>;
  /**
   * Callers must displaySafe any assembly-supplied text they interpolate here; the sink differs
   * per caller.
   */
  sink: string;
}

/**
 * Warn, do not refuse, when the source is the output directory itself: the whole assembly gets
 * uploaded or built.
 */
export function warnWholeAssemblyAsSource(w: {
  subject: string;
  field: 'source.path' | 'source.directory';
  outdir: string;
  sink: string;
}): void {
  getLogger()
    .child('assets')
    .warn(
      `${w.subject} has ${w.field} naming the output directory ITSELF: ` +
        `${displayAssemblyPath(w.outdir)}. cdkd will ${w.sink} — that is the WHOLE ` +
        `assembly, every template and every staged asset, not one asset ` +
        `directory. No CDK synth emits this, so treat this assembly as ` +
        `untrusted unless you wrote that path yourself.`
    );
}

/** Warn, never throw: a real `cdk synth --no-staging` produces absolute asset paths. */
export function warnAbsoluteAssetPath(w: AbsoluteAssetPathWarning): void {
  getLogger()
    .child('assets')
    .warn(
      `${w.subject} has an absolute ${w.field} pointing outside the assembly: ` +
        `${displayAssemblyPath(w.absolute)}` +
        (w.escape.escape === 'symlink'
          ? ` (through a symbolic link to ${displayAssemblyPath(w.escape.realPath)})`
          : '') +
        `. cdkd will ${w.sink}. This is what cdk synth --no-staging emits, and is ` +
        `expected for it; if you did not synthesize with that flag, treat this ` +
        `assembly as untrusted: an absolute source path is honoured as written, ` +
        `so nothing but this line stands between it and that step.`
    );
}
