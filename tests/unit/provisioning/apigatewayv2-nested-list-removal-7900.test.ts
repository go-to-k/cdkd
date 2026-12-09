import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  BadRequestException,
  DeleteCorsConfigurationCommand,
  UpdateApiCommand,
  UpdateAuthorizerCommand,
} from '@aws-sdk/client-apigatewayv2';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-apigatewayv2', async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    ApiGatewayV2Client: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { ApiGatewayV2Provider } from '../../../src/provisioning/providers/apigatewayv2-provider.js';

/**
 * go-to-k/cdkd#7900. `UpdateApi` / `UpdateAuthorizer` merge a nested struct
 * member by member, so a LIST member dropped from a kept `CorsConfiguration` /
 * `JwtConfiguration` was never sent and stayed live while the update reported
 * success. CloudFormation clears it (and AWS refuses an empty JWT `Audience`,
 * for CloudFormation too); cdkd now sends it as `[]`.
 *
 * The population is every nested list member the CloudFormation schema of a
 * type this provider handles declares (`propertyShapes` `<Struct>.<Member>`:
 * `array`), each driven through that type's own `update()`.
 */

const SCHEMA_DIR = join(import.meta.dirname, '../../fixtures/cfn-schemas');
const API_ID = 'abcd1234';

/** Properties a type's update() needs beside the struct under test. */
const SCAFFOLD: Record<string, Record<string, unknown>> = {
  'AWS::ApiGatewayV2::Api': { Name: 'n', ProtocolType: 'HTTP' },
  'AWS::ApiGatewayV2::Authorizer': { ApiId: API_ID, Name: 'a', AuthorizerType: 'JWT' },
};

const UPDATE_COMMAND: Record<string, new (...args: never[]) => unknown> = {
  'AWS::ApiGatewayV2::Api': UpdateApiCommand,
  'AWS::ApiGatewayV2::Authorizer': UpdateAuthorizerCommand,
};

interface Row {
  type: string;
  struct: string;
  member: string;
  /** Every list member of the struct, so the removal leaves the struct non-empty. */
  siblings: string[];
}

/** Every nested (depth >= 2) array path in the schema fixtures of the handled types. */
function nestedArrayPaths(provider: ApiGatewayV2Provider): Array<{ type: string; path: string[] }> {
  const out: Array<{ type: string; path: string[] }> = [];
  for (const type of provider.handledProperties.keys()) {
    const schema = JSON.parse(
      readFileSync(join(SCHEMA_DIR, `${type.replace(/::/g, '-')}.json`), 'utf8')
    ) as { propertyShapes?: Record<string, string> };
    for (const [path, shape] of Object.entries(schema.propertyShapes ?? {})) {
      const segments = path.split('.');
      if (shape === 'array' && segments.length >= 2) out.push({ type, path: segments });
    }
  }
  return out;
}

function population(provider: ApiGatewayV2Provider): Row[] {
  const rows: Row[] = [];
  const byType = new Map<string, Array<[string, string]>>();
  for (const { type, path } of nestedArrayPaths(provider)) {
    // Deeper paths are not dropped here: the test below fails on any.
    if (path.length !== 2) continue;
    byType.set(type, [...(byType.get(type) ?? []), path as [string, string]]);
  }
  for (const [type, lists] of byType) {
    for (const [struct, member] of lists) {
      const siblings = lists.filter(([s]) => s === struct).map(([, m]) => m);
      rows.push({ type, struct, member, siblings });
    }
  }
  return rows;
}

function sentInputs(type: string): Array<Record<string, unknown>> {
  const ctor = UPDATE_COMMAND[type]!;
  return mockSend.mock.calls
    .map((c) => c[0] as unknown)
    .filter((cmd) => cmd instanceof ctor)
    .map((cmd) => (cmd as { input: Record<string, unknown> }).input);
}

describe('ApiGatewayV2 nested list member removal (#7900)', () => {
  let provider: ApiGatewayV2Provider;

  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockResolvedValue({});
    provider = new ApiGatewayV2Provider();
  });

  it('no nested list member sits deeper than a top-level struct', () => {
    // `structWithDroppedListsCleared` clears members of a TOP-LEVEL struct
    // only. A list one level deeper would need its own handling: fail on it
    // rather than leave it out of the population below.
    expect(
      nestedArrayPaths(provider)
        .filter((p) => p.path.length > 2)
        .map((p) => `${p.type} ${p.path.join('.')}`)
    ).toEqual([]);
  });

  it('the population is the five nested list members of Api and Authorizer', () => {
    // A literal, not a count read from the schemas: a fixture losing its
    // `propertyShapes` must fail here rather than shrink the loop below.
    expect(
      population(provider)
        .map((r) => `${r.type} ${r.struct}.${r.member}`)
        .sort()
    ).toEqual([
      'AWS::ApiGatewayV2::Api CorsConfiguration.AllowHeaders',
      'AWS::ApiGatewayV2::Api CorsConfiguration.AllowMethods',
      'AWS::ApiGatewayV2::Api CorsConfiguration.AllowOrigins',
      'AWS::ApiGatewayV2::Api CorsConfiguration.ExposeHeaders',
      'AWS::ApiGatewayV2::Authorizer JwtConfiguration.Audience',
    ]);
  });

  for (const row of population(new ApiGatewayV2Provider())) {
    it(`${row.type} ${row.struct}.${row.member}: a dropped list member is sent as []`, async () => {
      const full = Object.fromEntries(row.siblings.map((m) => [m, [`v-${m}`]]));
      const kept = { ...full };
      delete kept[row.member];
      // A scalar beside it stays as it was (CloudFormation keeps a dropped
      // scalar, and so does the API when it is omitted).
      const previous = { ...SCAFFOLD[row.type], [row.struct]: full };
      const next = { ...SCAFFOLD[row.type], [row.struct]: kept };

      await provider.update('L', 'phys', row.type, next, previous);

      const inputs = sentInputs(row.type);
      expect(inputs).toHaveLength(1);
      expect(inputs[0]![row.struct]).toEqual({ ...kept, [row.member]: [] });
    });
  }

  it('a dropped scalar member alone is not reset (CloudFormation keeps MaxAge)', async () => {
    const previous = {
      ...SCAFFOLD['AWS::ApiGatewayV2::Api'],
      CorsConfiguration: { AllowOrigins: ['*'], MaxAge: 300 },
    };
    const next = { ...SCAFFOLD['AWS::ApiGatewayV2::Api'], CorsConfiguration: { AllowOrigins: ['*'] } };
    await provider.update('L', API_ID, 'AWS::ApiGatewayV2::Api', next, previous);
    expect(sentInputs('AWS::ApiGatewayV2::Api')[0]!['CorsConfiguration']).toEqual({
      AllowOrigins: ['*'],
    });
  });

  it('an unchanged struct sends no update', async () => {
    const props = {
      ...SCAFFOLD['AWS::ApiGatewayV2::Authorizer'],
      JwtConfiguration: { Audience: ['a'], Issuer: 'https://issuer.example.com' },
    };
    await provider.update('L', 'auth', 'AWS::ApiGatewayV2::Authorizer', props, props);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("AWS's refusal of an empty JWT Audience fails the update instead of reporting success", async () => {
    mockSend.mockRejectedValueOnce(
      new BadRequestException({
        message: 'Audience list must have at least 1 item for JWT Authorizer',
        $metadata: {},
      })
    );
    const issuer = 'https://issuer.example.com';
    await expect(
      provider.update(
        'Auth',
        'auth',
        'AWS::ApiGatewayV2::Authorizer',
        { ...SCAFFOLD['AWS::ApiGatewayV2::Authorizer'], JwtConfiguration: { Issuer: issuer } },
        {
          ...SCAFFOLD['AWS::ApiGatewayV2::Authorizer'],
          JwtConfiguration: { Audience: ['aud1'], Issuer: issuer },
        }
      )
    ).rejects.toThrow(/Failed to update API Gateway V2 Authorizer Auth: BadRequestException/);
    expect(sentInputs('AWS::ApiGatewayV2::Authorizer')[0]!['JwtConfiguration']).toEqual({
      Issuer: issuer,
      Audience: [],
    });
  });
  describe('drift --revert to a read-back with no CORS (`CorsConfiguration: {}`)', () => {
    const API = 'AWS::ApiGatewayV2::Api';
    const live = {
      ...SCAFFOLD[API],
      CorsConfiguration: { AllowOrigins: ['*'], AllowHeaders: ['x-a'], MaxAge: 300 },
    };
    const readbackNoCors = { ...SCAFFOLD[API], CorsConfiguration: {} };

    it('deletes the whole CORS configuration, so MaxAge does not survive', async () => {
      await provider.update('L', API_ID, API, readbackNoCors, live, { desiredFromAwsReadback: true });
      const deletes = mockSend.mock.calls
        .map((c) => c[0] as unknown)
        .filter((cmd) => cmd instanceof DeleteCorsConfigurationCommand);
      expect(deletes).toHaveLength(1);
      expect(sentInputs(API)).toEqual([]);
    });

    it('a TEMPLATE `{}` on a deploy clears only the lists (no DeleteCorsConfiguration)', async () => {
      await provider.update('L', API_ID, API, readbackNoCors, live);
      expect(
        mockSend.mock.calls.some((c) => c[0] instanceof DeleteCorsConfigurationCommand)
      ).toBe(false);
      expect(sentInputs(API)[0]!['CorsConfiguration']).toEqual({
        AllowOrigins: [],
        AllowHeaders: [],
      });
    });

    it('a revert whose live side has no CORS either sends nothing', async () => {
      await provider.update('L', API_ID, API, readbackNoCors, readbackNoCors, { desiredFromAwsReadback: true });
      expect(mockSend).not.toHaveBeenCalled();
    });
  });
});
