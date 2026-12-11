import { validateEnv } from './app.config';

describe('validateEnv', () => {
  it('accepts valid development defaults', () => {
    expect(validateEnv({ NODE_ENV: 'development', PORT: '3011' })).toBeDefined();
  });

  it('rejects invalid PORT or NODE_ENV', () => {
    expect(() => validateEnv({ NODE_ENV: 'staging' })).toThrow(/Invalid NODE_ENV/);
    expect(() => validateEnv({ NODE_ENV: 'test', PORT: '99999' })).toThrow(/Invalid PORT/);
  });

  it('requires critical secrets in production', () => {
    expect(() => validateEnv({ NODE_ENV: 'production' })).toThrow(
      /Missing required production env var/,
    );
  });
});
