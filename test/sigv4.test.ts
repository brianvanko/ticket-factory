import { describe, expect, it } from 'vitest';
import { canonicalQuery, canonicalUri, signRequest, uriEncode } from '../docker/model-proxy/sigv4.mjs';

/**
 * Vectors from the public AWS Signature Version 4 test suite (the aws4_testsuite folder, as mirrored in botocore's unit tests).
 * The keys are AWS's published example keys, not real ones.
 */
const credentials = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };
const suite = (over: Partial<Parameters<typeof signRequest>[0]> & { path: string }) =>
  signRequest({ method: 'GET', host: 'example.amazonaws.com', region: 'us-east-1', service: 'service', credentials, headers: { 'X-Amz-Date': '20150830T123600Z' }, ...over });

describe('SigV4 against the AWS test suite', () => {
  it('get-vanilla: canonical request, string to sign and signature', () => {
    const s = suite({ path: '/' });
    expect(s.canonicalRequest).toBe('GET\n/\n\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(s.stringToSign).toBe('AWS4-HMAC-SHA256\n20150830T123600Z\n20150830/us-east-1/service/aws4_request\nbb579772317eb040ac9ed261061d46c1f17a8133879d6129b6e1c25292927e63');
    expect(s.signature).toBe('5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
    expect(s.headers.authorization).toBe('AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
  });

  it('post-vanilla', () => {
    const s = suite({ method: 'POST', path: '/' });
    expect(s.stringToSign.split('\n')[3]).toBe('553f88c9e4d10fc9e109e2aeb65f030801b70c2f6468faca261d401ae622fc87');
    expect(s.signature).toBe('5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b');
  });

  it('post-x-www-form-urlencoded: a signed content-type and a body', () => {
    const s = suite({ method: 'POST', path: '/', headers: { 'X-Amz-Date': '20150830T123600Z', 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'Param1=value1' });
    expect(s.signedHeaders).toBe('content-type;host;x-amz-date');
    expect(s.signature).toBe('ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a');
  });

  it('get-header-value-trim: runs of spaces inside a value are one space', () => {
    const s = suite({ path: '/', headers: { 'X-Amz-Date': '20150830T123600Z', 'My-Header1': ' value1', 'My-Header2': '"a   b   c"' } });
    expect(s.signature).toBe('acc3ed3afb60bb290fc8d2dd0098b9911fcaa05412b367055dee359757a9c736');
  });

  it('get-vanilla-query-order-key-case: the query is sorted by name', () => {
    const s = suite({ path: '/?Param2=value2&Param1=value1' });
    expect(canonicalQuery('/?Param2=value2&Param1=value1')).toBe('Param1=value1&Param2=value2');
    expect(s.signature).toBe('b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500');
  });

  it('get-utf8: a non-ASCII path is percent-encoded', () => {
    const s = suite({ path: '/ሴ' });
    expect(s.canonicalRequest.split('\n')[1]).toBe('/%E1%88%B4');
    expect(s.signature).toBe('8318018e0b0f223aa2bbf98705b62bb787dc9c0e678f255a891fd03141be5d85');
  });
});

describe('SigV4 for the Bedrock request shape', () => {
  it('encodes a path segment twice: a colon on the wire as %3A is signed as %253A', () => {
    expect(uriEncode(':')).toBe('%3A');
    expect(canonicalUri('/model/us.anthropic.model-v1%3A0/invoke-with-response-stream')).toBe('/model/us.anthropic.model-v1%253A0/invoke-with-response-stream');
  });

  it('signs a session token and a JSON body, and the same inputs always give the same signature', () => {
    const input = {
      method: 'POST',
      host: 'bedrock-runtime.us-east-1.amazonaws.com',
      path: '/model/us.anthropic.model-v1%3A0/invoke',
      headers: { 'content-type': 'application/json' },
      body: '{"max_tokens":16}',
      region: 'us-east-1',
      service: 'bedrock',
      now: new Date('2026-12-02T10:00:00.000Z'),
      credentials: { ...credentials, sessionToken: 'TOKENEXAMPLE' },
    };
    const a = signRequest(input);
    const b = signRequest(input);
    expect(a.signature).toBe(b.signature);
    expect(a.headers['x-amz-date']).toBe('20261202T100000Z');
    expect(a.headers['x-amz-security-token']).toBe('TOKENEXAMPLE');
    expect(a.signedHeaders).toBe('content-type;host;x-amz-date;x-amz-security-token');
    expect(a.headers.authorization).toContain('Credential=AKIDEXAMPLE/20261202/us-east-1/bedrock/aws4_request');
    // A different body is a different signature.
    expect(signRequest({ ...input, body: '{"max_tokens":17}' }).signature).not.toBe(a.signature);
  });
});
