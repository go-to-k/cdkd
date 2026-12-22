import type { ResourceState } from '../types/state.js';
import type { collectSsmParameterRefs, ResolvedSsmParameters } from 'cdk-local';
import type { CrossStackResolver } from './state-resolver.js';

export interface LocalStateRecord {
  resources: Record<string, ResourceState>;
  outputs: Record<string, string>;
  region: string;
}

/** dispose() must be safe even if load() was never called. */
export interface LocalStateProvider {
  readonly label: string;
  load(stackName: string, synthRegion: string | undefined): Promise<LocalStateRecord | undefined>;
  buildCrossStackResolver(consumerRegion: string): Promise<CrossStackResolver | undefined>;
  resolveTemplateSsmParameters?(
    template: NonNullable<Parameters<typeof collectSsmParameterRefs>[0]>
  ): Promise<ResolvedSsmParameters>;
  dispose(): void;
}
