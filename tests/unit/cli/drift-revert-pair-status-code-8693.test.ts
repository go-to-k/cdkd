import { describe, it, expect } from 'vite-plus/test';
import { preserveLiveValuesAtMaskedLeaves } from '../../../src/cli/commands/drift/revert-live-values.js';
import { identityKeyFor } from '../../../src/deployment/secret-redaction/identity-keys.js';

// go-to-k/cdkd#8693: an API Gateway method's responses are keyed by
// `StatusCode`. With masked values (a NoEcho parameter) in two or more of them,
// `drift --revert` could not pair the baseline's entries with the live ones and
// refused the method, even for a drift on another response.

const MASK = '***';
const response = (code: string, template: string, extra: Record<string, unknown> = {}) => ({
  StatusCode: code,
  ResponseTemplates: { 'application/json': template },
  ...extra,
});

describe('a revert pairs API Gateway responses by StatusCode (go-to-k/cdkd#8693)', () => {
  // AWS answers the responses in its own order; the baseline holds them in another.
  const send = {
    Integration: {
      Type: 'MOCK',
      IntegrationResponses: [
        response('200', MASK),
        response('400', MASK),
        response('500', MASK, { SelectionPattern: '5..' }),
      ],
    },
  };
  const live = {
    Integration: {
      Type: 'MOCK',
      IntegrationResponses: [
        response('500', 'live-500', { SelectionPattern: '5\\d{2}' }),
        response('200', 'live-200'),
        response('400', 'live-400'),
      ],
    },
  };

  it('keeps each masked template at the live value of the same status code', () => {
    const out = preserveLiveValuesAtMaskedLeaves(send, live, new Map());
    expect(out.unpreservablePaths).toEqual([]);
    const responses = (out.properties['Integration'] as { IntegrationResponses: unknown[] }).IntegrationResponses;
    expect(responses).toEqual([
      response('200', 'live-200'),
      response('400', 'live-400'),
      // The drifted member is the baseline's; only the masked leaf takes the live value.
      response('500', 'live-500', { SelectionPattern: '5..' }),
    ]);
  });

  it('pairs MethodResponses by StatusCode too', () => {
    const sendMr = {
      MethodResponses: [
        { StatusCode: '200', ResponseModels: { 'application/json': MASK } },
        { StatusCode: '400', ResponseModels: { 'application/json': MASK } },
      ],
    };
    const liveMr = {
      MethodResponses: [
        { StatusCode: '400', ResponseModels: { 'application/json': 'Err' } },
        { StatusCode: '200', ResponseModels: { 'application/json': 'Ok' } },
      ],
    };
    const out = preserveLiveValuesAtMaskedLeaves(sendMr, liveMr, new Map());
    expect(out.unpreservablePaths).toEqual([]);
    expect(out.properties['MethodResponses']).toEqual([
      { StatusCode: '200', ResponseModels: { 'application/json': 'Ok' } },
      { StatusCode: '400', ResponseModels: { 'application/json': 'Err' } },
    ]);
  });

  it('names StatusCode as the identity only where it is unique on both sides', () => {
    expect(identityKeyFor([{ StatusCode: '200' }, { StatusCode: '400' }], [{ StatusCode: '400' }, { StatusCode: '200' }])).toBe('StatusCode');
    expect(identityKeyFor([{ StatusCode: '200' }, { StatusCode: '200' }], [{ StatusCode: '200' }])).toBeUndefined();
    // Name and Key keep precedence.
    expect(identityKeyFor([{ Name: 'a', StatusCode: '1' }], [{ Name: 'a', StatusCode: '1' }])).toBe('Name');
  });
});
