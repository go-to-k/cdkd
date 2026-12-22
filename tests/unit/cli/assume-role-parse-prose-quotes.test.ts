import { describe, expect, it } from 'vite-plus/test';

import { normalizeStartApiAssumeRole, parseAssumeRoleToken } from '../../../src/cli/options.js';
import { ROLE_ARN_MAX_CODE_POINTS } from '../../../src/utils/display-safe.js';
import { shellQuote, UNSHOWABLE_VALUE } from '../../../src/utils/pasteable-command.js';
import { PASTE_PAYLOADS, spansThatRun, withPasteDir } from '../utils/paste-harness.js';

function refusal(raw: string): string {
  try {
    parseAssumeRoleToken(raw, undefined);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`expected ${JSON.stringify(raw)} to be refused`);
}

const GOOD = 'arn:aws:iam::123456789012:role/Good';

function refusalsFor(value: string): Array<{ site: string; message: string; operand: string }> {
  return [
    { site: 'bare form', message: refusal(value), operand: value },
    { site: 'left-hand side', message: refusal(`${value}=${GOOD}`), operand: value },
    { site: 'right-hand side', message: refusal(`Fn=arn:${value}`), operand: `arn:${value}` },
  ];
}

describe('--assume-role refusals never put an operand inside cdkd double quotes (go-to-k/cdkd#3950)', () => {
  it('describes an operand whose render holds a clause break, and no pasted span runs', () => {
    // `—` is left out on purpose: `displayIdent` folds it to a space, so no render carries one.
    const operands = [
      'x: touch OWNED; # : y',
      'x. touch OWNED; # . y',
      'x -- touch OWNED; # -- y',
      'x? touch OWNED; # ? y',
      'x! touch OWNED; # ! y',
    ];
    withPasteDir((dir) => {
      for (const value of operands) {
        for (const { site, message } of refusalsFor(value)) {
          expect(message, `${site}: ${value}`).toContain(UNSHOWABLE_VALUE);
          expect(message, `${site}: ${value}`).not.toContain('touch OWNED');
          expect(spansThatRun(message, dir), `${site}: ${value}`).toEqual([]);
        }
      }
    });
  }, 120_000);

  it('tests the RENDER for a break, which displayIdent can create', () => {
    expect(refusal('x:\ttouch OWNED; # :\ty')).toContain(
      `Invalid --assume-role value ${UNSHOWABLE_VALUE}: expected`
    );
    // A cut render ends in `[cut: N more characters withheld]`, whose `: ` counts as a break.
    expect(refusal(`Fn=arn:${'a'.repeat(700)}`)).toContain(
      `right-hand side ${UNSHOWABLE_VALUE} must be`
    );
    expect(refusal('')).toContain("Invalid --assume-role value '<unrenderable>': expected");
  });

  it('shell-bounds the --assume-role-auto refusal global ARN, which isIamRoleArn admitted', () => {
    // A whole-sentence paste check cannot discriminate here: the `'` in `Lambda's` keeps those
    // spans inert.
    const autoRefusal = (arn: string): string => {
      const parsed = parseAssumeRoleToken(arn, undefined);
      try {
        normalizeStartApiAssumeRole(parsed, true);
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error(`expected ${arn} to be refused beside --assume-role-auto`);
    };
    // `${IFS}` stands in for a space, which `isIamRoleArn` refuses; the shell still splits words
    // on it.
    const arn = 'arn:aws:iam::123456789012:role/$(touch${IFS}OWNED)/x';
    const message = autoRefusal(arn);
    expect(message).toContain(`but --assume-role ${shellQuote(JSON.stringify(arn))} also names`);
    expect(message).not.toContain(`--assume-role ${JSON.stringify(arn)} also`);
    withPasteDir((dir) => {
      expect(spansThatRun(message.slice(message.indexOf('but --assume-role')), dir)).toEqual([]);
    });
    expect(autoRefusal(GOOD)).toContain(`but --assume-role "${GOOD}" also names`);
    const long = `arn:aws:iam::123456789012:role/${'r'.repeat(300)}`;
    expect(autoRefusal(long)).toContain(`but --assume-role "${long}" also names`);
  }, 120_000);

  it("describes an operand ending in displayIdent's pre-digest cut marker", () => {
    const forged = `arn:${'a'.repeat(ROLE_ARN_MAX_CODE_POINTS - 4)} [cut: 35 more characters withheld]`;
    expect(forged.length - ROLE_ARN_MAX_CODE_POINTS).toBe(35);
    const message = refusal(`Fn=${forged}`);
    expect(message).not.toContain(`"${forged}"`);
    expect(message).toContain(`right-hand side ${UNSHOWABLE_VALUE} must be`);
  });

  it('shows an empty left-hand side and a padded operand through the same boundary', () => {
    expect(refusal(`=${GOOD}`)).toContain("left-hand side '<unrenderable>' must be");
    expect(refusal(' Fn ')).toContain(`Invalid --assume-role value ${shellQuote('"Fn"')}: expected`);
  });

  it('keeps a plain operand quoted, byte-identical to before', () => {
    expect(refusal('Fn')).toContain('Invalid --assume-role value "Fn": expected an IAM role ARN');
    expect(refusal(`Fn-1=${GOOD}`)).toContain('left-hand side "Fn-1" must be');
    expect(refusal('Fn=arn:bad')).toContain('right-hand side "arn:bad" must be');
    const long = `arn:${'a'.repeat(300)}`;
    expect(refusal(long)).toContain(`Invalid --assume-role value "${long}": expected`);
    expect(refusal(`Fn=${long}`)).toContain(`right-hand side "${long}" must be`);
  });

  it('shows every payload single-quoted around its JSON, and no pasted span runs', () => {
    const rendered = PASTE_PAYLOADS.flatMap(({ value }) =>
      refusalsFor(value).map((r) => ({ label: `${r.site}: ${value}`, ...r }))
    );
    expect(rendered).toHaveLength(PASTE_PAYLOADS.length * 3);
    withPasteDir((dir) => {
      for (const { label, message, operand } of rendered) {
        expect(message, label).toContain(shellQuote(JSON.stringify(operand)));
        expect(message, label).not.toContain(`"${JSON.stringify(operand)}"`);
        expect(spansThatRun(message, dir), label).toEqual([]);
      }
    });
  }, 120_000);
});
