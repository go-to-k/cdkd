import { describe, expect, it } from 'vite-plus/test';
import { chmodSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandHole, pasteableCommand, shellQuote } from '../../../src/utils/pasteable-command.js';
import { displayIdent } from '../../../src/utils/display-safe.js';
import {
  malformedOrphansWarning,
  malformedOutputsWarning,
} from '../../../src/state/malformed-resources-bag.js';
import { buildProgram } from '../../../src/cli/program.js';
import {
  CDKD_TOP_LEVEL_COMMANDS,
  PASTE_CHILD_TIMEOUT_MS,
  PASTE_PAYLOADS,
  PASTE_SHELLS,
  CLAUSE_BREAK_PAYLOAD,
  PAYLOAD_SENTINEL,
  expectNoCommandBesideDisplay,
  expectRuntimeResidual,
  expectOnlyDisplayResidual,
  OPERATOR_FLIP,
  checkedDisplays,
  filesTouchedBy,
  lineStarts,
  pasteSpawnCount,
  segmentsOf,
  spanRun,
  spansThatRun,
  spansThatRunBesideTheDisplay,
  withPasteDir,
} from './paste-harness.js';

describe('pasteable messages — nothing runs at any granularity', () => {
  const PASTE_SITES = [
    'gated stack',
    'gated region',
    'holes',
    'malformedOutputsWarning',
    'malformedOrphansWarning',
  ];
  function messagesFor(payload: string): Array<{ label: string; message: string; expects: string }> {
    const gated = pasteableCommand('cdkd state show', [
      { value: payload, hole: 'stack' },
      { flag: '--stack-region', value: 'us-east-1', hole: 'region' },
    ]);
    const exact = pasteableCommand('cdkd state show', [
      { value: 'MyStack', hole: 'stack' },
      { flag: '--stack-region', value: payload, hole: 'region' },
    ]);
    return [
      {
        label: 'gated stack',
        message:
          `This record's name could not be read — inspect the object at that key.` +
          `\nInspect it with: ${gated.command}`,
        expects: `\nInspect it with: cdkd state show '<stack>' --stack-region us-east-1`,
      },
      {
        label: 'gated region',
        message: `The stack's region doesn't render exactly.\nInspect it with: ${exact.command}`,
        expects: `\nInspect it with: cdkd state show MyStack --stack-region '<region>'`,
      },
      {
        label: 'holes',
        message:
          `The record's identity is withheld.` +
          `\nInspect it with: cdkd state show ${commandHole('stack')} ` +
          `--stack-region ${commandHole('region')}`,
        expects: `\nInspect it with: cdkd state show '<stack>' --stack-region '<region>'`,
      },
      {
        label: 'malformedOutputsWarning',
        message: malformedOutputsWarning(payload, 'us-east-1'),
        expects: ` with: cdkd state show '<stack>' --stack-region us-east-1 --json`,
      },
      {
        label: 'malformedOrphansWarning',
        message: malformedOrphansWarning('MyStack', payload),
        expects: ` with: cdkd state show MyStack --stack-region '<region>' --json`,
      },
    ];
  }

  for (const { label, value } of PASTE_PAYLOADS) {
    it(`survives a ${label} payload at line, sentence and clause granularity`, () => {
      withPasteDir((dir) => {
        const messages = messagesFor(value);
        expect(messages.map((m) => m.label)).toEqual(PASTE_SITES);
        for (const { label: site, message, expects } of messages) {
          expect(message, `${site} did not render the command this case expects`).toContain(
            expects
          );
          expect(spansThatRun(message, dir), `${label} ran in ${site}`).toEqual([]);
        }
      });
    }, 120_000);
  }

  it('pastes SENTENCES and CLAUSES, not lines alone — the blind spot the issue measured', () => {
    // Bash only: zsh reads `(s)` as a glob qualifier and runs past the syntax error this case
    // relies on.
    const BASH_ONLY = { shells: ['bash'] } as const;
    withPasteDir((dir) => {
      const value = shellQuote('x$(touch OWNED)');
      const sentence = `The record's name is ${value} and it isn't readable.`;
      const secondLine = 'echo $(touch OWNED)';
      const twoLines = `Found 2 resource record(s)\n${secondLine}`;
      expect(filesTouchedBy(twoLines, dir, BASH_ONLY), 'the whole message must be inert').toEqual([]);
      expect(spansThatRun(twoLines, dir, BASH_ONLY)).toEqual([secondLine]);
      for (const terminator of ['.', '!', '?']) {
        const line = `Found 2 resource record(s) in this stack${terminator} ${sentence}`;
        expect(
          filesTouchedBy(line, dir, BASH_ONLY),
          `${terminator}: the whole line must be inert for this to pin anything`
        ).toEqual([]);
        expect(spansThatRun(line, dir, BASH_ONLY), terminator).toEqual([sentence]);
      }
      const wholeLine = `echo 'prefix. '$(touch OWNED)' suffix'`;
      expect(spansThatRun(wholeLine, dir, BASH_ONLY)).toEqual([wholeLine]);
      // The `: ` sits inside the quotes so no clause runs alone; only the sentence split extracts
      // this span.
      const sentenceOnly = `echo 'prefix: '$(touch OWNED)' suffix'`;
      expect(spansThatRun(`Found record(s). ${sentenceOnly}`, dir, BASH_ONLY)).toEqual([sentenceOnly]);
      const clause = `the record's name is ${value} and it isn't readable.`;
      for (const separator of [': ', ' — ', ' -- ']) {
        const joined = `Found 2 resource record(s)${separator}${clause}`;
        expect(filesTouchedBy(joined, dir, BASH_ONLY), JSON.stringify(separator)).toEqual([]);
        expect(spansThatRun(joined, dir, BASH_ONLY), JSON.stringify(separator)).toEqual([clause]);
      }
    });
  }, 120_000);

  it('pastes runs of consecutive LINES, which a quote opened on one line can join (go-to-k/cdkd#4133)', () => {
    withPasteDir((dir) => {
      const opens = "Resource it is gone; the owner's record";
      const closes = `holds the stack's value "x$(touch OWNED)".`;
      const straddle = `${opens}\n${closes}`;
      for (const shell of PASTE_SHELLS) {
        const only = { shells: [shell] } as const;
        expect(filesTouchedBy(opens, dir, only), `${shell}: line one alone`).toEqual([]);
        expect(filesTouchedBy(closes, dir, only), `${shell}: line two alone`).toEqual([]);
        expect(spansThatRun(straddle, dir, only), shell).toEqual([straddle]);
      }
      const BASH_ONLY = { shells: ['bash'] } as const;
      const three = `Found 2 resource record(s)\n${straddle}`;
      expect(filesTouchedBy(three, dir, BASH_ONLY), 'the whole message must be inert').toEqual([]);
      expect(spansThatRun(three, dir, BASH_ONLY)).toEqual([straddle]);
      const block = `${opens}\nwas read from the bucket\n${closes}`;
      for (const shell of PASTE_SHELLS) {
        expect(spansThatRun(block, dir, { shells: [shell] }), `${shell}: three lines`).toEqual([block]);
      }
      const four = `Found 2 resource record(s)\n${block}`;
      expect(filesTouchedBy(four, dir, BASH_ONLY), 'the four-line message must be inert').toEqual([]);
      expect(spansThatRun(four, dir, BASH_ONLY)).toEqual([block]);
    });
  }, 120_000);

  it('pastes the message after text ABOVE it that holds an unpaired quote (OPERATOR_FLIP, go-to-k/cdkd#4205)', () => {
    withPasteDir((dir) => {
      const message = `Nothing matched.\nInspect it with: cdkd state show ${shellQuote('x; touch OWNED; #')}`;
      const flipped = `${OPERATOR_FLIP}\n${message}`;
      for (const span of segmentsOf(message)) {
        if (span.startsWith(OPERATOR_FLIP)) continue;
        expect(filesTouchedBy(span, dir), span).toEqual([]);
      }
      expect(segmentsOf(message).has(flipped)).toBe(true);
      expect(spansThatRun(message, dir)).toEqual([flipped]);
      const three = 'a\nb\nc';
      expect([...segmentsOf(three)].filter((s) => s.startsWith(OPERATOR_FLIP))).toEqual([
        `${OPERATOR_FLIP}\na`,
        `${OPERATOR_FLIP}\na\nb`,
        `${OPERATOR_FLIP}\na\nb\nc`,
      ]);
      const v = "x'; touch OWNED; #";
      const display = `No stack ${JSON.stringify(v)} was found.`;
      expect(spansThatRun(display, dir)).toEqual([`${OPERATOR_FLIP}\n${display}`]);
      expect(spansThatRunBesideTheDisplay(display, dir, v)).toEqual([]);
      const sep = 'x; touch OWNED; #';
      const shown = `No stack ${JSON.stringify(sep)} was found.`;
      expect(spansThatRunBesideTheDisplay(shown, dir, sep)).toEqual([]);
      const commanded = `${shown}\nRun: cdkd deploy ${shellQuote(sep)}`;
      expect(spansThatRunBesideTheDisplay(commanded, dir, sep)).toEqual([`${OPERATOR_FLIP}\n${commanded}`]);
      const sub = 'x$(touch OWNED)';
      const stray =
        `Cause: AWS said "Invalid name; re-run with cdkd state show '${sub}' --json. ` +
        `Stack ${JSON.stringify(sub)} was refused.\nThe record's copy is kept.`;
      expect(filesTouchedBy(`${OPERATOR_FLIP}\n${stray}`, dir)).toContain('OWNED');
      expect(spansThatRunBesideTheDisplay(stray, dir, sub)).toContain(`${OPERATOR_FLIP}\n${stray}`);
      const strayPair = /"(?:[^"\\]|\\.)*"/.exec(stray)![0];
      expect(strayPair).toContain(shellQuote(sub));
      expect(() => spansThatRunBesideTheDisplay(stray, dir, sub, {}, [strayPair])).toThrow(
        /holds a command spelling of the value/
      );
      expect(() => spansThatRunBesideTheDisplay(stray, dir, sub, {}, ['"zzz"'])).toThrow(
        /is not a JSON display of the value/
      );
      const composite =
        `Cause: AWS said "Invalid name; re-run with cdkd import --resource 'L=${sub}' --json. ` +
        `Stack ${JSON.stringify(sub)} was refused.\nThe record's copy is kept.`;
      const compositePair = /"(?:[^"\\]|\\.)*"/.exec(composite)![0];
      expect(compositePair).not.toContain(shellQuote(sub));
      expect(() => checkedDisplays(sub, [compositePair])).toThrow(/holds a command spelling/);
      expect(checkedDisplays('Root', [JSON.stringify('cdkd/Root/state.json')])).toHaveLength(1);
      expect(() => checkedDisplays(sub, ['not json'])).toThrow(/is not a JSON display/);
      expect(checkedDisplays(sub, [JSON.stringify(`cdkd/${sub}/state.json`)])).toHaveLength(1);
    });
  }, 120_000);

  it('starts a run of lines MID-LINE too, so a `(`-stopped line opening cannot hide a straddle (go-to-k/cdkd#4205 M1)', () => {
    const BASH_ONLY = { shells: ['bash'] } as const;
    withPasteDir((dir) => {
      const opens = "SkippedDelete (phys-1): the owner's record";
      const closes = `holds the stack's value "x$(touch OWNED)".`;
      const message = `${opens}\n${closes}`;
      expect(filesTouchedBy(message, dir, BASH_ONLY), 'the whole block must be inert').toEqual([]);
      expect(filesTouchedBy(opens, dir, BASH_ONLY)).toEqual([]);
      expect(filesTouchedBy(closes, dir, BASH_ONLY)).toEqual([]);
      const midLine = `the owner's record\n${closes}`;
      expect(segmentsOf(message).has(midLine)).toBe(true);
      expect(spansThatRun(message, dir, BASH_ONLY)).toEqual([midLine]);
      for (const brk of ['. ', ': ', ' — ', ' -- ']) {
        expect(lineStarts(`a (b)${brk}c`), JSON.stringify(brk)).toEqual([5 + brk.length]);
      }
      expect(lineStarts('a (b): ')).toEqual([]);
    });
  }, 120_000);

  it('the block rule accepts a block with no command and refuses each command shape beside a display', () => {
    const v = 'x$(touch OWNED)';
    const refuses = (message: string): void =>
      expect(() => expectNoCommandBesideDisplay(message, v), message).toThrow(
        /also carries a pasteable command/
      );
    const refusesFor = (message: string, value: string): void =>
      expect(() => expectNoCommandBesideDisplay(message, value), message).toThrow(
        /also carries a pasteable command/
      );
    expectNoCommandBesideDisplay(`Nothing is recorded for ${JSON.stringify(v)}.`, v);
    expectNoCommandBesideDisplay("Run 'cdkd deploy' to deploy it.", v);
    expectNoCommandBesideDisplay(`cdkd records ${JSON.stringify(v)} as the name.`, v);
    refuses(`Nothing to roll back for ${JSON.stringify(v)}. Run 'cdkd deploy' to deploy it.`);
    refuses(`Events for ${JSON.stringify(v)} are recorded by 'cdkd deploy'.`);
    refuses(`Nothing to roll back for ${v}; run cdkd rollback.`);
    refuses(`No file at ${JSON.stringify(`cdkd/${v}/state.json`)}: aws s3 ls it.`);
    refuses(`No ${JSON.stringify(v)} here. Retry with '--force'.`);
    refuses(`No ${JSON.stringify(v)} here. Retry with --force.`);
    refuses(`No ${JSON.stringify(v)} here: --resource=x`);
    refuses(`No ${JSON.stringify(v)} here: --force`);
    refuses(`No ${JSON.stringify(v)} here: \`cdkd deploy x`);
    refuses(`No ${JSON.stringify(v)} here (cdkd deploy x`);
    refuses(`No ${JSON.stringify(v)} here: run --force\` now`);
    const rawOnly = `Nothing for x"$(touch OWNED). Run 'cdkd deploy'.`;
    expect(rawOnly.includes(JSON.stringify('x"$(touch OWNED)').slice(1, -1))).toBe(false);
    expect(() => expectNoCommandBesideDisplay(rawOnly, 'x"$(touch OWNED)')).toThrow(
      /also carries a pasteable command/
    );
    const quoted = 'x"$(touch OWNED)';
    const escapedOnly = `Nothing for ${JSON.stringify(quoted)}. Run 'cdkd deploy'.`;
    expect(escapedOnly.includes(quoted)).toBe(false);
    expect(() => expectNoCommandBesideDisplay(escapedOnly, quoted)).toThrow(
      /also carries a pasteable command/
    );
    expectNoCommandBesideDisplay(`${JSON.stringify(v)} -- mycdkd deploy x`, v);
    expectNoCommandBesideDisplay(`${JSON.stringify(v)} -- cdkd deployment x`, v);
    expectNoCommandBesideDisplay(`${JSON.stringify(v)} -- see aws-docs x`, v);
    expectNoCommandBesideDisplay(`${JSON.stringify(v)} -- a x--force flag`, v);
    const shown = JSON.stringify(v);
    refuses(`cdkd deploy x, and then ${shown}`);
    for (const open of [' ', '\t', '\n', "'", '"', '`', '(']) refuses(`x${open}cdkd deploy y ${shown}`);
    refuses(`${shown} x cdkd deploy`);
    for (const close of [' ', '\t', '\n', "'", '"', '=', '`', '.', ',', ';', ':', ')']) {
      refuses(`${shown} x --force${close}z`);
    }
    refuses(`${shown} x aws logs describe-log-groups`);
    refuses(`${shown} x aws service-quotas list-x`);
    refuses(`${shown} x aws s3api list-objects-v2`);
    expectNoCommandBesideDisplay(`${shown} lives in the aws account.`, v);
    refuses(`${shown} x cdkd  deploy`);
    refuses(`${shown} x cdkd\tdeploy`);
    refuses(`${shown} x aws\ts3  ls`);
    refuses(`${shown} x --stack-region z`);
    expectNoCommandBesideDisplay(
      `No stack ${shown} was found.\nRun 'cdkd state list' to see available stacks.`,
      v
    );
    refuses(`No stack ${shown} was found. Run 'cdkd state list' to see available stacks.`);
    for (const payload of [...PASTE_PAYLOADS, CLAUSE_BREAK_PAYLOAD]) {
      expect(payload.value, payload.label).toContain(PAYLOAD_SENTINEL);
    }
    const multi = 'x\n$(touch OWNED)';
    expectNoCommandBesideDisplay(`Stack ${multi} not found.\nNext: cdkd deploy`, multi);
    refusesFor(`Stack ${multi} not found; run cdkd deploy`, multi);
    const long = 'x$(touch OWNED)-long';
    expectNoCommandBesideDisplay('Stack x$(touch OWNED) [cut] not found', long);
    // The value has no sentinel and holds a `"`, so raw and escaped forms differ and each case
    // reaches one arm.
    refusesFor('Nothing for x"$(id). Run cdkd deploy', 'x"$(id)');
    refusesFor('Nothing for "x\\"$(id)". Run cdkd deploy', 'x"$(id)');
    expectNoCommandBesideDisplay('Nothing for "x$(id)" here.\nRun: cdkd deploy # touch OWNED', 'x$(id)');
    refusesFor(`Stack ${JSON.stringify(long)} not found.\nRun: cdkd deploy "x$(touch OWNED)-lo…"`, long);
    for (const command of CDKD_TOP_LEVEL_COMMANDS) refuses(`${JSON.stringify(v)} -- cdkd ${command} x`);
    expect([...CDKD_TOP_LEVEL_COMMANDS].sort()).toEqual(
      buildProgram()
        .commands.map((c) => c.name())
        .sort()
    );
  });

  it('the per-block helper refuses a span that runs a stubbed verb and a boundary-less display', () => {
    withPasteDir((dir) => {
      const hostile = 'x$(touch OWNED)';
      for (const ran of [
        `cdkd state show "${hostile}"`,
        `command cdkd state show "${hostile}"`,
        `aws s3 ls "${hostile}"`,
      ]) {
        expect(() => expectRuntimeResidual(ran, dir, hostile), ran).toThrow(
          /also ran a stubbed cdkd \/ aws/
        );
      }
      const ownLine = `No stack "${hostile}" was found.\ncdkd state list`;
      expectOnlyDisplayResidual(ownLine, dir, hostile);
      const joinedOnly = `The owner's record\nholds "${hostile}" (us-east-1) and it's gone; touch OTHER`;
      for (const line of joinedOnly.split('\n')) expect(filesTouchedBy(line, dir), line).toEqual([]);
      expect(filesTouchedBy(joinedOnly, dir)).toContain('OTHER');
      expect(() => expectRuntimeResidual(joinedOnly, dir, hostile)).toThrow(
        /runs more than pasting each alone/
      );
      const sameName = `The owner's record\nStack "${hostile}" is gone.\nholds it's; touch OWNED`;
      expect(() => expectRuntimeResidual(sameName, dir, hostile)).toThrow(
        /runs more than pasting each alone/
      );
      // ` # it's` is a comment in bash only, so line one acts alone there but stays in the zsh
      // join.
      if (PASTE_SHELLS.includes('zsh')) {
        const perShell = `Stack "${hostile}" gone # it's\nx'; touch OTHER`;
        expect(() => expectRuntimeResidual(perShell, dir, hostile)).toThrow(
          /runs more than pasting each alone/
        );
      }
      const joinedVerb = `Stack "${hostile}" gone.\nThe owner's record\nholds it's; cdkd destroy --force`;
      expect(() => expectRuntimeResidual(joinedVerb, dir, hostile)).toThrow(
        /runs more than pasting each alone/
      );
      const verbOnlyJoin = "The owner's record\nholds it's; cdkd destroy --force";
      expect(() => expectRuntimeResidual(verbOnlyJoin, dir, hostile)).toThrow(
        /runs more than pasting each alone/
      );
      // `x(N)` is a bash syntax error but a zsh glob qualifier, so only zsh runs the verb.
      if (PASTE_SHELLS.includes('zsh')) {
        const zshOnlyVerb = `cdkd deploy "${hostile}" x(N)`;
        expect(filesTouchedBy(zshOnlyVerb, dir, { shells: ['bash'] })).toEqual([]);
        expect(() => expectRuntimeResidual(zshOnlyVerb, dir, hostile)).toThrow(
          /also ran a stubbed cdkd \/ aws/
        );
      }
      const argument = `Could not lock "${hostile}" -- see cdkd force-unlock`;
      expect(expectRuntimeResidual(argument, dir, hostile).length).toBeGreaterThan(0);
      const commandRan =
        `This file's key is unreadable — run 'cdkd state show ${hostile}' if it's yours.`;
      expect(() => expectRuntimeResidual(commandRan, dir, hostile)).toThrow(/JSON boundary/);
      const separator = 'x; touch OWNED; #';
      const bareRan = `Cannot adopt SSM parameter ${separator} from an ARN.`;
      expect(() => expectRuntimeResidual(bareRan, dir, separator)).toThrow(/JSON boundary/);
      const elsewhere = `Cannot adopt SSM parameter ${separator} from "an ARN".`;
      expect(() => expectRuntimeResidual(elsewhere, dir, separator)).toThrow(/JSON boundary/);
      const flanked = `Key "a" holds ${hostile} at "b"`;
      expect(() => expectRuntimeResidual(flanked, dir, hostile)).toThrow(/JSON boundary/);
      expect(filesTouchedBy('rm region', dir)).toEqual(['region']);
      // Keep `<region` as input: a `>` target would re-create the decoy and hide a missing
      // re-seed.
      expect(filesTouchedBy('cdkd state show <region> stack', dir)).toEqual(['stack']);
      expect(filesTouchedBy('cdkd state show <stack> region', dir)).toEqual(['region']);
      const hook = join(dir, 'envhook.sh');
      writeFileSync(hook, 'touch OWNED\n', 'utf8');
      const priorBashEnv = process.env['BASH_ENV'];
      process.env['BASH_ENV'] = hook;
      try {
        expect(filesTouchedBy('true', dir)).toEqual([]);
      } finally {
        if (priorBashEnv === undefined) delete process.env['BASH_ENV'];
        else process.env['BASH_ENV'] = priorBashEnv;
        rmSync(hook, { force: true });
      }
      const split = 'x$(touch OWNED): y';
      expect(() => expectRuntimeResidual(`Found record(s): Key ${split}`, dir, split)).toThrow(
        /JSON boundary/
      );
      const twice = `Key "${hostile}" also ${hostile}`;
      expect(() => expectRuntimeResidual(twice, dir, hostile)).toThrow(/outside a JSON boundary/);
      const invalidBeside = `Key "${hostile}" also "\\q ${hostile}"`;
      expect(() => expectRuntimeResidual(invalidBeside, dir, hostile)).toThrow(
        /outside a JSON boundary/
      );
      for (const escaped of ['x"$(touch OWNED)', 'x\\$(touch OWNED)']) {
        const bounded = `State file ${JSON.stringify(`cdkd/${escaped}/state.json`)} is not valid JSON.`;
        expect(expectRuntimeResidual(bounded, dir, escaped), escaped).toEqual([bounded]);
      }
      expect(filesTouchedBy('echo hi > ~/OWNED', dir)).toEqual(['OWNED']);
      // Derive the child's sleep and the bound from the harness timeout; a fixed sleep can make
      // the bound vacuous.
      const bound = PASTE_CHILD_TIMEOUT_MS + 4_500;
      const childSeconds = Math.ceil(bound / 1_000) + 3;
      expect(childSeconds * 1_000).toBeGreaterThan(bound);
      expect(() => filesTouchedBy(`sleep ${childSeconds}`, dir)).toThrow(/hung/);
      const started = Date.now();
      expect(() => filesTouchedBy(`trap '' TERM; sleep ${childSeconds}`, dir)).toThrow(/hung/);
      expect(Date.now() - started).toBeLessThan(bound);
      const accepted = `State file "cdkd/${hostile}/state.json" is not valid JSON.`;
      expect(expectRuntimeResidual(accepted, dir, hostile)).toEqual([accepted]);
    });
  }, 120_000);

  it('the harness refuses a span outside its isolation, and a child that died by a signal', () => {
    expect(() => filesTouchedBy('true', tmpdir())).toThrow(/only inside withPasteDir/);
    withPasteDir((dir) => {
      expect(() => filesTouchedBy('kill -KILL $$', dir)).toThrow(/killed/);
    });
  }, 120_000);

  it('expectOnlyDisplayResidual runs the per-line block rule by default, and an opt-out must name its row', () => {
    const v = 'x$(touch OWNED)';
    const joined = `No stack ${JSON.stringify(v)} was found. Run 'cdkd state list'.`;
    const split = `No stack ${JSON.stringify(v)} was found.\nRun 'cdkd state list'.`;
    withPasteDir((dir) => {
      expect(() => expectOnlyDisplayResidual(joined, dir, v)).toThrow(/also carries a pasteable command/);
      expect(expectOnlyDisplayResidual(split, dir, v).length).toBeGreaterThan(0);
      expect(
        expectOnlyDisplayResidual(joined, dir, v, { unfixedS1Row: 'go-to-k/cdkd#3950 self-test row' }).length
      ).toBeGreaterThan(0);
      expect(() => expectOnlyDisplayResidual(joined, dir, v, { unfixedS1Row: 'some row' })).toThrow(
        /names its go-to-k\/cdkd#3950 row/
      );
      expect(() =>
        expectOnlyDisplayResidual(joined, dir, v, { unfixedS1Row: 'go-to-k/cdkd#39500 row' })
      ).toThrow(/names its go-to-k\/cdkd#3950 row/);
      expect(() =>
        expectOnlyDisplayResidual(split, dir, v, { unfixedS1Row: 'go-to-k/cdkd#3950 fixed row' })
      ).toThrow(/no longer violates the block rule/);
    });
  }, 120_000);

  it('a nested withPasteDir leaves the outer call isolated, even when the inner one throws', () => {
    withPasteDir((outer) => {
      expect(() =>
        withPasteDir(() => {
          throw new Error('inner failure');
        })
      ).toThrow('inner failure');
      withPasteDir((inner) => {
        expect(filesTouchedBy('true', inner)).toEqual([]);
      });
      expect(filesTouchedBy('true', outer)).toEqual([]);
      expect(
        filesTouchedBy('[ "$(type -P cdkd)" -ef "$HOME/../bin/cdkd" ] && touch OWNED', outer)
      ).toEqual(['OWNED']);
    });
  }, 120_000);

  it('serves a repeated span from the cache only inside one call, and only from the seeded decoys', () => {
    const spawnsOf = (run: () => void): number => {
      const start = pasteSpawnCount();
      run();
      return pasteSpawnCount() - start;
    };
    const shells = PASTE_SHELLS.length;
    withPasteDir((dir) => {
      expect(spawnsOf(() => expect(filesTouchedBy('touch OWNED', dir)).toEqual(['OWNED']))).toBe(shells);
      expect(spawnsOf(() => expect(filesTouchedBy('touch OWNED', dir)).toEqual(['OWNED']))).toBe(0);
      expect(spawnsOf(() => expect(spanRun('cdkd state show x', dir, {})).toEqual({ touched: [], verbRan: true }))).toBe(shells);
      expect(spawnsOf(() => expect(spanRun('cdkd state show x', dir, {})).toEqual({ touched: [], verbRan: true }))).toBe(0);
      expect(spawnsOf(() => filesTouchedBy('true', dir))).toBe(shells);
      writeFileSync(join(dir, 'planted'), 'x\n', 'utf8');
      try {
        expect(spawnsOf(() => expect(filesTouchedBy('true', dir)).toEqual([]))).toBe(shells);
      } finally {
        rmSync(join(dir, 'planted'));
      }
      const region = join(dir, 'region');
      const seeded = readFileSync(region, 'utf8');
      writeFileSync(region, 'changed\n', 'utf8');
      try {
        expect(spawnsOf(() => expect(filesTouchedBy('true', dir)).toEqual([]))).toBe(shells);
      } finally {
        writeFileSync(region, seeded, 'utf8');
      }
      expect(spawnsOf(() => filesTouchedBy('true', dir))).toBe(0);
      const seededMode = statSync(region).mode & 0o7777;
      chmodSync(region, 0o444);
      try {
        expect(spawnsOf(() => filesTouchedBy('true', dir))).toBe(shells);
      } finally {
        chmodSync(region, seededMode);
      }
      expect(spawnsOf(() => filesTouchedBy('true', dir))).toBe(0);
      const killed = 'kill -KILL $$';
      expect(spawnsOf(() => expect(() => filesTouchedBy(killed, dir)).toThrow(/killed/))).toBeGreaterThan(0);
      expect(spawnsOf(() => expect(() => filesTouchedBy(killed, dir)).toThrow(/killed/))).toBeGreaterThan(0);
      withPasteDir((inner) => {
        expect(spawnsOf(() => filesTouchedBy('true', inner))).toBe(shells);
      });
      expect(spawnsOf(() => filesTouchedBy('true', dir))).toBe(0);
    });
    withPasteDir((dir) => {
      expect(spawnsOf(() => filesTouchedBy('true', dir))).toBe(shells);
    });
    expect(spawnsOf(() => withPasteDir(() => undefined))).toBe(0);
  }, 120_000);

  it('records what displayIdent costs in a pasted span — it is a DISPLAY boundary, not a shell one', () => {
    withPasteDir((dir) => {
      const hostile = 'x$(touch OWNED)';

      const viaDisplay =
        `Repair with: cdkd import ${commandHole('stack')} --resource ` +
        `${displayIdent(hostile, { maxCodePoints: 255 })}=${commandHole('physicalId')} --force`;
      expect(filesTouchedBy(viaDisplay, dir), 'displayIdent inside a COMMAND is live').toContain(
        'OWNED'
      );
      const viaGate =
        `Repair with: ${
          pasteableCommand('cdkd import', [
            { hole: 'stack' },
            { flag: '--resource', value: hostile, hole: 'logicalId' },
          ]).command
        }=${commandHole('physicalId')} --force`;
      expect(filesTouchedBy(viaGate, dir), 'the gated form must be inert').toEqual([]);
      expect(viaGate).toContain(`--resource '<logicalId>'`);
      expect(viaDisplay).toContain(`--resource "x$(touch OWNED)"`);

      expect(
        filesTouchedBy(`The record name is ${displayIdent(hostile)} and it is unreadable.`, dir)
      ).toContain('OWNED');
      expect(
        filesTouchedBy(
          `The record's name is ${displayIdent("x'$(touch OWNED) #")} and it could not be read.`,
          dir
        )
      ).toContain('OWNED');
    });
  }, 120_000);

  it('records what shape C costs, so the prose rule is not folklore', () => {
    withPasteDir((dir) => {
      const value = shellQuote('x$(touch OWNED)');
      const noApostrophe = filesTouchedBy(`The record name is ${value} and it is unreadable.`, dir);
      expect(noApostrophe, 'quoting alone holds when the parity is even').toEqual([]);

      // Needs two apostrophes: with one, the line is incomplete and bash refuses it, which only
      // looks safe.
      const withApostrophe = filesTouchedBy(
        `The record's name is ${value} and it isn't readable.`,
        dir
      );
      expect(
        withApostrophe,
        'shape C did not reproduce — the parity flip is what this rule is about'
      ).toContain('OWNED');
    });
  }, 120_000);
});
