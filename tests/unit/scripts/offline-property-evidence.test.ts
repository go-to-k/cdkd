import { describe, it, expect } from 'vite-plus/test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  providerWiresProperty,
  typedSdkMember,
} from '../../../scripts/offline-property-evidence.ts';
import { collectSdkInterfaces } from '../../../scripts/gen-nested-key-coverage.ts';
import { companionFiles } from '../../../scripts/provider-companion-files.ts';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const ROUTE53 = 'src/provisioning/providers/route53-provider.ts';
const APIGW = 'src/provisioning/providers/apigateway-provider.ts';
const IAM_ACCESS_KEY = 'src/provisioning/providers/iam-access-key-provider.ts';
const NESTED_STACK = 'src/provisioning/providers/nested-stack-provider.ts';
const GLUE = 'src/provisioning/providers/glue-provider.ts';
const SQS = 'src/provisioning/providers/sqs-queue-provider.ts';

/**
 * Assert the text at the cited line, not the line number, which moves whenever the provider is
 * edited.
 */
const lineAt = (site: string): string => {
  const at = site.lastIndexOf(':');
  const rel = site.slice(0, at);
  const line = Number(site.slice(at + 1));
  expect(Number.isInteger(line) && line > 0, `site is not a path:line — ${site}`).toBe(true);
  return readFileSync(join(REPO_ROOT, rel), 'utf8').split('\n')[line - 1] ?? '';
};

/**
 * Real clients declare no punctuated names, so only fabricated typings can exercise the name
 * guard.
 */
const withFakeClient = (client: string, declaration: string, run: (root: string) => void): void => {
  const root = mkdtempSync(join(tmpdir(), 'cdkd-typings-'));
  try {
    const models = join(root, 'node_modules', client, 'dist-types/models');
    mkdirSync(models, { recursive: true });
    writeFileSync(join(models, 'models_0.d.ts'), declaration);
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const withProvider = (source: string, run: (rel: string, root: string) => void): void => {
  const root = mkdtempSync(join(tmpdir(), 'cdkd-wiring-'));
  try {
    mkdirSync(join(root, 'src/provisioning/providers'), { recursive: true });
    const rel = 'src/provisioning/providers/probe-provider.ts';
    writeFileSync(join(root, rel), source);
    run(rel, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

describe('typedSdkMember', () => {
  it('finds the EXACT spelling where the service models PascalCase', () => {
    const found = typedSdkMember('GeoProximityLocation', '@aws-sdk/client-route-53', REPO_ROOT);
    expect(found, 'route-53 no longer declares the anchor member').toBeDefined();
    expect(found!.client).toBe('@aws-sdk/client-route-53');
    expect(found!.spelling).toBe('exact');
    expect(found!.interfaces).toContain('ResourceRecordSet');
  });

  it('accepts a NESTED input shape, which a name-suffix rule would refuse', () => {
    const found = typedSdkMember('GeoProximityLocation', '@aws-sdk/client-route-53', REPO_ROOT);
    expect(found!.interfaces).toContain('ResourceRecordSet');
    for (const name of found!.interfaces) {
      expect(
        /(?:Request|Input|CommandInput)$/.test(name),
        `${name} is itself a root, so this case no longer exercises the nested reach`
      ).toBe(false);
    }
  });

  it('refuses a RESPONSE-only shape no operation input reaches', () => {
    const interfaces = collectSdkInterfaces(
      join(REPO_ROOT, 'node_modules/@aws-sdk/client-api-gateway/dist-types/models')
    );
    expect(
      interfaces.get('Method')?.has('methodResponses'),
      'the `Method` response model no longer declares the member, so this case is vacuous'
    ).toBe(true);
    expect(typedSdkMember('MethodResponses', '@aws-sdk/client-api-gateway', REPO_ROOT)).toBe(
      undefined
    );
    expect(typedSdkMember('StageName', '@aws-sdk/client-api-gateway', REPO_ROOT)).toBeDefined();
  });

  it('finds the lowerFirst spelling where the service models camelCase', () => {
    const found = typedSdkMember('StageName', '@aws-sdk/client-api-gateway', REPO_ROOT);
    expect(found, 'api-gateway no longer declares the anchor member').toBeDefined();
    expect(found!.spelling).toBe('lowerFirst');
    expect(found!.interfaces).toContain('CreateStageRequest');
    expect(found!.interfaces.length, 'a one-element list cannot show ordering').toBeGreaterThan(1);
    expect([...found!.interfaces]).toEqual([...found!.interfaces].sort());

    expect(typedSdkMember('Name', '@aws-sdk/client-route-53', REPO_ROOT)?.spelling).toBe('exact');
  });

  it('answers undefined for a name no interface declares in EITHER spelling', () => {
    expect(typedSdkMember('CdkdNotAMemberName', '@aws-sdk/client-route-53', REPO_ROOT)).toBe(
      undefined
    );
    expect(typedSdkMember('HostedZoneId', '@aws-sdk/client-route-53', REPO_ROOT)).toBeDefined();
  });

  it('answers undefined when the client is not installed, rather than guessing', () => {
    const absent = '@aws-sdk/client-cdkd-no-such-service';
    expect(
      existsSync(join(REPO_ROOT, 'node_modules', absent)),
      'the "absent" client is installed, so this case proves nothing'
    ).toBe(false);
    expect(typedSdkMember('GeoProximityLocation', absent, REPO_ROOT)).toBe(undefined);
  });

  it('refuses a property name that is not a member name at all', () => {
    const CLIENT = '@aws-sdk/client-cdkd-probe';
    const REFUSED = ['Geo.Proximity', 'Geo-Proximity', 'Geo Proximity', 'Geo_Proximity', '9Lives', ''];
    withFakeClient(
      CLIENT,
      [
        // Must be `*Request`: an interface no input reaches answers `undefined` for every name,
        // passing vacuously.
        'export interface WeirdRequest {',
        ...REFUSED.map((n) => `  ${JSON.stringify(n)}?: string;`),
        '  GeoProximity?: string;',
        '}',
        '',
      ].join('\n'),
      (root) => {
        for (const bogus of REFUSED) {
          expect(
            typedSdkMember(bogus, CLIENT, root),
            `accepted a non-member name the typings DO declare: ${JSON.stringify(bogus)}`
          ).toBe(undefined);
        }
        expect(typedSdkMember('GeoProximity', CLIENT, root)).toEqual({
          client: CLIENT,
          spelling: 'exact',
          interfaces: ['WeirdRequest'],
        });
      }
    );
  });
});

describe('providerWiresProperty', () => {
  it('counts an ELEMENT ACCESS off the template bag', () => {
    const wired = providerWiresProperty('GeoProximityLocation', ROUTE53, REPO_ROOT);
    expect(wired, 'the anchor provider no longer reads the property').toBeDefined();
    const reads = wired!.sites.filter((s) =>
      lineAt(s).includes("properties['GeoProximityLocation']")
    );
    expect(reads.length, 'no reported site is an element access on the template').toBeGreaterThan(0);
  });

  it('does NOT count a PROPERTY ACCESS, because a read-back spells it the same', () => {
    const DOT_ONLY_GLUE_JOB_PROPERTIES = [
      'AllocatedCapacity',
      'DefaultArguments',
      'ExecutionClass',
      'GlueVersion',
      'JobMode',
      'JobRunQueuingEnabled',
      'LogUri',
      'MaintenanceWindow',
      'MaxRetries',
      'NonOverridableArguments',
      'SecurityConfiguration',
      'Timeout',
    ];
    const glue = [join(REPO_ROOT, GLUE), ...companionFiles(join(REPO_ROOT, GLUE))]
      .map((f) => readFileSync(f, 'utf8'))
      .join('\n');
    for (const property of DOT_ONLY_GLUE_JOB_PROPERTIES) {
      expect(
        new RegExp(`\\.${property}\\b`).test(glue),
        `${property} is no longer read back off the SDK response — pick another anchor`
      ).toBe(true);
      expect(
        providerWiresProperty(property, GLUE, REPO_ROOT),
        `${property} was credited from a property access alone`
      ).toBe(undefined);
    }
    expect(providerWiresProperty('Role', GLUE, REPO_ROOT)).toBeDefined();

    const wired = providerWiresProperty('GeoProximityLocation', ROUTE53, REPO_ROOT);
    expect(
      /[^'[]\.GeoProximityLocation\b/.test(
        [join(REPO_ROOT, ROUTE53), ...companionFiles(join(REPO_ROOT, ROUTE53))]
          .map((f) => readFileSync(f, 'utf8'))
          .join('\n')
      ),
      'the anchor provider no longer contains a property access, so this half is vacuous'
    ).toBe(true);
    for (const site of wired!.sites) {
      expect(lineAt(site), `${site} is not an element access`).toContain(
        "['GeoProximityLocation']"
      );
      expect(lineAt(site), `${site} is a property access`).not.toMatch(
        /[^'[]\.GeoProximityLocation\b/
      );
    }
    expect(
      wired!.sites.some((s) => lineAt(s).includes("properties['GeoProximityLocation']")),
      'no reported site is a template read'
    ).toBe(true);
    // Pins a known bound: an element access on any object counts, including the drift read-back's
    // `result[...]`.
    expect(
      wired!.sites.some((s) => /\bresult\['GeoProximityLocation'\]/.test(lineAt(s))),
      'the read-back element access is no longer credited — retire this bound'
    ).toBe(true);
    for (const site of wired!.sites) {
      expect(
        site.startsWith(`${ROUTE53}:`) || site.startsWith('src/provisioning/providers/route53/'),
        site
      ).toBe(true);
    }
    expect(new Set(wired!.sites).size).toBe(wired!.sites.length);
    expect([...wired!.sites]).toEqual([...wired!.sites].sort());
  });

  it('reports the element access at a 1-based line, and the access shape not at all', () => {
    withProvider("const v = properties['Solo'];\n", (rel, root) => {
      expect(providerWiresProperty('Solo', rel, root)).toEqual({ sites: [`${rel}:1`] });
    });
    withProvider('const v = request.Solo;\n', (rel, root) => {
      expect(providerWiresProperty('Solo', rel, root)).toBe(undefined);
    });
  });

  it('answers undefined for a property the provider only DECLARES', () => {
    expect(
      readFileSync(join(REPO_ROOT, IAM_ACCESS_KEY), 'utf8').includes("'Serial'"),
      'the anchor provider no longer names the property, so the case is vacuous'
    ).toBe(true);
    expect(providerWiresProperty('Serial', IAM_ACCESS_KEY, REPO_ROOT)).toBe(undefined);
    expect(providerWiresProperty('UserName', IAM_ACCESS_KEY, REPO_ROOT)).toBeDefined();

    expect(providerWiresProperty('TemplateURL', NESTED_STACK, REPO_ROOT)).toBe(undefined);
    expect(typedSdkMember('TemplateURL', '@aws-sdk/client-cloudformation', REPO_ROOT)).toBeDefined();
  });

  it('answers undefined for a property the provider genuinely DELIVERS', () => {
    const sqs = readFileSync(join(REPO_ROOT, SQS), 'utf8');
    for (const property of ['DelaySeconds', 'VisibilityTimeout']) {
      expect(
        new RegExp(`^\\s+${property}: '`, 'm').test(sqs),
        `${property} is no longer a key of the SQS attribute table`
      ).toBe(true);
      expect(providerWiresProperty(property, SQS, REPO_ROOT)).toBe(undefined);
    }
    expect(
      sqs.includes('for (const [cdkKey, sqsKey] of Object.entries(CDK_TO_SQS_ATTRIBUTES))') &&
        sqs.includes('properties[cdkKey]'),
      'the table-driven delivery moved, so this case no longer shows invisible wiring'
    ).toBe(true);
    expect(providerWiresProperty('QueueName', SQS, REPO_ROOT)).toBeDefined();
  });

  it('is not a text scan: a literal, a comment and a string all fail to vouch', () => {
    withProvider(
      [
        "const handled = new Set(['Ghost']);",
        '// obj.Ghost is deliberately only mentioned here',
        'const s = "properties[\'Ghost\']";',
        "const other = properties['Present'];",
        '',
      ].join('\n'),
      (rel, root) => {
        expect(providerWiresProperty('Ghost', rel, root)).toBe(undefined);
        expect(providerWiresProperty('Present', rel, root)).toEqual({ sites: [`${rel}:4`] });
      }
    );
  });

  it('answers undefined for no provider path and for a path that is not there', () => {
    expect(providerWiresProperty('GeoProximityLocation', undefined, REPO_ROOT)).toBe(undefined);
    expect(
      providerWiresProperty(
        'GeoProximityLocation',
        'src/provisioning/providers/cdkd-no-such-provider.ts',
        REPO_ROOT
      )
    ).toBe(undefined);
    expect(providerWiresProperty('GeoProximityLocation', ROUTE53, REPO_ROOT)).toBeDefined();
  });

  it('scopes the answer to the provider it was asked about', () => {
    expect(providerWiresProperty('StageName', APIGW, REPO_ROOT)).toBeDefined();
    expect(providerWiresProperty('StageName', ROUTE53, REPO_ROOT)).toBe(undefined);
  });
});
