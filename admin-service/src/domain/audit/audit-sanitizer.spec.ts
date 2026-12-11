import { sanitizeRequestSummary } from './audit-sanitizer';

describe('sanitizeRequestSummary', () => {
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
      },
      x_internal_token: 'internal-secret',
    };

    const result = sanitizeRequestSummary(input);
    const body = result['body'] as Record<string, unknown>;
    expect(body['email']).toBe('admin@example.com');
    expect(body['notes']).toBe('Approved after checking pace');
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
});
