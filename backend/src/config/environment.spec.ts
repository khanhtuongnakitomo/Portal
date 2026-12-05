import { parseDuration, validateEnvironment } from './environment.js';

const base = {
  DATABASE_URL: 'postgresql://user:pass@db.example.supabase.co:5432/postgres?schema=app',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'b'.repeat(32),
};

describe('parseDuration', () => {
  it.each([
    ['900', 900],
    ['30s', 30],
    ['15m', 900],
    ['8h', 28_800],
    ['7d', 604_800],
  ])('parses %s', (value, seconds) => {
    expect(parseDuration(value, 'X')).toBe(seconds);
  });

  it.each(['', '0', '-5m', '1.5h', '15 minutes', '1w'])('rejects %p', (value) => {
    expect(() => parseDuration(value, 'X')).toThrow('X must be a duration');
  });
});

describe('validateEnvironment JWT settings', () => {
  it('defaults to a 15 minute access token and a 7 day refresh token', () => {
    const { jwt } = validateEnvironment(base);
    expect(jwt.access.expiresIn).toBe(900);
    expect(jwt.refresh.expiresIn).toBe(604_800);
  });

  it('requires a refresh secret that differs from the access secret', () => {
    expect(() => validateEnvironment({ ...base, JWT_REFRESH_SECRET: undefined })).toThrow(
      'JWT_REFRESH_SECRET',
    );
    expect(() =>
      validateEnvironment({ ...base, JWT_REFRESH_SECRET: base.JWT_ACCESS_SECRET }),
    ).toThrow('must be different');
  });

  it('rejects the example secrets and a refresh lifetime not longer than access', () => {
    expect(() =>
      validateEnvironment({
        ...base,
        JWT_REFRESH_SECRET: 'replace-with-at-least-32-random-characters-refresh',
      }),
    ).toThrow('not the example value');
    expect(() =>
      validateEnvironment({ ...base, JWT_ACCESS_EXPIRES_IN: '1h', JWT_REFRESH_EXPIRES_IN: '1h' }),
    ).toThrow('must be longer');
  });

  it('marks cookies Secure only in production', () => {
    expect(validateEnvironment(base).secureCookies).toBe(false);
    expect(validateEnvironment({ ...base, NODE_ENV: 'production' }).secureCookies).toBe(true);
  });
});

describe('validateEnvironment Gmail settings', () => {
  const gmail = {
    ...base,
    EMAIL_NOTIFICATIONS_ENABLED: 'true',
    GMAIL_USER: 'TNEPortal@gmail.com',
    GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop',
    FRONTEND_URL: 'https://tneportal.vercel.app',
  };

  it('is off unless enabled, and needs no Gmail settings then', () => {
    expect(validateEnvironment(base).email).toBeNull();
  });

  it('accepts the app password as Google displays it and defaults the display name', () => {
    expect(validateEnvironment(gmail).email?.provider).toEqual({
      user: 'tneportal@gmail.com',
      appPassword: 'abcdefghijklmnop',
      fromName: 'TNE Portal',
      replyTo: undefined,
    });
  });

  it('rejects a missing or malformed Gmail address or app password', () => {
    expect(() => validateEnvironment({ ...gmail, GMAIL_USER: undefined })).toThrow('GMAIL_USER');
    expect(() => validateEnvironment({ ...gmail, GMAIL_USER: 'tneportal' })).toThrow(
      'full sending address',
    );
    expect(() =>
      validateEnvironment({ ...gmail, GMAIL_APP_PASSWORD: 'my-account-password' }),
    ).toThrow('16-character app password');
  });

  it('refuses a display name that could break the From header', () => {
    expect(() => validateEnvironment({ ...gmail, EMAIL_FROM_NAME: 'TNE\r\nBcc: x@y.z' })).toThrow(
      'EMAIL_FROM_NAME',
    );
  });
});
