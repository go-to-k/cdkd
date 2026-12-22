import { describe, it, expect } from 'vite-plus/test';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import {
  carriesResponseUploadRefusal,
  PROVIDER_FRAMEWORK_LOG_PREFIX,
  RESPONSE_UPLOAD_REFUSAL_SIGNATURES,
} from '../../../src/provisioning/providers/custom-resource/response-upload-refusal.js';

// go-to-k/cdkd#8065: the 403 signatures cdkd recognizes are pinned against the
// handler sources aws-cdk-lib ships, and EVERY aws-cdk-lib handler that PUTs
// to `ResponseURL` must be classified below. A CDK wording change, a new
// handler or a removed one fails here instead of silently dropping the hint.

const LIB = dirname(createRequire(import.meta.url).resolve('aws-cdk-lib/package.json'));
const ROOTS = [
  'custom-resource-handlers/dist',
  'custom-resources/lib/provider-framework/runtime',
];

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(js|py)$/.test(name) && !name.endsWith('.d.ts')) out.push(p);
  }
}

/**
 * A PUT in any shape a Node or Python uploader spells it: a quoted method
 * (`method:"PUT"`, `method='PUT'`, urllib3 `request('PUT', ...)`), the
 * `requests` / urllib3 `put(` helpers (argument `url`, `responseUrl`,
 * `e.ResponseURL`, `event['ResponseURL']`), or an unquoted `method=PUT`.
 * Case-sensitive, so a quoted lowercase `"put"` (an SDK key) is not one.
 */
const UPLOAD_VERB =
  /["'`]PUT["'`]|\brequests\.put\s*\(|\.put\s*\(\s*(?:\w+(?:\.|\[["']))?(?:[Uu]rl|[Rr]esponse_?[Uu][Rr][Ll])\b|\bmethod\s*[:=]\s*PUT\b/;

/** Every shipped handler source that PUTs to ResponseURL. */
function uploaders(): string[] {
  const files: string[] = [];
  for (const root of ROOTS) walk(join(LIB, root), files);
  return files
    .filter((f) => {
      const t = readFileSync(f, 'utf8');
      return t.includes('ResponseURL') && UPLOAD_VERB.test(t);
    })
    .map((f) => relative(LIB, f))
    .sort();
}

interface Rendering {
  /**
   * The source that renders the status (in `templateFile`, default: the
   * uploader). A pattern pins a template literal through its CLOSING
   * backtick, so wording added after the placeholder fails here too.
   */
  readonly template: string | RegExp;
  readonly templateFile?: string;
  /** What that source renders for a 403, measured against a real S3 403. */
  readonly rendered: string;
}

const NODE_ENTRYPOINT: Rendering = {
  template: /Unsuccessful HTTP response: \$\{\w+\.statusCode\}`/,
  rendered: 'Unsuccessful HTTP response: 403',
};

/** `status-ignored`: `https.request(options, resolve)`, the status never read. */
const CLASSIFIED: Record<string, Rendering | 'status-ignored'> = {
  'custom-resource-handlers/dist/core/nodejs-entrypoint-handler/index.js': NODE_ENTRYPOINT,
  'custom-resource-handlers/dist/aws-s3/auto-delete-objects-handler/index.js': NODE_ENTRYPOINT,
  'custom-resource-handlers/dist/aws-ecr/auto-delete-images-handler/index.js': NODE_ENTRYPOINT,
  'custom-resource-handlers/dist/aws-synthetics/auto-delete-underlying-resources-handler/index.js':
    NODE_ENTRYPOINT,
  'custom-resource-handlers/dist/aws-s3-deployment/s3-object-copy-handler/index.js':
    NODE_ENTRYPOINT,
  'custom-resource-handlers/dist/aws-s3-deployment/bucket-deployment-ts-handler/index.js':
    NODE_ENTRYPOINT,
  'custom-resources/lib/provider-framework/runtime/cfn-response.js': {
    ...NODE_ENTRYPOINT,
    templateFile: 'custom-resources/lib/provider-framework/runtime/outbound.js',
  },
  'custom-resource-handlers/dist/aws-certificatemanager/dns-validated-certificate-handler/index.js':
    {
      template: /Server returned error \$\{\w+\.statusCode\}: \$\{\w+\.statusMessage\}`/,
      rendered: 'Server returned error 403: Forbidden',
    },
  'custom-resource-handlers/dist/aws-s3/notifications-resource-handler/index.py': {
    template: 'print("send(..) failed executing request.urlopen(..): " + str(e))',
    rendered: 'send(..) failed executing request.urlopen(..): HTTP Error 403: Forbidden',
  },
  'custom-resource-handlers/dist/aws-s3-deployment/bucket-deployment-handler/index.py': {
    template: 'logger.exception("| unable to send response: %s" % sanitize_message(str(e)))',
    rendered: '| unable to send response: HTTP%20Error%20403%3A%20Forbidden',
  },
  'custom-resource-handlers/dist/aws-logs/log-retention-handler/index.js': 'status-ignored',
  'custom-resource-handlers/dist/custom-resources/aws-custom-resource-handler/index.js':
    'status-ignored',
};

describe('aws-cdk-lib response uploaders (go-to-k/cdkd#8065)', () => {
  const found = uploaders();

  it('every uploader is classified, and every classified one still exists', () => {
    // A literal, not read from CLASSIFIED: aws-cdk-lib 2.279.0 ships 12.
    expect(found).toHaveLength(12);
    expect(found).toEqual(Object.keys(CLASSIFIED).sort());
  });

  it.each(Object.entries(CLASSIFIED))('%s', (file, how) => {
    const source = readFileSync(join(LIB, file), 'utf8');
    if (how === 'status-ignored') {
      // The status-ignoring call shape; if CDK starts reading the status,
      // this handler needs a signature instead.
      expect(source).toMatch(/require\("https"\)\.request\(\w+,\w+\)/);
      expect(source).not.toMatch(/statusCode\s*>=\s*400/);
      return;
    }
    const templateSource =
      how.templateFile === undefined ? source : readFileSync(join(LIB, how.templateFile), 'utf8');
    if (typeof how.template === 'string') expect(templateSource).toContain(how.template);
    else expect(templateSource).toMatch(how.template);
    expect(carriesResponseUploadRefusal(how.rendered)).toBe(true);
  });

  it('the Provider framework prefixes its log lines as the tail exclusion assumes', () => {
    const source = readFileSync(
      join(LIB, 'custom-resources/lib/provider-framework/runtime/util.js'),
      'utf8'
    );
    expect(source).toContain(`console.log(${JSON.stringify(PROVIDER_FRAMEWORK_LOG_PREFIX)}`);
  });

  it('BucketDeployment URL-quotes the message, as the signature assumes', () => {
    const source = readFileSync(
      join(LIB, 'custom-resource-handlers/dist/aws-s3-deployment/bucket-deployment-handler/index.py'),
      'utf8'
    );
    expect(source).toContain('encoded_message = urllib.parse.quote(sanitized_message)');
  });

  it('every aws-cdk-lib signature is one a classified handler renders', () => {
    const rendered = Object.values(CLASSIFIED)
      .filter((h): h is Rendering => h !== 'status-ignored')
      .map((h) => h.rendered);
    // The one signature aws-cdk-lib does not ship: the Lambda inline
    // cfn-response module, which only a ZipFile handler can import.
    const notShipped = new Set(['Status code: 403']);
    for (const sig of RESPONSE_UPLOAD_REFUSAL_SIGNATURES) {
      if (notShipped.has(sig.text)) continue;
      expect(rendered.some((r) => r.includes(sig.text)), sig.text).toBe(true);
    }
  });
});
