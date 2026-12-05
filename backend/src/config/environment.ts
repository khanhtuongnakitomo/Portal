import { isIP } from 'node:net';

const exampleSecrets = new Set([
  'replace-with-' + 'at-least-32-random-characters-access',
  'replace-with-' + 'at-least-32-random-characters-refresh',
]);

export interface JwtTokenConfig {
  secret: string;
  /** Lifetime in seconds. */
  expiresIn: number;
}

export interface Environment {
  databaseUrl: string;
  port: number;
  apiPrefix: string;
  corsOrigins: string[];
  trustProxy: false | number | string;
  /** Mark auth cookies Secure (HTTPS only). On in production. */
  secureCookies: boolean;
  email: {
    provider: { user: string; appPassword: string; fromName: string; replyTo?: string };
    worker: { frontendUrl: string; batchSize: number; maxAttempts: number };
  } | null;
  jwt: {
    access: JwtTokenConfig;
    refresh: JwtTokenConfig;
    issuer?: string;
    audience?: string;
  };
}

const durationUnits: Record<string, number> = { s: 1, m: 60, h: 3_600, d: 86_400 };

/** Parses "900", "15m", "8h" or "7d" into seconds. */
export function parseDuration(value: string, key: string): number {
  const match = /^(\d+)\s*([smhd])?$/i.exec(value.trim());
  const seconds = match ? Number(match[1]) * durationUnits[(match[2] ?? 's').toLowerCase()] : NaN;
  if (!Number.isSafeInteger(seconds) || seconds <= 0) {
    throw new Error(`${key} must be a duration such as 900, 15m, 8h or 7d`);
  }
  return seconds;
}

function jwtSecret(config: NodeJS.ProcessEnv, key: string): string {
  const secret = config[key]?.trim();
  if (!secret) throw new Error(`Missing required environment variable: ${key}`);
  if (secret.length < 32 || exampleSecrets.has(secret)) {
    throw new Error(`${key} must be at least 32 characters and not the example value`);
  }
  return secret;
}

function parseJwt(config: NodeJS.ProcessEnv): Environment['jwt'] {
  const access = {
    secret: jwtSecret(config, 'JWT_ACCESS_SECRET'),
    expiresIn: parseDuration(config.JWT_ACCESS_EXPIRES_IN ?? '15m', 'JWT_ACCESS_EXPIRES_IN'),
  };
  const refresh = {
    secret: jwtSecret(config, 'JWT_REFRESH_SECRET'),
    expiresIn: parseDuration(config.JWT_REFRESH_EXPIRES_IN ?? '7d', 'JWT_REFRESH_EXPIRES_IN'),
  };
  if (access.secret === refresh.secret) {
    throw new Error('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different');
  }
  if (access.expiresIn < 60) throw new Error('JWT_ACCESS_EXPIRES_IN must be at least 60 seconds');
  if (refresh.expiresIn <= access.expiresIn) {
    throw new Error('JWT_REFRESH_EXPIRES_IN must be longer than JWT_ACCESS_EXPIRES_IN');
  }
  return {
    access,
    refresh,
    issuer: config.JWT_ISSUER?.trim() || undefined,
    audience: config.JWT_AUDIENCE?.trim() || undefined,
  };
}

function parseTrustProxy(value: string): Environment['trustProxy'] {
  if (value === 'loopback') return value;
  if (value === 'false') return false;
  if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);

  const addresses = value.split(',').map((address) => address.trim());
  if (
    addresses.every((address) => {
      const [ip, prefix, extra] = address.split('/');
      const family = isIP(ip);
      if (!family || extra !== undefined) return false;
      return (
        prefix === undefined ||
        (/^\d+$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128))
      );
    })
  ) {
    return addresses.join(', ');
  }

  throw new Error('TRUST_PROXY must be loopback, false, a non-negative hop count, or IPs/CIDRs');
}

function emailInteger(value: string | undefined, fallback: number, key: string, max: number) {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${key} must be an integer between 1 and ${max}`);
  }
  return parsed;
}

function parseEmail(config: NodeJS.ProcessEnv): Environment['email'] {
  const enabled = (config.EMAIL_NOTIFICATIONS_ENABLED ?? 'false').toLowerCase();
  const batchSize = emailInteger(config.EMAIL_BATCH_SIZE, 10, 'EMAIL_BATCH_SIZE', 100);
  const maxAttempts = emailInteger(config.EMAIL_MAX_ATTEMPTS, 5, 'EMAIL_MAX_ATTEMPTS', 10);
  if (enabled === 'false') return null;
  if (enabled !== 'true') throw new Error('EMAIL_NOTIFICATIONS_ENABLED must be true or false');

  const required = (key: string) => {
    const value = config[key]?.trim();
    if (!value) throw new Error(`Missing required environment variable: ${key}`);
    return value;
  };
  const user = required('GMAIL_USER').toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(user)) {
    throw new Error('GMAIL_USER must be the full sending address, e.g. tneportal@gmail.com');
  }
  // Google shows app passwords as four groups of four letters; spaces are optional.
  const appPassword = required('GMAIL_APP_PASSWORD').replace(/\s+/g, '');
  if (!/^[a-z\d]{16}$/i.test(appPassword)) {
    throw new Error('GMAIL_APP_PASSWORD must be the 16-character app password from Google');
  }
  const fromName = config.EMAIL_FROM_NAME?.trim() || 'TNE Portal';
  if (/[\r\n"<>]/.test(fromName)) {
    throw new Error('EMAIL_FROM_NAME must not contain line breaks, quotes or angle brackets');
  }
  const frontendUrl = required('FRONTEND_URL');
  if (!URL.canParse(frontendUrl) || !['http:', 'https:'].includes(new URL(frontendUrl).protocol)) {
    throw new Error('FRONTEND_URL must be an absolute HTTP(S) URL');
  }
  return {
    provider: { user, appPassword, fromName, replyTo: config.EMAIL_REPLY_TO?.trim() || undefined },
    worker: { frontendUrl, batchSize, maxAttempts },
  };
}

export function validateEnvironment(config: NodeJS.ProcessEnv): Environment {
  const databaseUrl = config.DATABASE_URL;
  if (!databaseUrl?.trim()) throw new Error('Missing required environment variable: DATABASE_URL');

  const port = Number(config.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT is invalid');

  return {
    databaseUrl,
    port,
    apiPrefix: `/${(config.API_PREFIX || 'api/v1').replace(/^\/+|\/+$/g, '')}`,
    trustProxy: parseTrustProxy(config.TRUST_PROXY ?? 'loopback'),
    secureCookies: config.NODE_ENV === 'production',
    email: parseEmail(config),
    corsOrigins: (config.CORS_ORIGINS ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    jwt: parseJwt(config),
  };
}
