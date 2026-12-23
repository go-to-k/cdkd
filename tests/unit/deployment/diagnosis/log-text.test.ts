import { describe, expect, it } from 'vite-plus/test';
import {
  MAX_LOG_LINES,
  displayLines,
  lambdaLogMessage,
  lastLines,
  maskLogText,
} from '../../../../src/deployment/diagnosis/log-text.js';

const mask = (secret: string) => (text: string) => text.split(secret).join('***');

describe('maskLogText', () => {
  it('masks a secret in its raw and its JSON-escaped spelling', () => {
    const secret = 'pa"ss\\nzq';
    const dumped = JSON.stringify({ password: secret });
    const twice = JSON.stringify({ body: dumped });
    for (const text of [secret, dumped, twice]) {
      const shown = maskLogText(text, mask(secret));
      expect(shown).toContain('***');
      expect(shown).not.toContain('zq');
    }
  });

  it.each(['&', '\\u0026'])('removes the credential parts of a pre-signed URL joined by %s', (and) => {
    const url = ['https://b.s3.amazonaws.com/k?X-Amz-Credential=AKIA%2Fus', 'X-Amz-Security-Token=TOKEN+/x', 'X-Amz-Signature=abc123"'].join(and);
    const shown = maskLogText(url, (t) => t);
    expect(shown).not.toMatch(/AKIA|TOKEN|abc123/);
    expect(shown).toContain('X-Amz-Signature=***');
  });

  it('masks before cutting, so a secret across the length limit does not survive', () => {
    const text = `${'x'.repeat(495)}supersecret`;
    expect(displayLines(maskLogText(text, mask('supersecret'))).join('')).not.toContain('super');
  });
});

describe('displayLines', () => {
  it('splits lines, drops blank ones and strips terminal escapes', () => {
    expect(displayLines('a\n\n\u001b[31mb\u001b[0m')).toHaveLength(2);
    expect(displayLines('\u001b[31mb').join('')).not.toContain('\u001b');
  });
});

describe('lastLines', () => {
  it('keeps the last lines and says how many it dropped', () => {
    const lines = Array.from({ length: MAX_LOG_LINES + 5 }, (_, i) => `l${i}`);
    const kept = lastLines(lines);
    expect(kept[0]).toContain('5 earlier');
    expect(kept.at(-1)).toBe(lines.at(-1));
    expect(lastLines(['a'])).toEqual(['a']);
  });
});

describe('lambdaLogMessage', () => {
  it.each([
    'START RequestId: 1 Version: $LATEST',
    'END RequestId: 1',
    'REPORT RequestId: 1 Duration',
    'INIT_START Runtime',
    '{"type":"platform.report","record":{}}',
  ])('drops %s', (line) => {
    expect(lambdaLogMessage(line)).toBeUndefined();
  });

  it('shortens the Node.js text format and the JSON format', () => {
    expect(lambdaLogMessage('2026-12-23T00:00:00.000Z\tid\tERROR\tboom\tx\n')).toBe('ERROR boom\tx');
    expect(
      lambdaLogMessage('{"level":"ERROR","message":"boom","stackTrace":["at f"]}')
    ).toBe('ERROR boom\nat f');
    expect(lambdaLogMessage('{"other":1}')).toBe('{"other":1}');
    expect(lambdaLogMessage('{broken')).toBe('{broken');
  });
});
