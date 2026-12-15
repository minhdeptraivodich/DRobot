import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PrismaClient } from '@prisma/client';

export async function testDatabase() {
  const directory = await mkdtemp(join(process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : tmpdir(), 'drobot-test-'));
  const url = `file:${join(directory, 'test.db').replaceAll('\\', '/')}`;
  const prisma = new PrismaClient({ datasourceUrl: url });
  const migrations = new URL('../prisma/migrations/', import.meta.url);
  for (const entry of (await readdir(migrations, { withFileTypes: true })).filter(e => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    // Semicolons inside explanatory SQL comment lines are not statements.
    const sql = (await readFile(new URL(`${entry.name}/migration.sql`, migrations), 'utf8')).replace(/^\s*--[^\r\n]*$/gm, '');
    for (const statement of sql.split(';').map(s => s.trim()).filter(Boolean)) await prisma.$executeRawUnsafe(statement);
  }
  return { prisma, url, directory };
}
