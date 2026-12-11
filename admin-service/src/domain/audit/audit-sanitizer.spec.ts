import { sanitizeRequestSummary } from './audit-sanitizer';

describe('sanitizeRequestSummary (security & redaction)', () => {
  it('strips all token, password, secret, and location coordinate fields', () => {
    const input = {
      body: {
        email: 'admin@example.com',
        password: 'super-secret-password',
        refresh_token: 'art_secret',
        access_token: 'jwt_secret',
        id_token: 'google_secret',
        authorization: 'Bearer abc',
        lat: 12.9716,
        lng: 77.5946,
        points: [{ lat: 12.9, lng: 77.5 }],
        notes: 'Approved after checking pace',
        count: 3,
        ok: true,
        empty: null,
      },
      x_internal_token: 'internal-secret',
    };

    const result = sanitizeRequestSummary(input);
    const body = result['body'] as Record<string, unknown>;
    expect(body['email']).toBe('admin@example.com');
    expect(body['notes']).toBe('Approved after checking pace');
    expect(body['count']).toBe(3);
    expect(body['ok']).toBe(true);
    expect(body['empty']).toBeUndefined();
    expect(body['password']).toBeUndefined();
    expect(body['refresh_token']).toBeUndefined();
    expect(body['access_token']).toBeUndefined();
    expect(body['id_token']).toBeUndefined();
    expect(body['authorization']).toBeUndefined();
    expect(body['lat']).toBeUndefined();
    expect(body['lng']).toBeUndefined();
    expect(body['points']).toBeUndefined();
    expect(result['x_internal_token']).toBeUndefined();
  });

  it('truncates notes and string values to 200 characters', () => {
    const longNote = 'x'.repeat(350);
    const result = sanitizeRequestSummary({ notes: longNote, nested: { reason: 'y'.repeat(250) } });
    expect((result['notes'] as string).length).toBe(200);
    expect(((result['nested'] as Record<string, unknown>)['reason'] as string).length).toBe(200);
  });

  it('handles dates, deep nesting, oversized arrays, non-object inputs, and symbols', () => {
    const now = new Date('2026-12-11T00:00:00Z');
    const deep = { a: { b: { c: { d: { e: { f: 'too-deep' } } } } } };
    const many = Array.from({ length: 40 }, (_, i) => i);

    const res = sanitizeRequestSummary({
      at: now,
      deep,
      many,
      fn: () => 'x',
    });

    expect(res['at']).toBe('2026-12-11T00:00:00.000Z');
    expect((res['many'] as unknown[]).length).toBe(25);
    expect(typeof res['fn']).toBe('string');
    const c = ((res['deep'] as Record<string, unknown>)['a'] as Record<string, unknown>)[
      'b'
    ] as Record<string, unknown>;
    expect((c['c'] as Record<string, unknown>)['d']).toBe('[TRUNCATED]');

    expect(sanitizeRequestSummary(null)).toEqual({});
    expect(sanitizeRequestSummary(['not', 'an', 'object'])).toEqual({});
  });
});
