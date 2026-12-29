import { prisma } from '../lib/prisma.js';

async function verifyDatabase() {
  try {
    const [users, monitors, checks, incidents] = await Promise.all([
      prisma.user.count(),
      prisma.monitor.count(),
      prisma.check.count(),
      prisma.incident.count(),
    ]);

    console.log('PulseWatch Database Verification');
    console.log('--------------------------------');
    console.log(`Users:     ${users}`);
    console.log(`Monitors:  ${monitors}`);
    console.log(`Checks:    ${checks}`);
    console.log(`Incidents: ${incidents}`);
  } catch (error) {
    console.error('Database verification failed:', error);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

verifyDatabase();