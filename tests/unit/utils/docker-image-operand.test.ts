import { describe, expect, it } from 'vite-plus/test';
import {
  DockerImageReferenceError,
  dockerImageOperand,
  isDockerImageOperand,
} from '../../../src/utils/docker-cmd.js';
import { CdkdError } from '../../../src/utils/error-handler.js';

const ACCEPTED = [
  'nginx',
  'nginx:1.27-alpine',
  'public.ecr.aws/lambda/nodejs:20',
  '123456789012.dkr.ecr.us-east-1.amazonaws.com/repo:tag',
  'localhost:5000/app@sha256:' + 'a'.repeat(64),
  'LOCALHOST:5000/app',
  '[2001:db8::1]:5000/app:latest',
  'sha256:' + 'b'.repeat(64),
  'cdkd-local-run-task-0123456789abcdef',
];

describe('dockerImageOperand', () => {
  it.each(ACCEPTED)('accepts %s unchanged', (image) => {
    expect(isDockerImageOperand(image)).toBe(true);
    expect(dockerImageOperand(image)).toBe(image);
  });

  // Every printable ASCII lead that is not alphanumeric or '[' must be refused, '-' included.
  const leads = Array.from({ length: 0x7f - 0x20 }, (_, i) => String.fromCharCode(0x20 + i)).filter(
    (c) => !/[A-Za-z0-9[]/.test(c)
  );
  it.each(leads.map((c) => [JSON.stringify(c), c]))('refuses a value led by %s', (_, lead) => {
    expect(isDockerImageOperand(`${lead}nginx`)).toBe(false);
    expect(() => dockerImageOperand(`${lead}nginx`)).toThrow(DockerImageReferenceError);
  });

  it.each([
    ['empty', ''],
    ['a long option', '--privileged'],
    ['a short option cluster', '-itd'],
    ['a leading tab', '\tnginx'],
    ['an embedded newline', 'nginx\n--privileged'],
    ['an embedded space', 'nginx --privileged'],
    ['an embedded ESC', 'nginx\u001b[31m'],
    ['a bidi override', 'nginx\u202e'],
    ['a line separator', 'nginx\u2028'],
    ['a lone surrogate', 'nginx\ud800'],
  ])('refuses %s', (_, image) => {
    expect(isDockerImageOperand(image)).toBe(false);
    expect(() => dockerImageOperand(image)).toThrow(DockerImageReferenceError);
  });

  it('names the subject, the rule and the next step, with the value made display-safe', () => {
    let caught: unknown;
    try {
      dockerImageOperand('--x\u001b[2J', "Container 'web'");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DockerImageReferenceError);
    expect(caught).toBeInstanceOf(CdkdError);
    const message = (caught as Error).message;
    expect(message).toMatch(/^Container 'web' has the image reference /);
    expect(message).toContain('must start with a letter or digit');
    expect(message).toContain('re-synthesize');
    expect(message).not.toContain('\u001b');
  });
});
