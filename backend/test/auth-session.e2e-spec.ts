import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { REFRESH_COOKIE } from '../src/auth/refresh-cookie.js';
import { validateEnvironment } from '../src/config/environment.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';

const runId = randomUUID();
const email = `session-${runId}@tne.local`;
const password = 'E2ePassword123!';
const api = '/api/v1';

type AuthBody = { accessToken: string; expiresIn: number; user: { id: string } };

function refreshCookie(response: request.Response) {
  const header = response.headers['set-cookie'] as unknown as string[] | undefined;
  return header?.find((cookie) => cookie.startsWith(`${REFRESH_COOKIE}=`));
}

function cookieValue(setCookie: string | undefined) {
  return setCookie?.split(';')[0] ?? '';
}

describe('auth sessions with refresh tokens (e2e)', () => {
  let app: Express;
  let prisma: PrismaService;

  beforeAll(async () => {
    ({ app, prisma } = createApp(
      undefined,
      validateEnvironment({
        DATABASE_URL: process.env.DATABASE_URL,
        JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
        JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
        JWT_ACCESS_EXPIRES_IN: '15m',
        JWT_REFRESH_EXPIRES_IN: '7d',
      }),
    ));
    await request(app)
      .post(`${api}/auth/register`)
      .send({ email, fullName: 'Session Student', studentCode: `S-${runId}`, password })
      .expect(201);
  });

  afterAll(async () => {
    if (!prisma) return;
    try {
      await prisma.user.deleteMany({ where: { email } });
    } finally {
      await prisma.$disconnect();
    }
  });

  async function login() {
    const response = await request(app)
      .post(`${api}/auth/login`)
      .send({ email, password })
      .expect(200);
    return { body: response.body as AuthBody, cookie: cookieValue(refreshCookie(response)) };
  }

  it('sets an httpOnly, strict, auth-scoped refresh cookie and keeps the token out of the body', async () => {
    const response = await request(app)
      .post(`${api}/auth/login`)
      .send({ email, password })
      .expect(200);
    const setCookie = refreshCookie(response);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Strict/i);
    expect(setCookie).toMatch(/Path=\/api\/v1\/auth/i);
    expect(response.body).not.toHaveProperty('refresh');
    expect(response.body).not.toHaveProperty('refreshToken');
    expect((response.body as AuthBody).expiresIn).toBe(900);
  });

  it('rotates the refresh token and issues a working access token', async () => {
    const { cookie } = await login();
    const refreshed = await request(app)
      .post(`${api}/auth/refresh`)
      .set('Cookie', cookie)
      .expect(200);
    const next = cookieValue(refreshCookie(refreshed));
    expect(next).not.toBe('');
    expect(next).not.toBe(cookie);
    await request(app)
      .get(`${api}/users/me`)
      .set('Authorization', `Bearer ${(refreshed.body as AuthBody).accessToken}`)
      .expect(200);
  });

  it('tolerates a concurrent refresh with the just-rotated token, without rotating again', async () => {
    const { cookie } = await login();
    await request(app).post(`${api}/auth/refresh`).set('Cookie', cookie).expect(200);
    const late = await request(app).post(`${api}/auth/refresh`).set('Cookie', cookie).expect(200);
    expect(refreshCookie(late)).toBeUndefined();
  });

  it('revokes the whole family when an old refresh token is reused later', async () => {
    const { cookie, body } = await login();
    const rotated = await request(app)
      .post(`${api}/auth/refresh`)
      .set('Cookie', cookie)
      .expect(200);
    const current = cookieValue(refreshCookie(rotated));

    // Age the rotation past the concurrency grace window.
    await prisma.refreshToken.updateMany({
      where: { userId: body.user.id, replacedById: { not: null } },
      data: { revokedAt: new Date(Date.now() - 60_000) },
    });

    await request(app).post(`${api}/auth/refresh`).set('Cookie', cookie).expect(401);
    // The legitimate, newest token is now revoked too.
    await request(app).post(`${api}/auth/refresh`).set('Cookie', current).expect(401);
  });

  it('logs out by revoking the session and clearing the cookie', async () => {
    const { cookie } = await login();
    const response = await request(app)
      .post(`${api}/auth/logout`)
      .set('Cookie', cookie)
      .expect(204);
    expect(refreshCookie(response)).toMatch(/Expires=Thu, 01 Jan 1970/);
    await request(app).post(`${api}/auth/refresh`).set('Cookie', cookie).expect(401);
  });

  it('rejects refresh without a cookie or with a forged token, and refuses suspended users', async () => {
    await request(app).post(`${api}/auth/refresh`).expect(401);
    await request(app)
      .post(`${api}/auth/refresh`)
      .set('Cookie', `${REFRESH_COOKIE}=not-a-jwt`)
      .expect(401);
    await request(app).post(`${api}/auth/logout`).expect(204);

    const { cookie, body } = await login();
    await prisma.user.update({ where: { id: body.user.id }, data: { status: 'SUSPENDED' } });
    try {
      await request(app).post(`${api}/auth/refresh`).set('Cookie', cookie).expect(401);
    } finally {
      await prisma.user.update({ where: { id: body.user.id }, data: { status: 'ACTIVE' } });
    }
  });
});
