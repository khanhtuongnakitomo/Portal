import { randomUUID } from 'node:crypto';
import * as argon2 from 'argon2';
import jwt from 'jsonwebtoken';
import { ConflictException, UnauthorizedException } from '../common/http-exceptions.js';
import type { JwtPayload, RefreshJwtPayload } from '../common/interfaces/jwt-payload.interface.js';
import type { Environment } from '../config/environment.js';
import { Prisma, UserStatus } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { LoginDto } from './dto/login.dto.js';
import type { RegisterDto } from './dto/register.dto.js';

const safeUserSelect = {
  id: true,
  email: true,
  fullName: true,
  role: true,
  status: true,
  studentProfile: { select: { studentCode: true } },
} as const;

type SafeUserRecord = Prisma.UserGetPayload<{ select: typeof safeUserSelect }>;

const uuidPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

/**
 * Two tabs can refresh with the same cookie at the same moment. The loser of that race
 * presents a token that was rotated a moment ago; within this window it gets a new access
 * token instead of being treated as a stolen token.
 */
const ROTATION_GRACE_MS = 10_000;

/** Returned to the router: the body fields plus the refresh cookie to set, if any. */
export interface AuthSession {
  accessToken: string;
  expiresIn: number;
  user: ReturnType<typeof toPublicUser>;
  refresh: { token: string; expiresIn: number } | null;
}

function toPublicUser(user: SafeUserRecord) {
  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    studentCode: user.studentProfile?.studentCode ?? null,
    role: user.role,
    status: user.status,
  };
}

export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtConfig: Environment['jwt'],
  ) {}

  async register(dto: RegisterDto): Promise<AuthSession> {
    const email = dto.email.trim().toLowerCase();
    const studentCode = dto.studentCode.trim().toUpperCase();
    const [emailExists, studentCodeExists] = await Promise.all([
      this.prisma.user.findUnique({ where: { email }, select: { id: true } }),
      this.prisma.studentProfile.findUnique({
        where: { studentCode },
        select: { userId: true },
      }),
    ]);
    if (emailExists || studentCodeExists) {
      throw new ConflictException('Email or student code is already registered');
    }

    const passwordHash = await argon2.hash(dto.password, { type: argon2.argon2id });
    const user = await this.prisma.user.create({
      data: {
        email,
        fullName: dto.fullName.trim(),
        passwordHash,
        studentProfile: { create: { studentCode } },
        auditLogs: {
          create: { action: 'USER_REGISTERED', targetType: 'User', targetId: email },
        },
      },
      select: safeUserSelect,
    });
    return this.startSession(user);
  }

  async login(dto: LoginDto): Promise<AuthSession> {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email.trim().toLowerCase() },
      include: { studentProfile: { select: { studentCode: true } } },
    });
    if (!user || !(await argon2.verify(user.passwordHash, dto.password))) {
      throw new UnauthorizedException('Invalid email or password');
    }
    if (user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException('Account is suspended');
    }
    // Opportunistic cleanup so the table only holds live tokens.
    await this.prisma.refreshToken.deleteMany({
      where: { userId: user.id, expiresAt: { lt: new Date() } },
    });
    return this.startSession(user);
  }

  /** Exchanges a refresh token for a new access token and rotates the refresh token. */
  async refresh(token: string | undefined): Promise<AuthSession> {
    const payload = this.verifyRefresh(token, false);
    if (!payload) throw new UnauthorizedException('Session expired. Please sign in again.');

    const record = await this.prisma.refreshToken.findUnique({
      where: { id: payload.jti },
      include: { user: { select: safeUserSelect } },
    });
    if (!record || record.userId !== payload.sub || record.familyId !== payload.fam) {
      throw new UnauthorizedException('Session expired. Please sign in again.');
    }

    const now = new Date();
    if (record.revokedAt) {
      const justRotated =
        record.replacedById !== null &&
        now.getTime() - record.revokedAt.getTime() < ROTATION_GRACE_MS;
      if (justRotated && record.user.status === UserStatus.ACTIVE) {
        return this.accessOnly(record.user);
      }
      // A revoked token came back: treat the family as stolen and end every session in it.
      await this.revokeFamily(record.familyId);
      throw new UnauthorizedException('Session expired. Please sign in again.');
    }
    if (record.expiresAt <= now) {
      throw new UnauthorizedException('Session expired. Please sign in again.');
    }
    if (record.user.status !== UserStatus.ACTIVE) {
      await this.revokeFamily(record.familyId);
      throw new UnauthorizedException('Account is suspended');
    }

    const nextId = randomUUID();
    const rotated = await this.prisma.$transaction(async (tx) => {
      // Conditional update: only one concurrent request can rotate a given token.
      const { count } = await tx.refreshToken.updateMany({
        where: { id: record.id, revokedAt: null },
        data: { revokedAt: now, replacedById: nextId },
      });
      if (count === 0) return false;
      await tx.refreshToken.create({
        data: {
          id: nextId,
          userId: record.userId,
          familyId: record.familyId,
          expiresAt: record.expiresAt,
        },
      });
      return true;
    });
    if (!rotated) return this.accessOnly(record.user);

    // The family keeps its original expiry: refreshing extends access, not the login itself.
    const remaining = Math.floor((record.expiresAt.getTime() - now.getTime()) / 1000);
    return {
      ...this.accessOnly(record.user),
      refresh: {
        token: this.signRefresh(record.userId, record.familyId, nextId, remaining),
        expiresIn: remaining,
      },
    };
  }

  /** Ends the session the refresh token belongs to. Never fails: logout must always work. */
  async logout(token: string | undefined): Promise<void> {
    const payload = this.verifyRefresh(token, true);
    if (!payload) return;
    const record = await this.prisma.refreshToken.findUnique({
      where: { id: payload.jti },
      select: { userId: true, familyId: true },
    });
    if (record && record.userId === payload.sub) await this.revokeFamily(record.familyId);
  }

  private async startSession(user: SafeUserRecord): Promise<AuthSession> {
    const id = randomUUID();
    const familyId = randomUUID();
    const { expiresIn } = this.jwtConfig.refresh;
    await this.prisma.refreshToken.create({
      data: {
        id,
        userId: user.id,
        familyId,
        expiresAt: new Date(Date.now() + expiresIn * 1000),
      },
    });
    return {
      ...this.accessOnly(user),
      refresh: { token: this.signRefresh(user.id, familyId, id, expiresIn), expiresIn },
    };
  }

  private accessOnly(user: SafeUserRecord): AuthSession {
    const payload: JwtPayload = { sub: user.id, email: user.email, type: 'access' };
    const { secret, expiresIn } = this.jwtConfig.access;
    const accessToken = jwt.sign(payload, secret, { expiresIn, ...this.claims() });
    return { accessToken, expiresIn, user: toPublicUser(user), refresh: null };
  }

  private signRefresh(userId: string, familyId: string, id: string, expiresIn: number) {
    const payload: RefreshJwtPayload = { sub: userId, fam: familyId, type: 'refresh' };
    return jwt.sign(payload, this.jwtConfig.refresh.secret, {
      expiresIn,
      jwtid: id,
      ...this.claims(),
    });
  }

  private verifyRefresh(token: string | undefined, ignoreExpiration: boolean) {
    if (!token) return null;
    let payload: unknown;
    try {
      payload = jwt.verify(token, this.jwtConfig.refresh.secret, {
        algorithms: ['HS256'],
        ignoreExpiration,
        issuer: this.jwtConfig.issuer,
        audience: this.jwtConfig.audience,
      });
    } catch {
      return null;
    }
    if (
      typeof payload !== 'object' ||
      payload === null ||
      !('type' in payload) ||
      payload.type !== 'refresh' ||
      !('sub' in payload) ||
      typeof payload.sub !== 'string' ||
      !uuidPattern.test(payload.sub) ||
      !('fam' in payload) ||
      typeof payload.fam !== 'string' ||
      !uuidPattern.test(payload.fam) ||
      !('jti' in payload) ||
      typeof payload.jti !== 'string' ||
      !uuidPattern.test(payload.jti)
    ) {
      return null;
    }
    return { sub: payload.sub, fam: payload.fam, jti: payload.jti };
  }

  private revokeFamily(familyId: string) {
    return this.prisma.refreshToken.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  private claims() {
    const { issuer, audience } = this.jwtConfig;
    return { ...(issuer ? { issuer } : {}), ...(audience ? { audience } : {}) };
  }
}
