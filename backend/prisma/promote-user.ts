import '../src/config/load-environment.js';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, Role, UserStatus } from '../src/generated/prisma/client.js';

// One-time bootstrap: give an already-registered account the ADMIN or MANAGER role.
// Usage: pnpm user:promote <email> [ADMIN|MANAGER]
// After the first admin exists, change roles from the Admin screen instead.

const [rawEmail, rawRole = 'ADMIN'] = process.argv.slice(2);
const email = rawEmail?.trim().toLowerCase();
const role = rawRole.trim().toUpperCase();

if (!email || (role !== Role.ADMIN && role !== Role.MANAGER)) {
  console.error('Usage: pnpm user:promote <email> [ADMIN|MANAGER]');
  process.exit(1);
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
try {
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, role: true, status: true },
  });
  if (!user) {
    throw new Error(
      `No account with email ${email}. Register in the app first, then run this again.`,
    );
  }
  if (user.status !== UserStatus.ACTIVE) {
    throw new Error(`Account ${email} is ${user.status}; only ACTIVE accounts can be promoted.`);
  }
  if (user.role === role) {
    console.info(`${email} is already ${role}; nothing to do.`);
  } else {
    await prisma.$transaction(async (tx) => {
      await tx.studentProfile.deleteMany({ where: { userId: user.id } });
      await tx.managerProfile.deleteMany({ where: { userId: user.id } });
      await tx.adminProfile.deleteMany({ where: { userId: user.id } });
      await tx.user.update({ where: { id: user.id }, data: { role } });
      if (role === Role.ADMIN) await tx.adminProfile.create({ data: { userId: user.id } });
      else await tx.managerProfile.create({ data: { userId: user.id } });
      await tx.auditLog.create({
        data: {
          action: 'USER_ROLE_CHANGED',
          targetType: 'User',
          targetId: user.id,
          metadata: { role, previousRole: user.role, via: 'user:promote' },
        },
      });
    });
    console.info(
      `${email}: ${user.role} -> ${role}. Sign out and back in to pick up the new role.`,
    );
  }
} finally {
  await prisma.$disconnect();
}
