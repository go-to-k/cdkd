import { getLogger } from '../utils/logger.js';
import { describeAwsErrorDiagnostics, describeAwsFailure } from '../utils/aws-failure-text.js';
import { safeMsg } from '../utils/display-safe.js';
import { isInterruptedQuestion } from '../utils/interrupt-signals.js';
import { DeploymentNotApprovedError, isSoftAbort } from '../utils/error-handler.js';

export type WorkNodeType = 'asset-build' | 'asset-publish' | 'stack';

export type NodeState = 'pending' | 'queued' | 'running' | 'completed' | 'failed' | 'skipped';

export interface WorkNode {
  id: string;
  type: WorkNodeType;
  dependencies: Set<string>;
  state: NodeState;
  data: unknown;
}

export interface WorkGraphConcurrency {
  'asset-build': number;
  'asset-publish': number;
  stack: number;
}

/**
 * Must equal AssetUploadInterruptedError.name (src/assets/file-asset-publisher.ts); isInterruption
 * matches errors by this name.
 */
export const ASSET_UPLOAD_INTERRUPTED = 'AssetUploadInterruptedError';

function isInterruption(error: unknown): boolean {
  return (
    isInterruptedQuestion(error) ||
    (error instanceof Error && error.name === ASSET_UPLOAD_INTERRUPTED)
  );
}

export class WorkGraph {
  private nodes = new Map<string, WorkNode>();
  private logger = getLogger().child('WorkGraph');

  addNode(node: WorkNode): void {
    this.nodes.set(node.id, node);
  }

  async execute(
    concurrency: WorkGraphConcurrency,
    fn: (node: WorkNode) => Promise<void>
  ): Promise<void> {
    const active: Record<WorkNodeType, number> = { 'asset-build': 0, 'asset-publish': 0, stack: 0 };
    const errors: Array<{ nodeId: string; error: unknown }> = [];

    return new Promise<void>((resolve, reject) => {
      const dispatch = (): void => {
        const ready: WorkNode[] = [];
        for (const node of this.nodes.values()) {
          if (node.state !== 'pending') continue;
          const depsReady = [...node.dependencies].every((depId) => {
            const dep = this.nodes.get(depId);
            return dep && dep.state === 'completed';
          });
          if (depsReady) {
            ready.push(node);
          }
        }

        for (const node of this.nodes.values()) {
          if (node.state !== 'pending') continue;
          const hasFailedDep = [...node.dependencies].some((depId) => {
            const dep = this.nodes.get(depId);
            return dep && (dep.state === 'failed' || dep.state === 'skipped');
          });
          if (hasFailedDep) {
            node.state = 'skipped';
            this.logger.debug(`Skipped ${node.id}: dependency failed`);
          }
        }

        for (const node of ready) {
          if (active[node.type] >= concurrency[node.type]) continue;

          node.state = 'running';
          active[node.type]++;

          fn(node)
            .then(() => {
              node.state = 'completed';
            })
            .catch((error) => {
              node.state = 'failed';
              errors.push({ nodeId: node.id, error });
              // Don't use String(error): this chain is never awaited, so a throwing
              // stringification would crash the process.
              if (isSoftAbort(error)) this.logger.debug(safeMsg`Not approved: ${node.id}`);
              else if (isInterruption(error)) {
                this.logger.warn(safeMsg`Interrupted: ${node.id}: ${(error as Error).message}`);
              } else {
                this.logger.error(`Failed: ${node.id}: ${describeAwsFailure(error).detail}`);
                this.logger.debug(
                  safeMsg`Failure detail for ${node.id}: ${describeAwsErrorDiagnostics(error)}`
                );
              }
            })
            .finally(() => {
              active[node.type]--;
              dispatch();
            });
        }

        const totalActive = active['asset-build'] + active['asset-publish'] + active['stack'];
        if (totalActive === 0) {
          const pending = [...this.nodes.values()].filter(
            (n) => n.state === 'pending' || n.state === 'queued'
          );

          if (pending.length > 0) {
            reject(
              new Error(
                `Deadlock detected: ${pending.length} node(s) stuck with unresolvable dependencies`
              )
            );
            return;
          }

          if (errors.length > 0) {
            const skippedCount = [...this.nodes.values()].filter(
              (n) => n.state === 'skipped'
            ).length;
            if (errors.every((e) => isInterruption(e.error))) {
              reject(errors[0]!.error);
              return;
            }
            if (errors.every((e) => isSoftAbort(e.error))) {
              const lines = errors.map((e) => (e.error as Error).message);
              if (skippedCount > 0) {
                lines.push(`${skippedCount} node(s) depending on a declined stack were skipped.`);
              }
              reject(
                errors.length === 1 && skippedCount === 0
                  ? errors[0]!.error
                  : new DeploymentNotApprovedError(lines.join('\n'))
              );
              return;
            }
            // Use `.summary` for Errors: AWS-authored messages can name the caller's ARN.
            const msg = errors
              .map((e) => {
                const failure = describeAwsFailure(e.error);
                return `  - ${e.nodeId}: ${e.error instanceof Error ? failure.summary : failure.detail}`;
              })
              .join('\n');
            reject(
              new Error(
                `${errors.length} node(s) failed${skippedCount > 0 ? `, ${skippedCount} skipped` : ''}:\n${msg}`
              )
            );
            return;
          }

          resolve();
        }
      };

      dispatch();
    });
  }

  summary(): Record<WorkNodeType, number> {
    const counts: Record<WorkNodeType, number> = { 'asset-build': 0, 'asset-publish': 0, stack: 0 };
    for (const node of this.nodes.values()) {
      counts[node.type]++;
    }
    return counts;
  }
}
