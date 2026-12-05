import '../src/config/load-environment.js';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '../src/generated/prisma/client.js';

// Seeds reference data only: rooms and default booking settings.
// No accounts are created here. Sign up in the app, then run
// `pnpm user:promote <email> ADMIN` once to make the first administrator.

const rooms = [
  {
    name: 'Seminar Hall 601',
    location: 'Level 6 · TNE Building',
    description: '601|6|4K Laser Projector,Dual Whiteboards,Lecture Capture,60W USB-C Pods',
    capacity: 40,
    autoApprove: false,
  },
  {
    name: 'Studio Room 602',
    location: 'Level 6 · TNE Building',
    description: '602|6|75" Interactive Display,Modular Tables,Glass Writable Wall',
    capacity: 24,
    autoApprove: false,
  },
  {
    name: 'Lecture Theatre 605',
    location: 'Level 6 · TNE Building',
    description: '605|6|Tiered Seating,Wireless Lavalier Mic,Dual Projection,Simulcast Rack',
    capacity: 80,
    autoApprove: false,
  },
];

const seedSettings = {
  timezone: 'Asia/Ho_Chi_Minh',
  openTime: '08:00',
  closeTime: '17:00',
  maxDurationMinutes: 240,
  maxAdvanceDays: 7,
  maxActiveBookingsPerUser: 3,
};

async function seed(prisma: Prisma.TransactionClient) {
  for (const room of rooms) {
    await prisma.room.upsert({ where: { name: room.name }, update: {}, create: room });
  }

  // The init migration inserts this row. Only replace its untouched defaults.
  await prisma.systemSetting.updateMany({
    where: {
      id: 'default',
      updatedById: null,
      timezone: 'Asia/Ho_Chi_Minh',
      openTime: '07:00',
      closeTime: '21:00',
      maxDurationMinutes: 240,
      maxAdvanceDays: 90,
      maxActiveBookingsPerUser: 5,
    },
    data: seedSettings,
  });
  await prisma.systemSetting.upsert({
    where: { id: 'default' },
    update: {},
    create: { id: 'default', ...seedSettings },
  });
}

export async function runSeed() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is required');

  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  try {
    await prisma.$transaction(seed, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: 30_000,
    });
  } finally {
    await prisma.$disconnect();
  }
}

if (import.meta.main) {
  await runSeed();
  console.info('Seed completed');
}
