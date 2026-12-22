import { describe, it, expect, vi } from 'vite-plus/test';
import {
  coerceCfnBoolean,
  coerceCfnInteger,
  configBooleanRefusal,
  configIntegerRefusal,
  configStringRefusal,
  readConfigString,
  requireConfigArray,
  requireConfigObject,
  requireConfigString,
} from '../../../src/provisioning/config-shape.js';

const PATH = 'AWS::S3::Bucket VersioningConfiguration';

describe('readConfigString', () => {
  describe('rule 1: an absent container defaults', () => {
    it('returns the fallback for undefined', () => {
      expect(readConfigString(undefined, 'Status', 'Suspended', PATH)).toBe('Suspended');
    });

    it('returns the fallback for null', () => {
      expect(readConfigString(null, 'Status', 'Suspended', PATH)).toBe('Suspended');
    });
  });

  describe('rule 2: a present-but-non-object container is refused', () => {
    it('refuses a string', () => {
      expect(() => readConfigString('Enabled', 'Status', 'Suspended', PATH)).toThrow(
        /VersioningConfiguration must be an object \(got a string\)/
      );
    });

    it('refuses an array', () => {
      expect(() => readConfigString([{ Status: 'Enabled' }], 'Status', 'Suspended', PATH)).toThrow(
        /must be an object \(got an array\)/
      );
    });

    it('refuses a number and a boolean', () => {
      expect(() => readConfigString(1, 'Status', 'Suspended', PATH)).toThrow(/got a number/);
      expect(() => readConfigString(false, 'Status', 'Suspended', PATH)).toThrow(/got a boolean/);
    });

    it('names the container path, not the field, so the message points at the template', () => {
      expect(() => readConfigString('Enabled', 'Status', 'Suspended', PATH)).toThrow(
        /^AWS::S3::Bucket VersioningConfiguration must be an object/
      );
    });
  });

  describe('rule 3: an absent key defaults', () => {
    it('returns the fallback for an empty object', () => {
      expect(readConfigString({}, 'Status', 'Suspended', PATH)).toBe('Suspended');
    });

    it('returns the fallback when the key is explicitly undefined', () => {
      expect(readConfigString({ Status: undefined }, 'Status', 'Suspended', PATH)).toBe('Suspended');
    });

    it('ignores unrelated keys', () => {
      expect(readConfigString({ Other: 'x' }, 'Status', 'Suspended', PATH)).toBe('Suspended');
    });
  });

  describe('rule 4: a present-but-unusable key is refused', () => {
    it('refuses null', () => {
      expect(() => readConfigString({ Status: null }, 'Status', 'Suspended', PATH)).toThrow(
        /VersioningConfiguration\.Status must be a non-empty string \(got null\)/
      );
    });

    it('refuses an empty string', () => {
      expect(() => readConfigString({ Status: '' }, 'Status', 'Suspended', PATH)).toThrow(
        /Status must be a non-empty string \(got a blank string\)/
      );
    });

    it('refuses a whitespace-only string', () => {
      expect(() => readConfigString({ Status: '   ' }, 'Status', 'Suspended', PATH)).toThrow(
        /got a blank string/
      );
    });

    it('refuses an unresolved intrinsic left as an object', () => {
      expect(() =>
        readConfigString({ Status: { Ref: 'SomeParam' } }, 'Status', 'Suspended', PATH)
      ).toThrow(/Status must be a non-empty string \(got an unresolved Ref intrinsic/);
    });

    it('names the fallback so the user knows how to opt into the default', () => {
      expect(() => readConfigString({ Status: '' }, 'Status', 'Suspended', PATH)).toThrow(
        /Omit the field entirely to use the default \(Suspended\)/
      );
    });
  });

  describe('the happy path', () => {
    it('returns a well-formed value verbatim', () => {
      expect(readConfigString({ Status: 'Enabled' }, 'Status', 'Suspended', PATH)).toBe('Enabled');
    });

    it('does not trim the returned value', () => {
      expect(readConfigString({ Status: ' Enabled ' }, 'Status', 'Suspended', PATH)).toBe(
        ' Enabled '
      );
    });

    it('never leaks the offending value into the message', () => {
      expect(() => readConfigString({ Status: 12345 }, 'Status', 'x', PATH)).toThrow(/got a number/);
      expect(() => readConfigString({ Status: 12345 }, 'Status', 'x', PATH)).not.toThrow(/12345/);
    });
  });
});

describe('requireConfigString', () => {
  const PATH = 'AWS::WAFv2::WebACL Scope';

  it('returns the fallback for an absent value', () => {
    expect(requireConfigString(undefined, 'REGIONAL', PATH)).toBe('REGIONAL');
  });

  it('returns a well-formed value verbatim', () => {
    expect(requireConfigString('CLOUDFRONT', 'REGIONAL', PATH)).toBe('CLOUDFRONT');
  });

  it('refuses null, a blank string, and a non-string', () => {
    expect(() => requireConfigString(null, 'REGIONAL', PATH)).toThrow(
      /Scope must be a non-empty string \(got null\)/
    );
    expect(() => requireConfigString('  ', 'REGIONAL', PATH)).toThrow(/got a blank string/);
    expect(() => requireConfigString({ Ref: 'P' }, 'REGIONAL', PATH)).toThrow(
      /got an unresolved Ref intrinsic/
    );
  });

  it('agrees with readConfigString on the field rules', () => {
    expect(() => readConfigString({ Scope: '' }, 'Scope', 'REGIONAL', 'AWS::WAFv2::WebACL')).toThrow(
      /AWS::WAFv2::WebACL\.Scope must be a non-empty string \(got a blank string\)/
    );
    expect(() => requireConfigString('', 'REGIONAL', 'AWS::WAFv2::WebACL.Scope')).toThrow(
      /AWS::WAFv2::WebACL\.Scope must be a non-empty string \(got a blank string\)/
    );
  });
});

describe('a blank value is legitimate when the fallback is itself blank', () => {
  it('accepts an empty LogFilePrefix (S3 logging: "no prefix")', () => {
    expect(readConfigString({ LogFilePrefix: '' }, 'LogFilePrefix', '', 'AWS::S3::Bucket LoggingConfiguration')).toBe('');
  });

  it('accepts an empty ExcludeCharacters (Secrets Manager: "exclude nothing")', () => {
    expect(
      requireConfigString('', '', 'AWS::SecretsManager::Secret GenerateSecretString.ExcludeCharacters')
    ).toBe('');
  });

  it('still refuses a NON-string at a blank-fallback site', () => {
    expect(() => requireConfigString(42, '', 'AWS::S3::Bucket LoggingConfiguration.LogFilePrefix')).toThrow(
      /must be a non-empty string \(got a number\)/
    );
    expect(() => requireConfigString(null, '', 'AWS::S3::Bucket LoggingConfiguration.LogFilePrefix')).toThrow(
      /got null/
    );
  });

  it('keeps refusing a blank value where the fallback is NOT blank', () => {
    expect(() => requireConfigString('', 'Suspended', 'AWS::S3::Bucket VersioningConfiguration.Status')).toThrow(
      /must be a non-empty string/
    );
  });
});

describe('coerceNumber (issue #1513)', () => {
  const PATH = 'AWS::EC2::SecurityGroupIngress IpProtocol';

  it('stringifies a finite number', () => {
    expect(requireConfigString(-1, '-1', PATH, { coerceNumber: true })).toBe('-1');
    expect(requireConfigString(6, '-1', PATH, { coerceNumber: true })).toBe('6');
    expect(requireConfigString(0, '-1', PATH, { coerceNumber: true })).toBe('0');
  });

  it('refuses a NON-finite number — stringifying it would send "NaN" to AWS', () => {
    expect(() => requireConfigString(Number.NaN, '-1', PATH, { coerceNumber: true })).toThrow(
      /got a number/
    );
    expect(() =>
      requireConfigString(Number.POSITIVE_INFINITY, '-1', PATH, { coerceNumber: true })
    ).toThrow(/got a number/);
  });

  it('relaxes ONLY the number case — null, blanks, objects and booleans still refuse', () => {
    expect(() => requireConfigString(null, '-1', PATH, { coerceNumber: true })).toThrow(/got null/);
    expect(() => requireConfigString('  ', '-1', PATH, { coerceNumber: true })).toThrow(
      /got a blank string/
    );
    expect(() => requireConfigString({ Ref: 'P' }, '-1', PATH, { coerceNumber: true })).toThrow(
      /got an unresolved Ref intrinsic/
    );
    expect(() => requireConfigString(true, '-1', PATH, { coerceNumber: true })).toThrow(
      /got a boolean/
    );
  });

  it('is opt-in: a number is still refused at an enum site', () => {
    expect(() => requireConfigString(5, 't3.micro', 'AWS::EC2::Instance InstanceType')).toThrow(
      /got a number/
    );
  });

  it('does not disturb the absent case', () => {
    expect(requireConfigString(undefined, '-1', PATH, { coerceNumber: true })).toBe('-1');
  });
});

describe('onUnusable (issue #1513)', () => {
  const PATH = 'AWS::IAM::AccessKey Status';

  it('warns and returns the fallback instead of throwing', () => {
    const warn = vi.fn();
    expect(requireConfigString(null, 'Active', PATH, { onUnusable: warn })).toBe('Active');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('describes THIS READ and refuses on create, so the split reads as a decision', () => {
    const warn = vi.fn();
    requireConfigString({ Ref: 'P' }, 'Active', PATH, { onUnusable: warn });
    const message = warn.mock.calls[0][0] as string;
    expect(message).toMatch(
      /AWS::IAM::AccessKey Status must be a non-empty string \(got an unresolved Ref intrinsic/
    );
    expect(message).toMatch(/This read falls back to the default \(Active\)/);
    expect(message).not.toMatch(/Ignoring it and using/);
    expect(message).toMatch(/REFUSED on a template-path create/);
  });

  it('stays silent for a well-formed value and for an absent one', () => {
    const warn = vi.fn();
    expect(requireConfigString('Inactive', 'Active', PATH, { onUnusable: warn })).toBe('Inactive');
    expect(requireConfigString(undefined, 'Active', PATH, { onUnusable: warn })).toBe('Active');
    expect(warn).not.toHaveBeenCalled();
  });

  it('composes with coerceNumber: a coercible value never reaches the warn', () => {
    const warn = vi.fn();
    expect(
      requireConfigString(1, '$LATEST', 'AWS::Lambda::EventInvokeConfig Qualifier', {
        coerceNumber: true,
        onUnusable: warn,
      })
    ).toBe('1');
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('readConfigString container downgrade under onUnusable (issue #1544)', () => {
  const PATH = 'AWS::DynamoDB::GlobalTable StreamSpecification';

  it('warns and returns the fallback for a malformed container', () => {
    const warn = vi.fn();
    expect(readConfigString('', 'StreamViewType', 'NEW_AND_OLD_IMAGES', PATH, { onUnusable: warn })).toBe(
      'NEW_AND_OLD_IMAGES'
    );
    expect(warn).toHaveBeenCalledTimes(1);
    const message = warn.mock.calls[0][0] as string;
    expect(message).toMatch(/must be an object/);
    expect(message).toMatch(/Treating the block as empty/);
    expect(message).toMatch(/default \(NEW_AND_OLD_IMAGES\)/);
    expect(message).toMatch(/REFUSED on a template-path create/);
  });

  it('omits the parenthesized default when the fallback is the empty string', () => {
    const warn = vi.fn();
    expect(readConfigString(42, 'LogFilePrefix', '', 'AWS::S3::Bucket LoggingConfiguration', { onUnusable: warn })).toBe('');
    const message = warn.mock.calls[0][0] as string;
    expect(message).toMatch(/falls back to its default/);
    expect(message).not.toMatch(/default \(\)/);
  });

  it('still throws on a malformed container when no onUnusable is supplied', () => {
    expect(() => readConfigString('', 'StreamViewType', 'NEW_AND_OLD_IMAGES', PATH)).toThrow(/must be an object/);
    expect(() => readConfigString('', 'StreamViewType', 'NEW_AND_OLD_IMAGES', PATH, {})).toThrow(/must be an object/);
  });

  it('threads the options into the FIELD half unchanged', () => {
    const warn = vi.fn();
    expect(
      readConfigString({ StreamViewType: null }, 'StreamViewType', 'NEW_AND_OLD_IMAGES', PATH, { onUnusable: warn })
    ).toBe('NEW_AND_OLD_IMAGES');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0] as string).toMatch(/StreamSpecification\.StreamViewType/);
  });
});

describe('requireConfigArray', () => {
  const LIST_PATH = 'AWS::S3::Bucket MetricsConfigurations[].TagFilters';

  it('passes an array through unchanged, with and without options', () => {
    const list = [{ Key: 'team', Value: 'alpha' }];
    expect(requireConfigArray(list, LIST_PATH)).toBe(list);
    expect(requireConfigArray(list, LIST_PATH, { onUnusable: vi.fn() })).toBe(list);
  });

  it('throws on a non-array when no onUnusable is supplied', () => {
    expect(() => requireConfigArray({ Key: 'k', Value: 'v' }, LIST_PATH)).toThrow(
      /must be an array \(got an object\)/
    );
    expect(() => requireConfigArray('team=alpha', LIST_PATH, {})).toThrow(/must be an array/);
  });

  it('warns and returns undefined under onUnusable (issue #1579 state-replay downgrade)', () => {
    const warn = vi.fn();
    expect(requireConfigArray('team=alpha', LIST_PATH, { onUnusable: warn })).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    const message = warn.mock.calls[0][0] as string;
    expect(message).toMatch(/must be an array/);
    expect(message).toMatch(/Leaving this configuration unapplied/);
    expect(message).toMatch(/REFUSED on a template-path create/);
  });
});

describe('requireConfigObject (issue #1581)', () => {
  const CONTAINER_PATH = 'AWS::S3::Bucket LifecycleConfiguration.Rules[].Filter';

  describe('the SIBLING container gates refuse an intrinsic too', () => {
    const INTRINSIC = { 'Fn::If': ['C', { Status: 'Enabled' }, { Status: 'Suspended' }] };
    const VERSIONING = 'AWS::S3::Bucket VersioningConfiguration';

    it('readConfigString does not substitute the fallback for an intrinsic container', () => {
      expect(() => readConfigString(INTRINSIC, 'Status', 'Suspended', VERSIONING)).toThrow(
        /got an unresolved Fn::If intrinsic/
      );
    });

    it('readConfigString warns instead of throwing under onUnusable', () => {
      const warn = vi.fn();
      readConfigString(INTRINSIC, 'Status', 'Suspended', VERSIONING, { onUnusable: warn });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('got an unresolved Fn::If intrinsic'));
    });

    it('configStringRefusal reports an intrinsic container as unusable', () => {
      expect(configStringRefusal(INTRINSIC, 'Status', 'Enabled', VERSIONING)).toMatch(
        /got an unresolved Fn::If intrinsic/
      );
    });

    it('configBooleanRefusal reports an intrinsic container as unusable', () => {
      expect(configBooleanRefusal({ Ref: 'P' }, 'Enabled', VERSIONING)).toMatch(
        /got an unresolved Ref intrinsic/
      );
    });

    it('all three still accept an ordinary container', () => {
      const ok = { Status: 'Enabled', Enabled: true };
      expect(readConfigString(ok, 'Status', 'Suspended', VERSIONING)).toBe('Enabled');
      expect(configStringRefusal(ok, 'Status', 'Enabled', VERSIONING)).toBeUndefined();
      expect(configBooleanRefusal(ok, 'Enabled', VERSIONING)).toBeUndefined();
    });
  });

  describe('an unresolved intrinsic is NOT a usable container', () => {
    it.each([
      ['Ref', { Ref: 'SomeParam' }, 'got an unresolved Ref intrinsic'],
      [
        'Fn::If',
        { 'Fn::If': ['C', { Prefix: 'a/' }, { Prefix: 'b/' }] },
        'got an unresolved Fn::If intrinsic',
      ],
      ['Fn::ImportValue', { 'Fn::ImportValue': 'x' }, 'got an unresolved Fn::ImportValue intrinsic'],
    ])('refuses a single-key %s container on create', (_key, value, expected) => {
      expect(() => requireConfigObject(value, CONTAINER_PATH)).toThrow(expected);
    });

    it.each([
      ['Fn::RequestThrottled', 'a key carrying a RETRYABLE substring'],
      ['Fn::Bogus', 'a key no resolver defines'],
    ])('does NOT interpolate %s (%s)', (key) => {
      // `RequestThrottled` is a `retryable-errors.ts` literal: echoing an unknown key would make
      // this refusal look transient.
      const message = (() => {
        try {
          requireConfigObject({ [key]: 'x' }, CONTAINER_PATH);
          return '';
        } catch (e) {
          return (e as Error).message;
        }
      })();
      expect(message).toContain('got an unresolved intrinsic');
      expect(message).not.toContain(key);
    });

    it('warns and returns undefined under onUnusable, so the caller skips', () => {
      const warn = vi.fn();
      expect(requireConfigObject({ Ref: 'P' }, CONTAINER_PATH, { onUnusable: warn })).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('got an unresolved Ref intrinsic')
      );
    });

    it('names the cause instead of repeating the generic hint', () => {
      const warn = vi.fn();
      requireConfigObject({ Ref: 'P' }, CONTAINER_PATH, { onUnusable: warn });
      const message = warn.mock.calls[0]![0] as string;
      expect(message).toMatch(/nothing substituted it before this call/);
      expect(message).not.toMatch(/check for an unresolved intrinsic/);
    });

    it.each([
      ['a multi-key object that merely CONTAINS Ref', { Ref: 'P', Prefix: 'logs/' }],
      // The all-intrinsic-keys row is the only one that separates `keys.length === 1` from a
      // broader `keys.every(...)` check.
      ['an object whose keys are ALL intrinsic-shaped', { Ref: 'A', 'Fn::If': ['C', 1, 2] }],
      ['a member legitimately named Refs', { Refs: 'P' }],
      ['a member named Fn', { Fn: 'P' }],
      ['an empty block', {}],
    ])('still accepts %s — the test is single-key Ref / Fn::*', (_label, value) => {
      expect(requireConfigObject(value, CONTAINER_PATH)).toBe(value);
    });
  });

  it('passes a plain object through unchanged, with and without options', () => {
    const container = { Prefix: 'logs/' };
    expect(requireConfigObject(container, CONTAINER_PATH)).toBe(container);
    expect(requireConfigObject(container, CONTAINER_PATH, { onUnusable: vi.fn() })).toBe(container);
  });

  it('passes an EMPTY object through — `{}` is a legitimate container', () => {
    const container = {};
    expect(requireConfigObject(container, CONTAINER_PATH)).toBe(container);
  });

  it('throws on a non-object when no onUnusable is supplied', () => {
    expect(() => requireConfigObject('logs/', CONTAINER_PATH)).toThrow(
      /must be an object \(got a string\)/
    );
    expect(() => requireConfigObject(42, CONTAINER_PATH, {})).toThrow(
      /must be an object \(got a number\)/
    );
  });

  it('refuses an ARRAY — the shape a `typeof === object` check would wave through', () => {
    expect(() => requireConfigObject([{ Prefix: 'logs/' }], CONTAINER_PATH)).toThrow(
      /must be an object \(got an array\)/
    );
  });

  it('refuses null / undefined — the ABSENT case belongs to the caller', () => {
    expect(() => requireConfigObject(undefined, CONTAINER_PATH)).toThrow(/must be an object/);
    expect(() => requireConfigObject(null, CONTAINER_PATH)).toThrow(/must be an object/);
  });

  it('warns and returns undefined under onUnusable (state-replay downgrade)', () => {
    const warn = vi.fn();
    expect(requireConfigObject('logs/', CONTAINER_PATH, { onUnusable: warn })).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    const message = warn.mock.calls[0][0] as string;
    expect(message).toMatch(/must be an object/);
    expect(message).toMatch(/Leaving this configuration unapplied/);
    expect(message).toMatch(/REFUSED on a template-path create/);
  });
});

describe('configStringRefusal (issue #1595)', () => {
  const P = 'AWS::S3::Bucket LifecycleConfiguration.Rules[]';

  it('is undefined for an ABSENT container and an ABSENT key', () => {
    expect(configStringRefusal(undefined, 'Status', 'Enabled', P)).toBeUndefined();
    expect(configStringRefusal(null, 'Status', 'Enabled', P)).toBeUndefined();
    expect(configStringRefusal({}, 'Status', 'Enabled', P)).toBeUndefined();
  });

  it('is undefined for a usable value', () => {
    expect(configStringRefusal({ Status: 'Disabled' }, 'Status', 'Enabled', P)).toBeUndefined();
  });

  it('reports the CONTAINER refusal, with no action clause attached', () => {
    const refusal = configStringRefusal('logs/', 'Status', 'Enabled', P);
    expect(refusal).toMatch(/^AWS::S3::Bucket LifecycleConfiguration\.Rules\[\] must be an object/);
    expect(refusal).not.toMatch(/default/);
  });

  it('reports the FIELD refusal, naming the full key path', () => {
    const refusal = configStringRefusal({ Status: 1 }, 'Status', 'Enabled', P);
    expect(refusal).toMatch(
      /^AWS::S3::Bucket LifecycleConfiguration\.Rules\[\]\.Status must be a non-empty string/
    );
    expect(refusal).not.toMatch(/default/);
  });

  it('honors the SAME per-site relaxations as the read it fronts', () => {
    expect(configStringRefusal({ N: 1 }, 'N', 'x', P, { coerceNumber: true })).toBeUndefined();
    expect(configStringRefusal({ N: 1 }, 'N', 'x', P)).toBeDefined();
    expect(configStringRefusal({ Prefix: '' }, 'Prefix', '', P)).toBeUndefined();
    expect(configStringRefusal({ Prefix: '' }, 'Prefix', 'logs/', P)).toBeDefined();
  });

  it('agrees with readConfigString on EVERY value — the anti-drift fence', () => {
    const values: unknown[] = [
      undefined,
      null,
      'Enabled',
      '',
      '   ',
      0,
      1,
      true,
      [],
      ['Enabled'],
      {},
      { nested: true },
    ];
    // `JSON.stringify`, not `String`: `String` prints `[]` and `''` (or `['Enabled']` and
    // `'Enabled'`) identically.
    const label = (v: unknown) => (v === undefined ? 'undefined' : JSON.stringify(v));
    for (const fallback of ['Enabled', '']) {
      for (const options of [undefined, { coerceNumber: true }]) {
        for (const value of values) {
          const refused = configStringRefusal({ Status: value }, 'Status', fallback, P, options);
          let threw = false;
          try {
            readConfigString({ Status: value }, 'Status', fallback, P, options);
          } catch {
            threw = true;
          }
          const where = `value=${label(value)} fallback=${label(fallback)} opts=${label(options)}`;
          expect(`${where} refused=${refused !== undefined}`).toBe(`${where} refused=${threw}`);
        }
      }
      for (const container of [undefined, null, 'logs/', 42, [], {}]) {
        const refused = configStringRefusal(container, 'Status', fallback, P);
        let threw = false;
        try {
          readConfigString(container, 'Status', fallback, P);
        } catch {
          threw = true;
        }
        const where = `container=${label(container)} fallback=${label(fallback)}`;
        expect(`${where} refused=${refused !== undefined}`).toBe(`${where} refused=${threw}`);
      }
    }
  });
});

describe('configBooleanRefusal', () => {
  const P = 'AWS::S3::Bucket InventoryConfigurations[]';

  it('defaults for an ABSENT container', () => {
    expect(configBooleanRefusal(undefined, 'Enabled', P)).toBeUndefined();
    expect(configBooleanRefusal(null, 'Enabled', P)).toBeUndefined();
  });

  it('refuses a present-but-non-object container, naming the container path', () => {
    for (const container of ['Enabled', 42, [], true]) {
      const refusal = configBooleanRefusal(container, 'Enabled', P);
      expect(refusal).toBeDefined();
      expect(refusal).toContain(`${P} must be an object`);
      expect(refusal).toContain('check for an unresolved intrinsic');
    }
  });

  it('defaults for an ABSENT key — an omitted boolean legitimately takes the default', () => {
    expect(configBooleanRefusal({}, 'Enabled', P)).toBeUndefined();
    expect(configBooleanRefusal({ Other: true }, 'Enabled', P)).toBeUndefined();
  });

  it('refuses a present-but-unusable value, naming the FIELD path', () => {
    for (const value of [null, '', '   ', 'yes', 1, 0, [], {}]) {
      const refusal = configBooleanRefusal({ Enabled: value }, 'Enabled', P);
      expect(refusal).toBeDefined();
      expect(refusal).toContain(`${P}.Enabled must be a boolean`);
    }
  });

  it('accepts a real boolean and a CFn STRING boolean, case-insensitively', () => {
    for (const value of [true, false, 'true', 'false', 'True', 'FALSE']) {
      expect(configBooleanRefusal({ Enabled: value }, 'Enabled', P)).toBeUndefined();
    }
  });

  it('shares its FIELD predicate with coerceCfnBoolean rather than restating it', () => {
    for (const value of [true, false, 'true', 'false', 'True', 'FALSE', null, '', 'yes', 1, [], {}]) {
      const refused = configBooleanRefusal({ Enabled: value }, 'Enabled', P) !== undefined;
      expect(`${JSON.stringify(value)} refused=${refused}`).toBe(
        `${JSON.stringify(value)} refused=${coerceCfnBoolean(value) === undefined}`
      );
    }
  });
});

describe('the onUnusable message COMPOSES with a caller clause (issue #1735)', () => {
  const capture = (run: (onUnusable: (message: string) => void) => void): string => {
    const warn = vi.fn();
    run(warn);
    expect(warn).toHaveBeenCalledTimes(1);
    return warn.mock.calls[0][0] as string;
  };

  const GUARDS: ReadonlyArray<readonly [string, (cb: (m: string) => void) => void]> = [
    [
      'requireConfigString',
      (cb) =>
        void requireConfigString('', 'PROVISIONED', 'AWS::DynamoDB::Table BillingMode', {
          onUnusable: cb,
        }),
    ],
    [
      'readConfigString (container arm)',
      (cb) =>
        void readConfigString('', 'StreamViewType', 'NEW_AND_OLD_IMAGES', 'AWS::DynamoDB::GlobalTable StreamSpecification', {
          onUnusable: cb,
        }),
    ],
    [
      'requireConfigArray',
      (cb) => void requireConfigArray('GITHUB', 'AWS::CodeBuild::Project SecondarySources', { onUnusable: cb }),
    ],
    [
      'requireConfigObject',
      (cb) => void requireConfigObject('', 'AWS::S3::Bucket LifecycleConfiguration.Rules.Filter', { onUnusable: cb }),
    ],
  ];

  it.each(GUARDS)('%s ends its message with a sentence separator', (_name, run) => {
    const message = capture(run);
    expect(message.endsWith('.')).toBe(true);
  });

  it.each(GUARDS)('%s composes with an appended clause without running together', (_name, run) => {
    const composed = `${capture(run)} The mode this update compared against (PAY_PER_REQUEST) is kept.`;
    expect(composed).not.toMatch(/create [A-Z]/);
    expect(composed).toMatch(/create\. The mode/);
  });

  it('does not contradict the caller about which value reached AWS', () => {
    const composed =
      `AWS::DynamoDB::Table BravoTable: ` +
      `${capture(GUARDS[0]![1])} The mode this update compared against ` +
      `(PAY_PER_REQUEST) is kept for this update rather than flipped to the default.`;

    expect(composed).toMatch(/This read falls back to the default \(PROVISIONED\)/);
    expect(composed).not.toMatch(/Ignoring it and using the default/);
    expect(composed).toMatch(/\(PAY_PER_REQUEST\) is kept/);
  });

  it('leaves the THROW arm unterminated — nothing composes onto those', () => {
    expect(() => requireConfigString('', 'PROVISIONED', 'AWS::DynamoDB::Table BillingMode')).toThrow(
      /Omit the field entirely to use the default \(PROVISIONED\)$/
    );
  });
});

describe('configIntegerRefusal (issue #3056)', () => {
  const P = 'AWS::SecretsManager::Secret GenerateSecretString';

  it('defaults for an ABSENT container and an ABSENT key', () => {
    expect(configIntegerRefusal(undefined, 'PasswordLength', P, 1)).toBeUndefined();
    expect(configIntegerRefusal(null, 'PasswordLength', P, 1)).toBeUndefined();
    expect(configIntegerRefusal({}, 'PasswordLength', P, 1)).toBeUndefined();
  });

  it('refuses a present-but-non-object container, naming the container path', () => {
    for (const container of ['32', 42, [], true, { Ref: 'Cfg' }]) {
      const refusal = configIntegerRefusal(container, 'PasswordLength', P, 1);
      expect(refusal).toContain(`${P} must be an object`);
      expect(refusal).toMatch(/check for an unresolved intrinsic|an unresolved Ref intrinsic/);
    }
  });

  it('refuses the NON-DECIMAL spellings Number() would coerce (CFn refuses them too)', () => {
    // CloudFormation rejects a padded string such as `" 12 "` as an integer.
    for (const value of ['1e2', '0x10', '0b11', '0o7', '1_000', '32px', 'Infinity', ' 7 ', '\t8\n', '32 ']) {
      expect(coerceCfnInteger(value), JSON.stringify(value)).toBeUndefined();
      expect(configIntegerRefusal({ N: value }, 'N', P, 1), JSON.stringify(value)).toBeDefined();
    }
    // CloudFormation accepts leading zeros and a sign ("007", "+12") as integers.
    for (const value of ['+5', '-0', '007']) {
      expect(coerceCfnInteger(value), value).toBeDefined();
    }
    expect(coerceCfnInteger(2 ** 53 + 2)).toBeUndefined();
    expect(coerceCfnInteger(String(2 ** 53 + 2))).toBeUndefined();
  });

  it('refuses above the caller\'s max, and words the range', () => {
    expect(configIntegerRefusal({ N: 4096 }, 'N', P, 1, 4096)).toBeUndefined();
    expect(configIntegerRefusal({ N: 4097 }, 'N', P, 1, 4096)).toContain('must be an integer between 1 and 4096');
    expect(configIntegerRefusal({ N: '70000' }, 'N', P, 1, 4096)).toBeDefined();
    expect(configIntegerRefusal({ N: 70000 }, 'N', P, 1)).toBeUndefined();
    expect(configIntegerRefusal({ N: 0 }, 'N', P, 1)).toContain('must be an integer >= 1');
  });

  it('refuses a present-but-unusable value, naming the FIELD path and the floor', () => {
    for (const value of ['abc', null, '', '   ', 3.5, '3.5', -1, 0, true, [], {}, { Ref: 'Len' }, Infinity, NaN]) {
      const refusal = configIntegerRefusal({ PasswordLength: value }, 'PasswordLength', P, 1);
      expect(refusal, JSON.stringify(value)).toContain(`${P}.PasswordLength must be an integer >= 1`);
    }
  });

  it('accepts a whole number and a CFn STRING integer, at or above the floor', () => {
    for (const value of [1, 32, 4096, '1', '32', '+32']) {
      expect(configIntegerRefusal({ PasswordLength: value }, 'PasswordLength', P, 1)).toBeUndefined();
    }
    expect(configIntegerRefusal({ N: 0 }, 'N', P, 0)).toBeUndefined();
    expect(configIntegerRefusal({ N: 0 }, 'N', P, 1)).toBeDefined();
  });

  it('shares its FIELD predicate with coerceCfnInteger rather than restating it', () => {
    for (const value of [1, 32, '32', ' 32 ', '+32', 'abc', null, '', 3.5, -1, 0, true, [], {}, { Ref: 'L' }, NaN, 2 ** 53 + 2]) {
      const refused = configIntegerRefusal({ N: value }, 'N', P, 0) !== undefined;
      const coerced = coerceCfnInteger(value);
      expect(`${JSON.stringify(value)} refused=${refused}`).toBe(
        `${JSON.stringify(value)} refused=${coerced === undefined || coerced < 0}`
      );
    }
  });
});
