import type { CloudTrailClient } from '@aws-sdk/client-cloudtrail';
import type { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import type { ECSClient } from '@aws-sdk/client-ecs';
import type { LambdaClient } from '@aws-sdk/client-lambda';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { displaySafe } from '../../utils/display-safe.js';
import { type TextMasker, displayLines, maskLogText } from './log-text.js';

export interface DiagnosisSection {
  source: string;
  lines: string[];
  /** Shown after the others. */
  secondary?: true;
}

export interface DiagnosisClients {
  ecs(): Promise<ECSClient>;
  logs(): Promise<CloudWatchLogsClient>;
  lambda(): Promise<LambdaClient>;
  cloudTrail(): Promise<CloudTrailClient>;
  destroy(): void;
}

export interface DiagnosisContext {
  region: string;
  clients: DiagnosisClients;
  mask: TextMasker;
  signal: AbortSignal;
  /** Tests replace it. */
  sleep: (ms: number) => Promise<void>;
}

/** Imported on demand: a run that diagnoses nothing must not load these clients. */
export function createDiagnosisClients(region: string): DiagnosisClients {
  const built = new Map<string, Promise<{ destroy(): void }>>();
  const once = <T extends { destroy(): void }>(
    key: string,
    build: () => Promise<T>
  ): Promise<T> => {
    let client = built.get(key) as Promise<T> | undefined;
    if (client === undefined) {
      client = build();
      built.set(key, client);
    }
    return client;
  };
  const config = { ...ambientClientDefaults(), region };
  return {
    ecs: () => once('ecs', async () => new (await import('@aws-sdk/client-ecs')).ECSClient(config)),
    logs: () =>
      once(
        'logs',
        async () =>
          new (await import('@aws-sdk/client-cloudwatch-logs')).CloudWatchLogsClient(config)
      ),
    lambda: () =>
      once('lambda', async () => new (await import('@aws-sdk/client-lambda')).LambdaClient(config)),
    cloudTrail: () =>
      once(
        'cloudtrail',
        async () => new (await import('@aws-sdk/client-cloudtrail')).CloudTrailClient(config)
      ),
    destroy: () => {
      for (const client of built.values()) {
        void client.then((c) => c.destroy()).catch(() => undefined);
      }
    },
  };
}

export function shownLines(ctx: DiagnosisContext, text: string): string[] {
  return displayLines(maskLogText(text, ctx.mask));
}

export function isNotFound(error: unknown): boolean {
  return (
    error instanceof Error &&
    /^(ResourceNotFoundException|ClusterNotFoundException|ServiceNotFoundException)$/.test(
      error.name
    )
  );
}

/** Names the error class only: AWS's message names the caller's account, role and session. */
export function lookupFailure(what: string, permission: string, error: unknown): string {
  const name = error instanceof Error ? displaySafe(error.name, { asciiOnly: true }) : 'Error';
  return `Could not read ${what} (${name}). It needs ${permission}.`;
}
