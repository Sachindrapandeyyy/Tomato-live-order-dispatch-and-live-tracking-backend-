import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const template = await readFile('.env.example', 'utf8');
const value = template
  .replaceAll('REPLACE_DB_PASSWORD', randomBytes(24).toString('hex'))
  .replace('REPLACE_JWT_SECRET', randomBytes(48).toString('hex'));
try {
  await writeFile('.env', value, { flag: 'wx', mode: 0o600 });
  console.log('Created .env for local evaluation.');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.log('Preserved existing .env.');
}
