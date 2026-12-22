import { vi } from 'vite-plus/test';

/**
 * Double only the helper, so a site that builds its own DynamicReferenceResolver gets real SDK
 * clients and fails.
 */
type Recorded = (...args: unknown[]) => unknown;

export interface CallerResolverRecorder {
  smSend: Recorded;
  ssmSend: Recorded;
  destroy: Recorded;
  profiles: Array<string | undefined>;
  workloads?: unknown[];
}

export async function callerResolverModule(
  dr: CallerResolverRecorder
): Promise<typeof import('../../src/local/dynamic-reference.js')> {
  const { DynamicReferenceResolver } =
    await vi.importActual<typeof import('cdk-local/internal')>('cdk-local/internal');
  return {
    createCallerDynamicReferenceResolver: (profile: string | undefined) => {
      dr.profiles.push(profile);
      return new DynamicReferenceResolver({
        secretsManagerClientFactory: (region, route) => ({
          send: ((cmd: { input: unknown }) => {
            dr.workloads?.push(route.workload);
            return dr.smSend(region, cmd.input);
          }) as never,
          destroy: () => dr.destroy('secretsmanager', region),
        }),
        ssmClientFactory: (region, route) => ({
          send: ((cmd: { input: unknown }) => {
            dr.workloads?.push(route.workload);
            return dr.ssmSend(region, cmd.input);
          }) as never,
          destroy: () => dr.destroy('ssm', region),
        }),
      });
    },
  };
}
