import { describe, it, expect } from 'vite-plus/test';
import { preserveLiveValuesAtMaskedLeaves } from '../../../src/cli/commands/drift/revert-live-values.js';
import { identityKeyFor } from '../../../src/deployment/secret-redaction/identity-keys.js';

const METHOD = 'AWS::ApiGateway::Method';
const preserve = (send: Record<string, unknown>, live: Record<string, unknown>, type: string | undefined = METHOD) =>
  preserveLiveValuesAtMaskedLeaves(send, live, new Map(), send, undefined, type);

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
    const out = preserve(send, live);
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
    const out = preserve(sendMr, liveMr);
    expect(out.unpreservablePaths).toEqual([]);
    expect(out.properties['MethodResponses']).toEqual([
      { StatusCode: '200', ResponseModels: { 'application/json': 'Ok' } },
      { StatusCode: '400', ResponseModels: { 'application/json': 'Err' } },
    ]);
  });

  it('pairs by StatusCode only on a Method\'s two response lists, never in other JSON', () => {
    // Another type (a state machine definition's arbitrary JSON) or another
    // path keeps the shared keys only, so the masks there stay unpreservable.
    expect(preserve(send, live, 'AWS::StepFunctions::StateMachine').unpreservablePaths).not.toEqual([]);
    // A list of the same name one level off the two paths, on a Method.
    const elsewhere = { Wrapper: { IntegrationResponses: send.Integration.IntegrationResponses } };
    const elsewhereLive = { Wrapper: { IntegrationResponses: live.Integration.IntegrationResponses } };
    expect(preserve(elsewhere, elsewhereLive, METHOD).unpreservablePaths).not.toEqual([]);
  });

  it('names a scoped key only where it is unique on both sides, after the shared ones', () => {
    const a = [{ StatusCode: '200' }, { StatusCode: '400' }];
    const b = [{ StatusCode: '400' }, { StatusCode: '200' }];
    expect(identityKeyFor(a, b)).toBeUndefined();
    expect(identityKeyFor(a, b, ['StatusCode'])).toBe('StatusCode');
    expect(identityKeyFor([{ StatusCode: '200' }, { StatusCode: '200' }], [{ StatusCode: '200' }], ['StatusCode'])).toBeUndefined();
    expect(identityKeyFor([{ Name: 'a', StatusCode: '1' }], [{ Name: 'a', StatusCode: '1' }], ['StatusCode'])).toBe('Name');
  });
});

describe('the token walk pairs a Method\'s responses the same way (go-to-k/cdkd#8693 review)', () => {
  it('keeps the live value of the same status code at an unresolved token', async () => {
    const { preserveLiveValuesAtUnresolvedTokens } = await import(
      '../../../src/cli/commands/drift/revert-merge.js'
    );
    const TOKEN = '{{resolve:ssm:/missing/param}}';
    const sendT = {
      Integration: {
        Type: 'MOCK',
        // Masks beside the token: the combination the mask walk alone let through.
        IntegrationResponses: [response('200', MASK), response('400', TOKEN), response('500', MASK)],
      },
    };
    const liveT = {
      Integration: {
        Type: 'MOCK',
        IntegrationResponses: [response('400', 'live-400'), response('500', 'c'), response('200', 'a')],
      },
    };
    const responsesOf = (bag: Record<string, unknown>) =>
      (bag['Integration'] as { IntegrationResponses: Array<Record<string, unknown>> }).IntegrationResponses;
    const paired = preserveLiveValuesAtUnresolvedTokens(sendT, liveT, new Set([TOKEN]), new Map(), METHOD);
    expect(responsesOf(paired)[1]).toEqual(response('400', 'live-400'));
    // Without the type the list is unpaired: the token stays (main's behavior).
    const unpaired = preserveLiveValuesAtUnresolvedTokens(sendT, liveT, new Set([TOKEN]), new Map());
    expect(responsesOf(unpaired)[1]).toEqual(response('400', TOKEN));
  });
});
