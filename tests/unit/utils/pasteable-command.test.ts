import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vite-plus/test';
import { STACK_REF_MAX_CODE_POINTS } from '../../../src/utils/display-safe.js';
import {
  SHELL_ACTIVE,
  SHELL_ACTIVE_WHY,
  commandHole,
  isInertUnquoted,
  pasteableCommand,
  shellQuote,
  withheldTargetClause,
} from '../../../src/utils/pasteable-command.js';
import type { PasteableCommand } from '../../../src/utils/pasteable-command.js';

/** Drops `\s` and `,`: any English sentence has them, and neither runs anything outside `{...}`. */
const SHELL_ACTIVE_NO_SPACE = new RegExp(SHELL_ACTIVE.source.replace('\\s', '').replace(',', ''));


const expectedReason = (value: string): string =>
  value === ''
    ? 'empty'
    : value.length > STACK_REF_MAX_CODE_POINTS
      ? 'too-long'
      : 'altered';

describe('pasteableCommand — the shared gate (go-to-k/cdkd#3436)', () => {
  it('names a value that renders exactly and is inert unquoted, as ONE argument', () => {
    expect(pasteableCommand('cdkd deploy', [{ value: 'My-App-Stack', hole: 'stack' }])).toEqual({
      command: 'cdkd deploy My-App-Stack',
      exact: true,
      withheld: [],
    });
    expect(
      pasteableCommand('cdkd drift', [
        { value: 'arn:aws:x:us-east-1:123:a/b.c@d+e_f-g', hole: 'stack' },
        { literal: '--revert' },
        { flag: '--stack-region', value: 'us-east-1', hole: 'region' },
      ])
    ).toEqual({
      command: 'cdkd drift arn:aws:x:us-east-1:123:a/b.c@d+e_f-g --revert --stack-region us-east-1',
      exact: true,
      withheld: [],
    });
    // Keep atCap exactly at the cap: a name merely past 128 lets a smaller cap pass every case.
    const nested = `Root~${'N'.repeat(80)}~${'C'.repeat(80)}`;
    expect(pasteableCommand('cdkd deploy', [{ value: nested, hole: 'stack' }]).command).toBe(
      `cdkd deploy '${nested}'`
    );
    const atCap = 'q'.repeat(STACK_REF_MAX_CODE_POINTS);
    expect(pasteableCommand('cdkd deploy', [{ value: atCap, hole: 'stack' }])).toEqual({
      command: `cdkd deploy ${atCap}`,
      exact: true,
      withheld: [],
    });
  });

  it('holds an EMPTY name and one past the cap — the two arms the hand-rolled gates lacked', () => {
    expect(pasteableCommand('cdkd deploy', [{ value: '', hole: 'stack' }])).toEqual({
      command: "cdkd deploy '<stack>'",
      exact: false,
      withheld: [{ hole: 'stack', reason: 'empty' }],
    });
    const pastCap = 'q'.repeat(STACK_REF_MAX_CODE_POINTS + 1);
    expect(pasteableCommand('cdkd deploy', [{ value: pastCap, hole: 'stack' }])).toEqual({
      command: "cdkd deploy '<stack>'",
      exact: false,
      withheld: [{ hole: 'stack', reason: 'too-long' }],
    });
  });

  it('takes a caller-supplied cap through maxCodePoints, on both sides of it', () => {
    const at = 'r'.repeat(128);
    expect(
      pasteableCommand('cdkd state show', [
        { flag: '--stack-region', value: at, hole: 'region', opts: { maxCodePoints: 128 } },
      ])
    ).toEqual({ command: `cdkd state show --stack-region ${at}`, exact: true, withheld: [] });
    const over = 'r'.repeat(129);
    expect(
      pasteableCommand('cdkd state show', [
        { flag: '--stack-region', value: over, hole: 'region', opts: { maxCodePoints: 128 } },
      ])
    ).toEqual({
      command: "cdkd state show --stack-region '<region>'",
      exact: false,
      withheld: [{ hole: 'region', reason: 'too-long' }],
    });
    expect(
      pasteableCommand('cdkd state show', [{ flag: '--stack-region', value: over, hole: 'region' }])
        .exact
    ).toBe(true);
    const floored = (value: string, maxCodePoints: number): boolean =>
      pasteableCommand('cdkd state show', [{ value, hole: 'stack', opts: { maxCodePoints } }]).exact;
    expect(floored('a', 0)).toBe(true);
    expect(floored('ab', 0)).toBe(false);
    for (const low of [-1, 0.5]) {
      expect(floored('a', low), String(low)).toBe(true);
      expect(floored('ab', low), String(low)).toBe(false);
    }
    expect(floored('a', 1.5)).toBe(true);
    expect(floored('ab', 1.5)).toBe(false);
    for (const cap of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(floored('q'.repeat(1152), cap), String(cap)).toBe(true);
      expect(floored('q'.repeat(1153), cap), String(cap)).toBe(false);
    }
  });

  it('prints a HOLE, never the altered spelling and never nothing, for a value sanitizing changes', () => {
    for (const hostile of [
      'a\nb',
      'a\u0085b',
      'a\u009bb',
      'a\u2028b',
      'a\u202eb',
      'a\u00a0b',
      'a\u001bb',
      ' padded',
      'padded ',
      '',
      'q'.repeat(STACK_REF_MAX_CODE_POINTS + 1),
    ]) {
      const built = pasteableCommand('cdkd deploy', [{ value: hostile, hole: 'stack' }]);
      expect({ command: built.command, exact: built.exact }, JSON.stringify(hostile)).toEqual({
        command: "cdkd deploy '<stack>'",
        exact: false,
      });
      expect(built.withheld, JSON.stringify(hostile)).toEqual([
        { hole: 'stack', reason: expectedReason(hostile) },
      ]);
    }
  });

  it('keeps a flag bound to its value, so the flag can never outlive it', () => {
    expect(
      pasteableCommand('cdkd state orphan', [
        { value: 'S', hole: 'stack' },
        { flag: '--stack-region', value: 'us-east-1\u001b', hole: 'region' },
      ])
    ).toEqual({
      command: "cdkd state orphan S --stack-region '<region>'",
      exact: false,
      withheld: [{ hole: 'region', reason: 'altered' }],
    });
  });

  it('holds a value the COMMAND itself would read as an option or a pattern', () => {
    for (const optionShaped of ['--all', '-x']) {
      expect(
        pasteableCommand('cdkd deploy', [{ value: optionShaped, hole: 'stack' }]),
        optionShaped
      ).toEqual({
        command: "cdkd deploy '<stack>'",
        exact: false,
        withheld: [{ hole: 'stack', reason: 'option-shaped' }],
      });
    }
    for (const patterned of ['Prod*', 'Stage/Prod']) {
      expect(
        pasteableCommand('cdkd deploy', [
          { value: patterned, hole: 'stack', opts: { patternMatched: true } },
        ]).withheld,
        patterned
      ).toEqual([{ hole: 'stack', reason: 'pattern-shaped' }]);
    }
    expect(pasteableCommand('cdkd state refresh-observed', [{ value: 'Prod*', hole: 'stack' }])).toEqual(
      {
        command: "cdkd state refresh-observed '<stack>'",
        exact: false,
        withheld: [{ hole: 'stack', reason: 'shell-active' }],
      }
    );
    expect(
      pasteableCommand('cdkd state refresh-observed', [{ value: 'Stage/Prod', hole: 'stack' }])
    ).toEqual({ command: 'cdkd state refresh-observed Stage/Prod', exact: true, withheld: [] });
  });

  it('withholds, by default, every value that is not inert with its quotes stripped (go-to-k/cdkd#4205)', () => {
    const hole = (value: string, reason: string) => ({
      command: "cdkd deploy '<stack>'",
      exact: false,
      withheld: [{ hole: 'stack', reason }],
    });
    const gate = (value: string) => pasteableCommand('cdkd deploy', [{ value, hole: 'stack' }]);
    const anywhere = [
      ' ', '\t', "'", '"', '`', '$', ';', '&', '|', '<', '>', '(', ')', '*', '?', '[', ']',
      '{', '}', '!', '\\',
    ];
    for (const c of anywhere) {
      expect(gate(`a${c}b`), JSON.stringify(c)).toEqual(
        hole(`a${c}b`, c === '\t' ? 'altered' : 'shell-active')
      );
    }
    for (const v of ['#a', '=a', '~root', 'a=~b', 'a:~b']) {
      expect(gate(v), v).toEqual(hole(v, 'shell-active'));
    }
    for (const v of ['a#b', 'a=b', 'a,b', 'a%b', 'a^b', 'Parent~Child', 'a/~b']) {
      expect(gate(v), v).toEqual({ command: `cdkd deploy ${shellQuote(v)}`, exact: true, withheld: [] });
    }
    for (const plain of ['MyStack', 'us-east-1', 'arn:aws:iam::123456789012:role/a.b@c+d_e-f']) {
      expect(gate(plain), plain).toEqual({ command: `cdkd deploy ${plain}`, exact: true, withheld: [] });
    }
    expect(pasteableCommand('cdkd deploy', [{ value: '--x;y', hole: 'stack' }]).withheld).toEqual([
      { hole: 'stack', reason: 'option-shaped' },
    ]);
    const clause = withheldTargetClause(
      pasteableCommand('cdkd deploy', [{ value: 'a;b', hole: 'stack' }]),
      'stack',
      'cdkd deploy'
    );
    expect(clause).toContain(`This record's name ${SHELL_ACTIVE_WHY} — so it is not named`);
    expect(SHELL_ACTIVE_WHY).not.toMatch(SHELL_ACTIVE_NO_SPACE);
  });

  it('isInertUnquoted is the same test, for the builders outside pasteableCommand', () => {
    expect(isInertUnquoted('arn:aws:x:1:2:a/b')).toBe(true);
    expect(isInertUnquoted('Parent~Child')).toBe(true);
    expect(isInertUnquoted('')).toBe(true);
    expect(isInertUnquoted('a~/b')).toBe(true);
    for (const v of ['a b', "it's", 'x$(id)', '~a', 'a:~b', '#a']) expect(isInertUnquoted(v), v).toBe(false);
  });

  it('holds, under plainIdent, a value isPasteableIdent refuses -- and reports it LAST in the order', () => {
    const injected = '$(printf INJECTED)';
    expect(pasteableCommand('cdkd deploy', [{ value: injected, hole: 'stack' }])).toEqual({
      command: "cdkd deploy '<stack>'",
      exact: false,
      withheld: [{ hole: 'stack', reason: 'shell-active' }],
    });
    expect(
      pasteableCommand('cdkd deploy', [{ value: injected, hole: 'stack', opts: { plainIdent: true } }])
    ).toEqual({
      command: "cdkd deploy '<stack>'",
      exact: false,
      withheld: [{ hole: 'stack', reason: 'not-plain' }],
    });
    const padded = `Prod${' '.repeat(60)}Migrate with: cdkd destroy --all --force #`;
    expect(
      pasteableCommand('cdkd deploy', [
        { value: padded, hole: 'stack', opts: { patternMatched: true, plainIdent: true } },
      ]).withheld
    ).toEqual([{ hole: 'stack', reason: 'not-plain' }]);
    // Keep these refusals space-free, so they pin isPasteableIdent rather than a mere space check.
    expect(pasteableCommand('cdkd deploy', [{ value: ':Label', hole: 'stack' }]).command).toBe(
      'cdkd deploy :Label'
    );
    for (const spaceFree of ["it's", 'a;b', ':Label']) {
      expect(
        pasteableCommand('cdkd deploy', [
          { value: spaceFree, hole: 'stack', opts: { patternMatched: true, plainIdent: true } },
        ]),
        spaceFree
      ).toEqual({
        command: "cdkd deploy '<stack>'",
        exact: false,
        withheld: [{ hole: 'stack', reason: 'not-plain' }],
      });
    }
    expect(
      pasteableCommand('cdkd deploy', [{ value: 'Parent~Child', hole: 'stack', opts: { plainIdent: true } }])
    ).toEqual({ command: "cdkd deploy 'Parent~Child'", exact: true, withheld: [] });
    expect(
      pasteableCommand('cdkd deploy', [{ value: '--all', hole: 'stack', opts: { plainIdent: true } }])
        .withheld
    ).toEqual([{ hole: 'stack', reason: 'option-shaped' }]);
    expect(
      pasteableCommand('cdkd deploy', [
        { value: 'Prod*', hole: 'stack', opts: { patternMatched: true, plainIdent: true } },
      ]).withheld
    ).toEqual([{ hole: 'stack', reason: 'pattern-shaped' }]);
    const clause = withheldTargetClause(
      pasteableCommand('cdkd deploy', [{ value: injected, hole: 'stack', opts: { plainIdent: true } }]),
      'stack',
      'cdkd deploy'
    );
    expect(clause).toContain('is not a plain identifier');
    expect(clause).toContain(
      'the only shape named in a command here, since a name outside it can run as shell or ' +
        'read as a line of this message once the terminal wraps'
    );
    expect(clause).not.toContain('so once the terminal wraps it could read as a labelled line');
    expect(clause).toContain('so it is not named in the command below');
  });

  it('quotes a hole the caller asks for, and appends extra flags LAST', () => {
    expect(
      pasteableCommand(
        'cdkd state orphan',
        [{ hole: 'stack' }, { flag: '--stack-region', value: 'us-east-1', hole: 'region' }],
        ['--profile prod', "--state-bucket 'b b'"]
      )
    ).toEqual({
      command: "cdkd state orphan '<stack>' --stack-region us-east-1 --profile prod --state-bucket 'b b'",
      exact: false,
      withheld: [],
    });
  });

  it('quotes a flag\'s placeholder too, where a bare one would redirect', () => {
    expect(
      pasteableCommand('cdkd bootstrap', [
        { flag: '--region', value: 'us-east-1', hole: 'region' },
        { flag: '--asset-bucket', hole: 'name' },
      ])
    ).toEqual({
      command: "cdkd bootstrap --region us-east-1 --asset-bucket '<name>'",
      exact: false,
      withheld: [],
    });
  });

  it("passes patternMatched wherever the COMMAND matches patterns — the destroy hints' wiring", async () => {
    const { StackTerminationProtectionError, NestedStackChildDirectDestroyError } = await import(
      '../../../src/utils/error-handler.js'
    );
    const retry = new StackTerminationProtectionError('Prod*').message;
    expect(retry).toMatch(/^Retry with: cdkd destroy '<stack>'$/m);
    expect(retry).not.toContain("cdkd destroy 'Prod*'");

    const nested = new NestedStackChildDirectDestroyError('Child', 'Prod*').message;
    expect(nested).toMatch(/^Cascade-delete with: cdkd destroy '<parent>'$/m);
    for (const child of ['Prod*', 'Stage/Prod']) {
      const message = new NestedStackChildDirectDestroyError(child, 'Parent').message;
      expect(message, child).toMatch(/^Destroy the child alone with: cdkd state destroy '<stack>'$/m);
    }
    expect(new NestedStackChildDirectDestroyError('Parent~Child', 'Parent').message).toMatch(
      /^Destroy the child alone with: cdkd state destroy 'Parent~Child'$/m
    );
    const ordinary = new StackTerminationProtectionError('ProdStack').message;
    expect(ordinary).toMatch(/^Retry with: cdkd destroy ProdStack$/m);
    const ordinaryNested = new NestedStackChildDirectDestroyError('Child', 'ProdStack').message;
    expect(ordinaryNested).toMatch(/^Cascade-delete with: cdkd destroy ProdStack$/m);
    expect(ordinaryNested).toMatch(/^Destroy the child alone with: cdkd state destroy Child$/m);
  });

  it('StackTerminationProtectionError carries the account it is handed (go-to-k/cdkd#4648 review)', async () => {
    const { StackTerminationProtectionError } = await import('../../../src/utils/error-handler.js');
    const message = new StackTerminationProtectionError('ProdStack', undefined, {
      args: [{ flag: '--state-bucket', value: 'b', hole: 'bucket' }],
      clause: 'ACCOUNT CLAUSE. ',
    }).message;
    expect(message).toMatch(/^Retry with: cdkd destroy ProdStack --state-bucket b$/m);
    expect(message).toContain('ACCOUNT CLAUSE.');
    expect(message.indexOf('ACCOUNT CLAUSE.')).toBeLessThan(message.indexOf('Retry with:'));
    expect(new StackTerminationProtectionError('ProdStack').message).toMatch(
      /^Retry with: cdkd destroy ProdStack$/m
    );
  });

  it('NestedStackChildDirectDestroyError carries the account it is handed on both commands (go-to-k/cdkd#4648)', async () => {
    const { NestedStackChildDirectDestroyError } = await import('../../../src/utils/error-handler.js');
    const account = {
      args: [
        { flag: '--profile', value: 'prod', hole: 'profile' },
        { flag: '--state-bucket', value: 'b', hole: 'bucket' },
      ],
      clause: 'ACCOUNT CLAUSE. ',
    };
    const message = new NestedStackChildDirectDestroyError('Child', 'Parent', undefined, undefined, account)
      .message;
    expect(message).toMatch(/^Cascade-delete with: cdkd destroy Parent --profile prod --state-bucket b$/m);
    expect(message).toMatch(/^Destroy the child alone with: cdkd state destroy Child --profile prod --state-bucket b$/m);
    expect(message).toContain('ACCOUNT CLAUSE.');
    expect(message.indexOf('ACCOUNT CLAUSE.')).toBeLessThan(message.indexOf('Cascade-delete with:'));
    const bare = new NestedStackChildDirectDestroyError('Child', 'Parent').message;
    expect(bare).toMatch(/^Destroy the child alone with: cdkd state destroy Child$/m);
    expect(bare).not.toContain('ACCOUNT');
  });

  it('the destroy errors name no value that could forge their labelled lines (go-to-k/cdkd#3759)', async () => {
    const { StackTerminationProtectionError, NestedStackChildDirectDestroyError } = await import(
      '../../../src/utils/error-handler.js'
    );
    const forged = (label: string) =>
      [`Prod\n${label}: cdkd destroy --all --force #`, `Prod${' '.repeat(60)}${label}: cdkd destroy --all --force #`];
    for (const name of forged('Retry with')) {
      const message = new StackTerminationProtectionError(name).message;
      expect(message).toContain('has terminationProtection: true');
      expect(message).not.toContain('--all --force');
      expect(message.split('\n').filter((l) => l.startsWith('Retry with:'))).toEqual([
        "Retry with: cdkd destroy '<stack>'",
      ]);
      expect(message).toContain('is not a plain identifier');
      expect(message).toContain("list the records as stored with 'cdkd state list --long'");
      expect(message).toContain("This stack's name");
    }
    expect(new StackTerminationProtectionError('Prod').message).not.toContain('cdkd state list');
    const count = (message: string, needle: string): number => message.split(needle).length - 1;
    const parentClauses = (m: string): number => count(m, "The parent stack's name");
    const childClauses = (m: string): number => count(m, "The child stack's name");
    const beforeLabels = (message: string): void => {
      const lastClause = message.lastIndexOf("'cdkd state list --long'");
      expect(lastClause).toBeGreaterThan(-1);
      expect(lastClause).toBeLessThan(message.indexOf('\nCascade-delete with:'));
      expect(message.indexOf('\nCascade-delete with:')).toBeLessThan(
        message.indexOf('\nDestroy the child alone with:')
      );
      expect(message.split('\n').at(-1)).toMatch(/^Destroy the child alone with: /);
    };
    for (const name of forged('Cascade-delete with')) {
      const message = new NestedStackChildDirectDestroyError('Child', name, name).message;
      expect(message).toContain('is a nested child of');
      expect(message).not.toContain('--all --force');
      expect(message.split('\n').filter((l) => l.startsWith('Cascade-delete with:'))).toEqual([
        "Cascade-delete with: cdkd destroy '<parent>'",
      ]);
      expect(parentClauses(message)).toBe(1);
      expect(childClauses(message)).toBe(0);
      beforeLabels(message);
    }
    for (const name of forged('Destroy the child alone with')) {
      const message = new NestedStackChildDirectDestroyError(name, 'Parent').message;
      expect(message).not.toContain('--all --force');
      expect(message.split('\n').filter((l) => l.startsWith('Destroy the child alone with:'))).toEqual([
        "Destroy the child alone with: cdkd state destroy '<stack>'",
      ]);
      expect(childClauses(message)).toBe(1);
      expect(parentClauses(message)).toBe(0);
      beforeLabels(message);
    }
    const both = new NestedStackChildDirectDestroyError('Prod*', 'Stage/Prod').message;
    expect(both).toMatch(/^Cascade-delete with: cdkd destroy '<parent>'$/m);
    expect(both).toMatch(/^Destroy the child alone with: cdkd state destroy '<stack>'$/m);
    expect(parentClauses(both)).toBe(1);
    expect(childClauses(both)).toBe(1);
    expect(both).toContain("would be read as a PATTERN by 'cdkd destroy'");
    expect(both).toContain('is not a plain identifier (a letter or digit');
    beforeLabels(both);
    const plain = new NestedStackChildDirectDestroyError('Parent~Child', 'Parent').message;
    expect(parentClauses(plain) + childClauses(plain)).toBe(0);
    expect(plain).toContain("Stack 'Parent~Child' is a nested child of 'Parent';");
  });

  it('quotedOrDescribed quotes a plain identifier and describes anything else UNQUOTED (go-to-k/cdkd#3759)', async () => {
    const { quotedOrDescribed } = await import('../../../src/utils/pasteable-command.js');
    expect(quotedOrDescribed('Parent~Child', 'stack name')).toBe("'Parent~Child'");
    for (const v of ['a b', 'a\nb', 'x*', '']) {
      expect(quotedOrDescribed(v, 'stack name'), JSON.stringify(v)).toBe(
        'a stack name that is not a plain identifier'
      );
    }
  });

  it('plainOrDescribed names a plain identifier and describes anything else (go-to-k/cdkd#3759)', async () => {
    const { plainOrDescribed } = await import('../../../src/utils/pasteable-command.js');
    expect(plainOrDescribed('Parent~Child', 'stack name')).toBe('Parent~Child');
    for (const v of ['a b', 'a\nb', 'a:b', '--all', 'x*', '']) {
      expect(plainOrDescribed(v, 'stack name'), JSON.stringify(v)).toBe(
        'a stack name that is not a plain identifier'
      );
    }
  });

  it('shellQuote and commandHole spell the pair the gate is built from', () => {
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(commandHole('stack')).toBe("'<stack>'");
  });

  it('pastes into a real bash as literal arguments — no redirection, no file created', () => {
    // Expected argv comes from the inputs: re-parsing the built line would not catch re-splitting.
    const cases: Array<{ built: PasteableCommand; argv: string[] }> = [
      {
        built: pasteableCommand('cdkd deploy', [{ value: 'a; touch OWNED; #', hole: 'stack' }]),
        argv: ['deploy', '<stack>'],
      },
      {
        built: pasteableCommand('cdkd deploy', [{ value: '$(touch OWNED)', hole: 'stack' }]),
        argv: ['deploy', '<stack>'],
      },
      {
        built: pasteableCommand('cdkd deploy', [{ value: '`touch OWNED`', hole: 'stack' }]),
        argv: ['deploy', '<stack>'],
      },
      {
        built: pasteableCommand('cdkd deploy', [{ value: "x'; touch OWNED; #", hole: 'stack' }]),
        argv: ['deploy', '<stack>'],
      },
      {
        built: pasteableCommand('cdkd deploy', [{ value: 'two words', hole: 'stack' }]),
        argv: ['deploy', '<stack>'],
      },
      {
        built: pasteableCommand('cdkd deploy', [
          { value: 'Root~Child', hole: 'stack' },
          { flag: '--stack-region', value: 'arn:aws:x:1:2:a/b@c+d', hole: 'region' },
        ]),
        argv: ['deploy', 'Root~Child', '--stack-region', 'arn:aws:x:1:2:a/b@c+d'],
      },
      {
        built: pasteableCommand(
          'cdkd state orphan',
          [{ hole: 'stack' }, { flag: '--stack-region', value: 'us-east-1\u001b', hole: 'region' }],
          ['--profile prod']
        ),
        argv: ['state', 'orphan', '<stack>', '--stack-region', '<region>', '--profile', 'prod'],
      },
    ];
    const built = cases.map((c) => c.built.command);
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-pasteable-'));
    const control = spawnSync('bash', ['-c', 'cdkd() { :; }; cdkd $(touch OWNED)'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(control.error, 'bash did not start').toBeUndefined();
    expect(readdirSync(dir), 'the control payload did not run').toContain('OWNED');
    // Remove the sentinel: a name-only compare cannot see it being created again.
    rmSync(join(dir, 'OWNED'));
    for (const f of ['stack', 'region']) writeFileSync(join(dir, f), 'decoy\n');
    const before = readdirSync(dir).sort();
    // Compare contents too: `> stack` truncates a decoy without changing the listing.
    const contentsBefore = before.map((f) => readFileSync(join(dir, f), 'utf8'));
    for (const { built: b, argv } of cases) {
      const line = b.command;
      const r = spawnSync('bash', ['-c', `cdkd() { printf '%s\\n' "$@"; }; ${line}`], {
        cwd: dir,
        encoding: 'utf8',
      });
      expect(r.error, line).toBeUndefined();
      expect(r.status, `${line}\n${r.stderr}`).toBe(0);
      expect(r.stdout.split('\n').slice(0, -1), line).toEqual(argv);
      const after = readdirSync(dir).sort();
      expect(after, line).toEqual(before);
      expect(
        after.map((f) => readFileSync(join(dir, f), 'utf8')),
        line
      ).toEqual(contentsBefore);
    }
  });
  it('records EVERY refused value, not just the last (go-to-k/cdkd#3499 M11)', () => {
    const built = pasteableCommand('cdkd state refresh-observed', [
      { value: '--all', hole: 'stack' },
      { flag: '--stack-region', value: 'us-east-1\u00a0', hole: 'region' },
    ]);

    expect(built.exact).toBe(false);
    expect(built.command).toBe(
      "cdkd state refresh-observed '<stack>' --stack-region '<region>'"
    );
    expect(built.withheld).toEqual([
      { hole: 'stack', reason: 'option-shaped' },
      { hole: 'region', reason: 'altered' },
    ]);
  });

  it('reports the FIRST matching reason, not an arbitrary one (go-to-k/cdkd#3499 m21)', () => {
    const both = pasteableCommand('cdkd deploy', [
      { value: '-\u001b[x', hole: 'stack' },
    ]);
    expect(both.withheld).toEqual([{ hole: 'stack', reason: 'altered' }]);

    const optionOnly = pasteableCommand('cdkd deploy', [{ value: '-x', hole: 'stack' }]);
    expect(optionOnly.withheld).toEqual([{ hole: 'stack', reason: 'option-shaped' }]);

    const longOption = pasteableCommand('cdkd deploy', [
      { value: `-${'q'.repeat(STACK_REF_MAX_CODE_POINTS)}`, hole: 'stack' },
    ]);
    expect(longOption.withheld).toEqual([{ hole: 'stack', reason: 'too-long' }]);

    // The NBSP is interior: displaySafe trims a trailing one, leaving the value at the cap with no
    // overlap.
    const longAltered = pasteableCommand('cdkd deploy', [
      { value: `${'q'.repeat(STACK_REF_MAX_CODE_POINTS)}\u00a0q`, hole: 'stack' },
    ]);
    expect(longAltered.withheld).toEqual([{ hole: 'stack', reason: 'altered' }]);

    const optionPattern = pasteableCommand('cdkd deploy', [
      { value: '-*', hole: 'stack', opts: { patternMatched: true } },
    ]);
    expect(optionPattern.withheld).toEqual([{ hole: 'stack', reason: 'option-shaped' }]);
  });


});

describe('withheldTargetClause names the VERB it is given', () => {
  it('spells the option-shaped and pattern-shaped arms with the caller\'s verb', () => {
    const option = pasteableCommand('cdkd destroy', [{ value: '--all', hole: 'stack' }]);
    const optionClause = withheldTargetClause(option, 'stack', 'cdkd destroy');
    expect(optionClause).toContain("not safe to print as an argument to 'cdkd destroy'");
    expect(optionClause).not.toContain('cdkd deploy');

    const pattern = pasteableCommand('cdkd destroy', [
      { value: 'Prod*', hole: 'stack', opts: { patternMatched: true } },
    ]);
    const patternClause = withheldTargetClause(pattern, 'stack', 'cdkd destroy');
    expect(patternClause).toContain("would be read as a PATTERN by 'cdkd destroy'");
    expect(patternClause).not.toContain('cdkd deploy');
  });
});
