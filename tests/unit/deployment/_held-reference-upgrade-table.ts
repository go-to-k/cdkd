/** The rows of `held-reference-main-records-9209.test.ts`, shared with what wrote its records. */
import { PUBLIC, SECRET, SHORT, type Bag } from './_held-reference-harness.js';
import type { World } from './_held-reference-world.js';

type Wrap = (read: unknown) => unknown;
const b64: Wrap = (r) => ({ 'Fn::Base64': r });
const join: Wrap = (r) => ({ 'Fn::Join': ['-', ['z', r]] });
const sub: Wrap = (r) => ({ 'Fn::Sub': ['z${V}', { V: r }] });
const split: Wrap = (r) => ({
  'Fn::Select': [1, { 'Fn::Split': ['|', { 'Fn::Join': ['|', ['x', r]] }] }],
});
const besideNoEcho: Wrap = (r) => ({ 'Fn::Join': ['-', [{ Ref: 'N' }, r]] });
const branch: Wrap = (r) => ({ 'Fn::If': ['Yes', r, 'no'] });

export const SHAPES: Record<string, Wrap> = {
  none: (r) => r,
  b64,
  join,
  sub,
  split,
  select: (r) => ({ 'Fn::Select': [1, ['x', r]] }),
  if: branch,
  map: (r) => ({ 'Fn::FindInMap': ['M', 'a', 'none', { DefaultValue: r }] }),
  'b64(sub)': (r) => b64(sub(r)),
  'b64(join)': (r) => b64(join(r)),
  'b64(split)': (r) => b64(split(r)),
  'b64(if)': (r) => b64(branch(r)),
  'sub(b64)': (r) => sub(b64(r)),
  'join(b64)': (r) => join(b64(r)),
  'join(NoEcho)': besideNoEcho,
  'b64(join(NoEcho))': (r) => b64(besideNoEcho(r)),
};
export const SOURCES: Record<string, (text: string) => unknown> = {
  Ref: () => ({ Ref: 'P' }),
  mapping: () => ({ 'Fn::FindInMap': ['M', 'a', 'b'] }),
  placeholder: () => ({ 'Fn::Sub': 'y${P}' }),
  inline: (text) => text,
};
/** The scripts start the reference at each byte of a base64 group. */
export const TEXTS: Record<string, (token: string) => string> = {
  bare: (t) => t,
  script0: (t) => `#!/bin/sh\nexport PWD=${t}\n`,
  script1: (t) => `#!/bin/sh\nexport PWDS=${t}\n`,
  script2: (t) => `#!/bin/sh\nexport PASSW=${t}\n`,
};
export const MOVES: Record<string, [string, string]> = {
  same: [SECRET, SECRET],
  'to another secret': [SECRET, SHORT],
  'to public': [SECRET, PUBLIC],
  'from public': [PUBLIC, SECRET],
  'public, same': [PUBLIC, PUBLIC],
};
export const KINDS: Record<string, { type: string; key: string }> = {
  mutable: { type: 'AWS::Lambda::Function', key: 'Environment' },
  'create-only': { type: 'AWS::AutoScaling::LaunchConfiguration', key: 'UserData' },
};
export const LEVELS = ['the stack', "a child's own", 'a child given it', 'a child given the string'];

/** What wrote a record: `reported` and `usable` say whether AWS reports the key and KMS answers. */
export interface Writer {
  level: string;
  shape: string;
  source: string;
  text: string;
  from: 'secret' | 'public';
  kind: string;
  reported: boolean;
  usable: boolean;
}

export const WRITERS: Writer[] = [];
for (const level of LEVELS) {
  for (const shape of Object.keys(SHAPES)) {
    for (const from of ['secret', 'public'] as const) {
      for (const kind of Object.keys(KINDS)) {
        const at = WRITERS.length;
        const turn = at + Math.floor(at / 4) + Math.floor(at / 64);
        const source = Object.keys(SOURCES)[turn % 4]!;
        const text = Object.keys(TEXTS)[(turn + Math.floor(at / 16)) % 4]!;
        // Beside a NoEcho value both decide what can be compared.
        const settings = shape.includes('NoEcho')
          ? [true, false].flatMap((reported) => [true, false].map((usable) => ({ reported, usable })))
          : [{ reported: turn % 3 !== 0, usable: turn % 5 !== 0 }];
        for (const setting of settings) {
          WRITERS.push({
            level,
            shape,
            source,
            text: source === 'placeholder' ? 'bare' : text,
            from,
            kind,
            ...setting,
          });
        }
      }
    }
  }
}

export const movesOf = (writer: Writer): string[] =>
  Object.keys(MOVES).filter((move) => (MOVES[move]![0] === SECRET) === (writer.from === 'secret'));

const held = (text: string): Bag => ({
  Parameters: {
    P: { Type: 'String', Default: text },
    N: { Type: 'String', NoEcho: true, Default: 'hidden-literal-x' },
  },
  Mappings: { M: { a: { b: text } } },
  Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
});

export function templateOf(world: World, row: Writer, token: string): Bag {
  const text = TEXTS[row.text]!(token);
  const wrap = SHAPES[row.shape]!;
  const read = SOURCES[row.source]!(text);
  const { type } = KINDS[row.kind]!;
  const resources = (value: unknown): Bag => ({
    F: {
      Type: type,
      Properties:
        row.kind === 'mutable'
          ? { Environment: { Variables: { B: value } } }
          : { UserData: value, ImageId: 'ami-1' },
    },
  });
  if (row.level === 'the stack') return { ...held(text), Resources: resources(wrap(read)) };
  if (row.level === "a child's own") {
    return {
      Resources: { C: world.nested({ ...held(text), Resources: resources(wrap(read)) }) },
    };
  }
  const isGiven = row.level === 'a child given it';
  const child = {
    ...(isGiven && held('unused')),
    Parameters: { Q: { Type: 'String' }, N: { Type: 'String', NoEcho: true } },
    Resources: resources(isGiven ? wrap({ Ref: 'Q' }) : { Ref: 'Q' }),
  };
  const given = { Q: isGiven ? read : wrap(read), N: { Ref: 'N' } };
  return { ...held(text), Resources: { C: world.nested(child, given) } };
}
