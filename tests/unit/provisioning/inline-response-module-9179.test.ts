import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { CreateFunctionCommand, UpdateFunctionCodeCommand } from '@aws-sdk/client-lambda';

const mockSend = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ lambda: { send: mockSend }, ec2: { send: vi.fn() } }),
}));

import { materializeInlineCode } from '../../../src/cli/commands/local-invoke/inline-code.js';
import { materializeInlineCode as materializeForStartApi } from '../../../src/cli/commands/local-start-api/env.js';
import { resolveRuntimeFileExtension } from '../../../src/local/runtime-image.js';
import { carriesResponseUploadRefusal } from '../../../src/provisioning/providers/custom-resource/response-upload-refusal.js';
import { LambdaFunctionProvider } from '../../../src/provisioning/providers/lambda-function-provider.js';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';

const NODE_FILES = ['cfn-response.js', 'index.js', 'node_modules/cfn-response.js'];
const PYTHON_FILES = ['cfnresponse.py', 'index.py'];
const PY_HANDLER = 'def handler(e,c): return 1';

/** What CloudFormation packaged for one real function per form. */
const MEASURED: ReadonlyArray<readonly [string, string, string, readonly string[]]> = [
  ['require', 'nodejs22.x', "const r=require('cfn-response');", NODE_FILES],
  ['require, Node.js 24', 'nodejs24.x', "const r=require('cfn-response');", NODE_FILES],
  ['double quotes', 'nodejs22.x', 'const r = require("cfn-response");', NODE_FILES],
  ['relative require', 'nodejs22.x', "const r = require('./cfn-response');", NODE_FILES],
  ['spaced require', 'nodejs22.x', "const r = require( 'cfn-response' );", NODE_FILES],
  ['ESM import', 'nodejs22.x', "import r from 'cfn-response';", ['index.js']],
  ['Node.js comment', 'nodejs22.x', '// cfn-response\n', ['index.js']],
  ['no mention, Node.js', 'nodejs22.x', 'exports.handler=async()=>1', ['index.js']],
  ['import', 'python3.13', `import cfnresponse\n${PY_HANDLER}`, PYTHON_FILES],
  ['import as', 'python3.13', `import cfnresponse as c\n${PY_HANDLER}`, PYTHON_FILES],
  ['import first of two', 'python3.13', `import cfnresponse, json\n${PY_HANDLER}`, PYTHON_FILES],
  ['indented import', 'python3.13', 'def handler(e,c):\n    import cfnresponse\n', PYTHON_FILES],
  ['commented import', 'python3.13', `# import cfnresponse\n${PY_HANDLER}`, PYTHON_FILES],
  ['import second of two', 'python3.13', `import json, cfnresponse\n${PY_HANDLER}`, ['index.py']],
  ['from import', 'python3.13', `from cfnresponse import send\n${PY_HANDLER}`, ['index.py']],
  ['Python comment', 'python3.13', `# cfnresponse\n${PY_HANDLER}`, ['index.py']],
  ['no mention, Python', 'python3.13', PY_HANDLER, ['index.py']],
];

/** Reads through the central directory, as unzip and Lambda do. */
function unzip(bytes: Uint8Array): Map<string, string> {
  const zip = Buffer.from(bytes);
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  const files = new Map<string, string>();
  let at = zip.readUInt32LE(end + 16);
  for (let i = 0; i < zip.readUInt16LE(end + 10); i++) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    const nameLength = zip.readUInt16LE(at + 28);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    const local = zip.readUInt32LE(at + 42);
    expect(zip.readUInt32LE(local)).toBe(0x04034b50);
    expect(zip.toString('utf8', local + 30, local + 30 + nameLength)).toBe(name);
    const start = local + 30 + nameLength;
    const data = zlib.inflateRawSync(zip.subarray(start, start + zip.readUInt32LE(at + 20)));
    expect(data.length).toBe(zip.readUInt32LE(at + 24));
    expect(zlib.crc32(data)).toBe(zip.readUInt32LE(at + 16));
    files.set(name, data.toString('utf8'));
    at += 46 + nameLength;
  }
  expect(at).toBe(end);
  return files;
}

const names = (files: ReadonlyMap<string, string>): string[] => [...files.keys()].sort();

describe('the response module in an inline function package (#9179)', () => {
  const provider = new LambdaFunctionProvider();

  it.each(MEASURED)('%s (%s): %s', (_label, runtime, source, expected) => {
    const files = unzip(provider.createZipFromInlineCode(source, runtime));
    expect(names(files)).toEqual([...expected].sort());
    expect(files.get(runtime.startsWith('python') ? 'index.py' : 'index.js')).toBe(source);
  });

  it('covers all 17 measured forms', () => {
    expect(MEASURED).toHaveLength(17);
  });

  it.each([
    ['a Python import in Node.js code', 'nodejs22.x', 'import cfnresponse', ['index.js']],
    ['a Node.js require in Python code', 'python3.13', "require('cfn-response')", ['index.py']],
    ['a longer module name', 'python3.13', 'import cfnresponse_extra', ['index.py']],
    ['a longer package name', 'nodejs22.x', "require('cfn-response-async')", ['index.js']],
    ['mismatched quotes', 'nodejs22.x', 'require(\'cfn-response")', ['index.js']],
  ])('adds nothing for %s', (_label, runtime, source, expected) => {
    expect(names(unzip(provider.createZipFromInlineCode(source, runtime)))).toEqual(expected);
  });

  it('sends the module on create and on a code update, and nothing when the code is unchanged', async () => {
    mockSend.mockImplementation((command: unknown) =>
      Promise.resolve(
        command instanceof CreateFunctionCommand
          ? { FunctionName: 'fn', FunctionArn: 'arn:aws:lambda:us-east-1:123:function:fn' }
          : {
              Configuration: {
                FunctionName: 'fn',
                FunctionArn: 'arn:aws:lambda:us-east-1:123:function:fn',
                State: 'Active',
                LastUpdateStatus: 'Successful',
              },
            }
      )
    );
    const props = (source: string, memory: number): Record<string, unknown> => ({
      FunctionName: 'fn',
      Role: 'arn:aws:iam::123:role/exec',
      Handler: 'index.handler',
      Runtime: 'nodejs22.x',
      MemorySize: memory,
      Code: { ZipFile: source },
    });
    const v1 = "const r=require('cfn-response');exports.handler=(e,c)=>r.send(e,c,r.SUCCESS,{});";
    const v2 = `${v1}//2`;

    await provider.create('Fn', 'AWS::Lambda::Function', props(v1, 128));
    const created = mockSend.mock.calls
      .map(([c]) => c as unknown)
      .find((c) => c instanceof CreateFunctionCommand);
    expect(names(unzip(created!.input.Code!.ZipFile!))).toEqual(NODE_FILES);

    const codeUpdates = (): UpdateFunctionCodeCommand[] =>
      mockSend.mock.calls
        .map(([c]) => c as unknown)
        .filter((c) => c instanceof UpdateFunctionCodeCommand);
    await provider.update('Fn', 'fn', 'AWS::Lambda::Function', props(v1, 256), props(v1, 128));
    expect(codeUpdates()).toHaveLength(0);

    await provider.update('Fn', 'fn', 'AWS::Lambda::Function', props(v2, 256), props(v1, 256));
    expect(codeUpdates()).toHaveLength(1);
    const updated = unzip(codeUpdates()[0]!.input.ZipFile!);
    expect(names(updated)).toEqual(NODE_FILES);
    expect(updated.get('index.js')).toBe(v2);
  });
});

describe('the response module beside locally run inline code (#9179)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const WRITERS: ReadonlyArray<
    readonly [string, (handler: string, source: string, ext: string) => string]
  > = [
    ['local invoke', materializeInlineCode],
    ['local start-api', (h, s, e) => materializeForStartApi(h, s, e, new Set())],
  ];

  it.each(WRITERS.flatMap(([label, write]) => MEASURED.map((m) => [label, m[0], write, m] as const)))(
    '%s, %s: writes what the package holds',
    (_label, _form, write, [, runtime, source, expected]) => {
      const dir = write('index.handler', source, resolveRuntimeFileExtension(runtime));
      dirs.push(dir);
      const present = [...NODE_FILES, ...PYTHON_FILES].filter((f) => existsSync(path.join(dir, f)));
      expect(present.sort()).toEqual([...expected].sort());
    }
  );

  it('keeps the handler when its own file has the module name', () => {
    const source = "require('cfn-response'); exports.handler = 1;";
    const dir = materializeInlineCode('cfn-response.handler', source, '.js');
    dirs.push(dir);
    expect(readFileSync(path.join(dir, 'cfn-response.js'), 'utf8')).toBe(source);
  });

  it('adds nothing for a runtime CloudFormation has no module for', () => {
    const dir = materializeInlineCode('index.handler', "require('cfn-response')", '.rb');
    dirs.push(dir);
    expect(existsSync(path.join(dir, 'cfn-response.js'))).toBe(false);
  });
});

interface Received {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingHttpHeaders;
  bytes: number;
  body: Record<string, unknown>;
}

/** 2-, 3- and 4-byte UTF-8 characters. */
const SECRET = 'p\u00e4ssw\u00f6rd-\u20ac-\u{1f600}';
const QUERY = '?X-Amz-Credential=AKIDEXAMPLE%2Fscope&X-Amz-Signature=abcdef012345';
const REASON = 'See the details in CloudWatch Log Stream: the-log-stream';
const python = spawnSync('python3', ['--version'], { timeout: CONTENDED_CASE_TIMEOUT_MS });
const HAS_PYTHON = python.status === 0;

function event(url: string): Record<string, string> {
  return { ResponseURL: url, StackId: 'stack', RequestId: 'request', LogicalResourceId: 'Cr' };
}

describe('running the response module against a real server (#9179)', () => {
  let dir: string;
  let server: Server;
  let received: Received[];
  let statuses: number[];
  let connections: number;
  let silent: boolean;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'cdkd-response-module-'));
    received = [];
    statuses = [];
    connections = 0;
    silent = false;
    const used = new WeakSet<Socket>();
    server = createServer((request, response) => {
      // S3 drops a connection that idled while Lambda froze the environment.
      if (used.has(request.socket)) {
        request.socket.destroy();
        return;
      }
      used.add(request.socket);
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const raw = Buffer.concat(chunks);
        received.push({
          method: request.method,
          url: request.url,
          headers: request.headers,
          bytes: raw.length,
          body: JSON.parse(raw.toString('utf8')) as Record<string, unknown>,
        });
        if (silent) return;
        response.statusCode = statuses.shift() ?? 200;
        response.end('a response body nobody reads');
      });
    });
    server.on('connection', () => connections++);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  const responseUrl = (): string =>
    `http://127.0.0.1:${(server.address() as AddressInfo).port}/bucket/key%20one${QUERY}`;

  function run(command: string, args: string[]): Promise<{ code: number | null; out: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { cwd: dir, timeout: CONTENDED_CASE_TIMEOUT_MS });
      let out = '';
      child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
      child.stderr.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, out }));
    });
  }

  function unpack(source: string, runtime: string): void {
    const zip = new LambdaFunctionProvider().createZipFromInlineCode(source, runtime);
    for (const [name, content] of unzip(zip)) {
      const file = path.join(dir, name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  }

  /** `done` is the callback Node.js 24 removed from the context. */
  function runNode(
    call: string,
    options: { done: boolean; url?: string; specifier?: string; prepare?: () => void }
  ): Promise<{ code: number | null; out: string }> {
    unpack(
      `const r = require('${options.specifier ?? 'cfn-response'}');\n` +
        `exports.handler = (event, context) => ${call};\n`,
      'nodejs22.x'
    );
    options.prepare?.();
    writeFileSync(
      path.join(dir, 'main.js'),
      `const context = { logStreamName: 'the-log-stream' };\n` +
        (options.done ? `context.done = () => console.log('DONE');\n` : '') +
        `require('./index.js').handler(${JSON.stringify(event(options.url ?? responseUrl()))}, context)` +
        `.then(() => console.log('RESOLVED'), (e) => console.log('REJECTED ' + e.code));\n`
    );
    return run(process.execPath, ['main.js']);
  }

  function runPython(
    call: string,
    url?: string,
    prepare?: () => void
  ): Promise<{ code: number | null; out: string }> {
    unpack(`import cfnresponse\ndef handler(event, context):\n    ${call}\n`, 'python3.13');
    prepare?.();
    writeFileSync(
      path.join(dir, 'main.py'),
      `import json, time\ntime.sleep = lambda s: print("SLEPT", s)\nimport index\n` +
        `class Context: log_stream_name = "the-log-stream"\n` +
        `index.handler(json.loads(${JSON.stringify(JSON.stringify(event(url ?? responseUrl())))}), Context())\n`
    );
    return run('python3', ['main.py']);
  }

  function expectNoSecrets(out: string): void {
    for (const secret of [SECRET, 'X-Amz-', 'AKIDEXAMPLE', 'abcdef012345']) {
      expect(out).not.toContain(secret);
    }
  }

  function expectRequest(body: Record<string, unknown>): void {
    expect(received).toHaveLength(1);
    const [request] = received;
    expect(request!.method).toBe('PUT');
    expect(request!.url).toBe(`/bucket/key%20one${QUERY}`);
    expect(request!.headers['content-type']).toBe('');
    expect(request!.headers['content-length']).toBe(String(request!.bytes));
    expect(request!.body).toEqual({
      StackId: 'stack',
      RequestId: 'request',
      LogicalResourceId: 'Cr',
      ...body,
    });
  }

  it.each([
    [true, 'cfn-response'],
    [false, 'cfn-response'],
    [true, './cfn-response'],
  ])(
    'Node.js: sends the response (context.done present: %s, require %s)',
    async (done, specifier) => {
      const { code, out } = await runNode(
        `r.send(event, context, r.SUCCESS, { Value: '${SECRET}' }, 'physical', true)`,
        { done, specifier }
      );
      expect(code, out).toBe(0);
      expectRequest({
        Status: 'SUCCESS',
        Reason: REASON,
        PhysicalResourceId: 'physical',
        NoEcho: true,
        Data: { Value: SECRET },
      });
      expect(out).toContain('RESOLVED');
      expect(out.includes('DONE')).toBe(done);
      expectNoSecrets(out);
    },
    CONTENDED_CASE_TIMEOUT_MS
  );

  it(
    'Node.js: fills in the defaults of a FAILED response, and logs a refused upload as cdkd reads it',
    async () => {
      statuses = [403];
      const { out } = await runNode('r.send(event, context, r.FAILED)', { done: true });
      expectRequest({
        Status: 'FAILED',
        Reason: REASON,
        PhysicalResourceId: 'the-log-stream',
        NoEcho: false,
      });
      expect(carriesResponseUploadRefusal(out)).toBe(true);
    },
    CONTENDED_CASE_TIMEOUT_MS
  );

  it.each([
    [true, 'RESOLVED'],
    [false, 'REJECTED ECONNREFUSED'],
  ])(
    'Node.js: a failed upload ends the handler (context.done present: %s)',
    async (done, outcome) => {
      const url = responseUrl();
      await new Promise((resolve) => server.close(resolve));
      const { code, out } = await runNode(
        `r.send(event, context, r.SUCCESS, { Value: '${SECRET}' })`,
        { done, url }
      );
      expect(code, out).toBe(0);
      expect(out).toContain('Sending the response failed: ECONNREFUSED');
      expect(out).toContain(outcome);
      expect(out.match(/DONE/g) ?? []).toHaveLength(done ? 1 : 0);
      expectNoSecrets(out);
    },
    CONTENDED_CASE_TIMEOUT_MS
  );

  it.each([true, false])(
    'Node.js: a second send in one process opens its own connection (context.done present: %s)',
    async (done) => {
      const send = `r.send(event, context, r.SUCCESS, { Value: '${SECRET}' })`;
      const { code, out } = await runNode(
        `${send}.then(() => new Promise((next) => setTimeout(next, 200))).then(() => ${send})`,
        { done }
      );
      expect(code, out).toBe(0);
      expect(out.match(/Status code: 200/g), out).toHaveLength(2);
      expect(connections).toBe(2);
      expect(received.map((r) => r.body['Data'])).toEqual([{ Value: SECRET }, { Value: SECRET }]);
    },
    CONTENDED_CASE_TIMEOUT_MS
  );

  function shortenTimeout(file: string, from: string, to: string): void {
    const source = readFileSync(path.join(dir, file), 'utf8');
    expect(source).toContain(from);
    writeFileSync(path.join(dir, file), source.replace(from, to));
  }

  it(
    'Node.js: a silent server ends the handler with a logged failure',
    async () => {
      silent = true;
      const { code, out } = await runNode('r.send(event, context, r.SUCCESS, {})', {
        done: false,
        prepare: () =>
          shortenTimeout('node_modules/cfn-response.js', 'TIMEOUT_MS = 30000', 'TIMEOUT_MS = 300'),
      });
      expect(code, out).toBe(0);
      expect(received).toHaveLength(1);
      expect(out).toContain('Sending the response failed: ETIMEDOUT');
      expect(out).toContain('REJECTED ETIMEDOUT');
    },
    CONTENDED_CASE_TIMEOUT_MS
  );

  it.skipIf(!HAS_PYTHON)(
    'Python: retries a silent server, then gives up',
    async () => {
      silent = true;
      const { code, out } = await runPython(
        'cfnresponse.send(event, context, cfnresponse.SUCCESS, {})',
        undefined,
        () => shortenTimeout('cfnresponse.py', '_TIMEOUT_SECONDS = 30', '_TIMEOUT_SECONDS = 0.3')
      );
      expect(code, out).toBe(0);
      expect(out.match(/Sending the response failed: (TimeoutError|timeout)/g)).toHaveLength(6);
    },
    CONTENDED_CASE_TIMEOUT_MS
  );

  it(
    'Node.js: an invalid ResponseURL never reaches the log',
    async () => {
      const { code, out } = await runNode('r.send(event, context, r.SUCCESS, {})', {
        done: true,
        url: `not a url${QUERY}`,
      });
      expect(code).not.toBe(0);
      expect(out).toContain('event.ResponseURL is missing or not a valid URL');
      expectNoSecrets(out);
    },
    CONTENDED_CASE_TIMEOUT_MS
  );

  it.skipIf(!HAS_PYTHON)(
    'Python: sends the response with every argument',
    async () => {
      const { code, out } = await runPython(
        `cfnresponse.send(event, context, cfnresponse.FAILED, {"Value": "${SECRET}"}, "physical", True, "why")`
      );
      expect(code, out).toBe(0);
      expectRequest({
        Status: 'FAILED',
        Reason: 'why',
        PhysicalResourceId: 'physical',
        NoEcho: true,
        Data: { Value: SECRET },
      });
      expect(out).toContain('Status code: 200');
      expectNoSecrets(out);
    },
    CONTENDED_CASE_TIMEOUT_MS
  );

  it.skipIf(!HAS_PYTHON)(
    'Python: fills in the defaults, and does not retry a refused upload',
    async () => {
      statuses = [403];
      const { out } = await runPython(
        'cfnresponse.send(event, context, cfnresponse.SUCCESS, None)'
      );
      expectRequest({
        Status: 'SUCCESS',
        Reason: REASON,
        PhysicalResourceId: 'the-log-stream',
        NoEcho: false,
        Data: null,
      });
      expect(carriesResponseUploadRefusal(out)).toBe(true);
      expect(out).not.toContain('SLEPT');
    },
    CONTENDED_CASE_TIMEOUT_MS
  );

  it.skipIf(!HAS_PYTHON)(
    'Python: retries 413, 429, 500 and 503 until one is accepted',
    async () => {
      statuses = [413, 429, 500, 503];
      const { out } = await runPython('cfnresponse.send(event, context, cfnresponse.SUCCESS, {})');
      expect(received).toHaveLength(5);
      expect(out).toContain('Status code: 200');
    },
    CONTENDED_CASE_TIMEOUT_MS
  );

  it.skipIf(!HAS_PYTHON)(
    'Python: gives up on a failed connection without raising or logging the URL',
    async () => {
      const url = responseUrl();
      await new Promise((resolve) => server.close(resolve));
      const { code, out } = await runPython(
        `cfnresponse.send(event, context, cfnresponse.SUCCESS, {"Value": "${SECRET}"})`,
        url
      );
      expect(code, out).toBe(0);
      expect(out.match(/Sending the response failed: ConnectionRefusedError/g)).toHaveLength(6);
      expectNoSecrets(out);
    },
    CONTENDED_CASE_TIMEOUT_MS
  );

  it.skipIf(!HAS_PYTHON)(
    'Python: an invalid ResponseURL never reaches the log',
    async () => {
      const { code, out } = await runPython(
        'cfnresponse.send(event, context, cfnresponse.SUCCESS, {})',
        `http://127.0.0.1:1/a b${QUERY}`
      );
      expect(code, out).toBe(0);
      expect(out).toContain('Sending the response failed: InvalidURL');
      expectNoSecrets(out);
    },
    CONTENDED_CASE_TIMEOUT_MS
  );
});
