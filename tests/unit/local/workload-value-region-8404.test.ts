import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { setActiveWorkloadAwsWiring, setAwsEmulatorServiceRouting } from 'cdk-local/internal';

/**
 * go-to-k/cdkd#8404: every site where cdkd builds an AWS client to fetch a
 * workload VALUE picks the value's own region — the ARN's — before the
 * configured one, and the workload's region when the value has no ARN.
 *
 * Generated over the class: each entry point (ECS task `Secrets` through
 * `resolveEcsSecrets`, `{{resolve:...}}` through
 * `createCallerDynamicReferenceResolver`) × each service × each route (plain,
 * AWS Emulator mixed mode's real side, its emulator side) × each value shape
 * (an ARN in a region other than the configured one, no ARN), reading the
 * region of the client the lookup was actually sent through.
 *
 * ECS `Secrets` have no "no ARN" arm: `classifySecretArn` accepts ARNs only.
 */

const h = vi.hoisted(() => ({
  sent: [] as { service: 'sm' | 'ssm'; region: unknown; endpoint: unknown }[],
}));

vi.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: class {
    private readonly config: Record<string, unknown>;
    constructor(config: Record<string, unknown>) {
      this.config = config;
    }
    send = async (): Promise<unknown> => {
      h.sent.push({ service: 'sm', region: this.config['region'], endpoint: this.config['endpoint'] });
      return { SecretString: JSON.stringify({ k: 'v' }) };
    };
    destroy(): void {}
  },
  GetSecretValueCommand: class {
    constructor(public input: unknown) {}
  },
}));
vi.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: class {
    private readonly config: Record<string, unknown>;
    constructor(config: Record<string, unknown>) {
      this.config = config;
    }
    send = async (): Promise<unknown> => {
      h.sent.push({ service: 'ssm', region: this.config['region'], endpoint: this.config['endpoint'] });
      return { Parameter: { Type: 'String', Value: 'v' } };
    };
    destroy(): void {}
  },
  GetParameterCommand: class {
    constructor(public input: unknown) {}
  },
}));

import { resolveEcsSecrets } from '../../../src/local/ecs-secrets-resolver.js';
import { createCallerDynamicReferenceResolver } from '../../../src/local/dynamic-reference.js';
import {
  arnRegion,
  regionForWorkloadValue,
} from '../../../src/local/workload-value-region.js';
import { mixedModeEmulatorOverride } from '../../../src/local/local-aws-wiring.js';
import {
  resetAwsClientDefaults,
  setAwsEndpointOverrideSource,
} from '../../../src/utils/aws-client-defaults.js';

const ARN_REGION = 'ap-northeast-1';
/** The region the caller hands the site (`--region`, or the workload's for a `{{resolve:}}`). */
const DEFAULT_REGION = 'us-east-1';
/** The SDK default (`AWS_REGION`, as `--aws-emulator` copies the emulator's `config` region): never the answer. */
const ENV_REGION = 'eu-central-1';
const ACCOUNT = '123456789012';
const EMULATOR = {
  endpoint: 'https://127.0.0.1:9381',
  credentials: { accessKeyId: 'EMULATORKEY000000000', secretAccessKey: 'e' },
};

type Service = 'sm' | 'ssm';
type Route = 'plain' | 'mixed-real' | 'mixed-emulator';
type Shape = 'arn' | 'no-arn';

const SERVICE_ID: Record<Service, string> = { sm: 'SECRETS_MANAGER', ssm: 'SSM' };

function arnFor(service: Service, region = ARN_REGION): string {
  return service === 'sm'
    ? `arn:aws:secretsmanager:${region}:${ACCOUNT}:secret:RealSecret-SsviTo`
    : `arn:aws:ssm:${region}:${ACCOUNT}:parameter/app/value`;
}

function installRoute(route: Route, service: Service, workload: string): void {
  if (route === 'plain') return;
  const svc = SERVICE_ID[service];
  setActiveWorkloadAwsWiring({
    mode: 'forward',
    mixed: { realServices: [svc], emulatorClientOverride: EMULATOR },
    dispose: () => {},
  } as never);
  setAwsEmulatorServiceRouting({
    realServices: [svc],
    override: EMULATOR,
    envOverrides:
      route === 'mixed-real' ? { [workload]: { [`AWS_ENDPOINT_URL_${svc}`]: 'real-aws' } } : {},
  });
  setAwsEndpointOverrideSource(mixedModeEmulatorOverride);
}

interface Site {
  name: string;
  shapes: readonly Shape[];
  /** Fetch one value of `service` for workload `w`, the configured region being `fallback`. */
  fetch(service: Service, shape: Shape, w: string, fallback: string | undefined): Promise<void>;
}

const SITES: readonly Site[] = [
  {
    name: 'ECS task Secrets (resolveEcsSecrets)',
    shapes: ['arn'],
    async fetch(service, _shape, w, fallback) {
      const valueFrom = service === 'sm' ? `${arnFor('sm')}:k::` : arnFor('ssm');
      await resolveEcsSecrets([{ containerName: w, name: 'ENV', valueFrom }], {
        ...(fallback !== undefined && { region: fallback }),
      });
    },
  },
  {
    name: '{{resolve:...}} (createCallerDynamicReferenceResolver)',
    shapes: ['arn', 'no-arn'],
    async fetch(service, shape, w, fallback) {
      const id =
        shape === 'arn' ? arnFor(service) : service === 'sm' ? 'RealSecret' : '/app/value';
      const ref =
        service === 'sm'
          ? `{{resolve:secretsmanager:${id}:SecretString:k}}`
          : `{{resolve:ssm:${id}}}`;
      const r = createCallerDynamicReferenceResolver(undefined);
      try {
        await r.resolveString(ref, {
          region: fallback,
          consumer: 'test',
          workload: { containerName: w },
        });
      } finally {
        r.dispose();
      }
    },
  },
];

const savedRegion = process.env['AWS_REGION'];
beforeEach(() => {
  h.sent.length = 0;
  resetAwsClientDefaults();
  process.env['AWS_REGION'] = ENV_REGION;
});
afterEach(() => {
  setAwsEmulatorServiceRouting(undefined);
  setActiveWorkloadAwsWiring(undefined);
  setAwsEndpointOverrideSource(undefined);
  resetAwsClientDefaults();
  if (savedRegion === undefined) delete process.env['AWS_REGION'];
  else process.env['AWS_REGION'] = savedRegion;
});

const CASES = SITES.flatMap((site) =>
  (['sm', 'ssm'] as const).flatMap((service) =>
    (['plain', 'mixed-real', 'mixed-emulator'] as const).flatMap((route) =>
      site.shapes.map((shape) => ({ site, service, route, shape }))
    )
  )
);

describe('the region of a workload value fetch (go-to-k/cdkd#8404)', () => {
  it('covers every site x service x route x shape (population floor)', () => {
    // 1 site x 2 services x 3 routes x 1 shape + 1 site x 2 x 3 x 2.
    expect(CASES).toHaveLength(18);
  });

  it.each(CASES.map((c) => [c.site.name, c.service, c.route, c.shape, c] as const))(
    '%s / %s / %s / %s',
    async (_n, service, route, shape, c) => {
      installRoute(route, service, 'App');
      await c.site.fetch(service, shape, 'App', DEFAULT_REGION);

      expect(h.sent).toHaveLength(1);
      const sent = h.sent[0]!;
      expect(sent.service).toBe(service);
      // An ARN names where the value lives; otherwise the workload's region.
      expect(sent.region).toBe(shape === 'arn' ? ARN_REGION : DEFAULT_REGION);
      // The route is unchanged by the region choice.
      if (route === 'mixed-emulator') expect(sent.endpoint).toBe(EMULATOR.endpoint);
      else expect(sent.endpoint).toBeUndefined();
    }
  );

  it.each(SITES.map((s) => [s.name, s] as const))(
    '%s: an ARN region wins with no configured region at all',
    async (_n, site) => {
      for (const service of ['sm', 'ssm'] as const) {
        await site.fetch(service, 'arn', 'App', undefined);
      }
      expect(h.sent.map((s) => s.region)).toEqual([ARN_REGION, ARN_REGION]);
    }
  );

  it('ECS task Secrets: two ARNs in two regions are each fetched in their own', async () => {
    await resolveEcsSecrets(
      [
        { containerName: 'App', name: 'A', valueFrom: arnFor('sm', 'eu-west-1') },
        { containerName: 'App', name: 'B', valueFrom: arnFor('sm', 'ap-northeast-1') },
        { containerName: 'App', name: 'C', valueFrom: arnFor('ssm', 'us-west-2') },
      ],
      { region: DEFAULT_REGION }
    );
    expect(h.sent.map((s) => `${s.service}:${String(s.region)}`).sort()).toEqual([
      'sm:ap-northeast-1',
      'sm:eu-west-1',
      'ssm:us-west-2',
    ]);
  });
});

describe('regionForWorkloadValue', () => {
  it.each([
    [arnFor('sm'), 'us-east-1', ARN_REGION],
    [arnFor('ssm'), undefined, ARN_REGION],
    ['arn:aws:secretsmanager:AP-NORTHEAST-1:123456789012:secret:s', 'us-east-1', ARN_REGION],
    ['arn:aws:secretsmanager::123456789012:secret:s', 'us-east-1', 'us-east-1'],
    ['/app/value', 'EU-WEST-1', 'eu-west-1'],
    ['RealSecret', undefined, undefined],
    ['arn:aws:s3:::bucket', 'us-east-1', 'us-east-1'],
  ])('%s with fallback %s -> %s', (value, fallback, expected) => {
    expect(regionForWorkloadValue(value, fallback)).toBe(expected);
  });

  it('arnRegion reads only an ARN', () => {
    expect(arnRegion('arn:aws:ssm:us-west-2:1:parameter/p')).toBe('us-west-2');
    expect(arnRegion('us-west-2')).toBeUndefined();
  });
});
