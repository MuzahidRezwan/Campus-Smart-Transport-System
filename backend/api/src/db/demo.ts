/**
 * Fills a seeded development database with a realistic demo: an active SWE and
 * CSE routine, ~900 student and 40 faculty card holders with payments over the
 * last two weeks, a few requests, tickets and notices. Development only.
 *
 *   npm run db:seed && npm run db:demo
 */
import { connect } from './client.js';
import { populateDemoData } from './demo-seed.js';

if (process.env.NODE_ENV === 'production') { console.error('Refusing to load demo data in production.'); process.exit(1); }
if (!process.env.DATA_ENCRYPTION_KEY) { console.error('Set DATA_ENCRYPTION_KEY in .env first (the API must use the same key to read card QR secrets).'); process.exit(1); }

const database = await connect({ databaseUrl: process.env.DATABASE_URL, pgliteDir: process.env.PGLITE_DIR ?? './.data/pglite', migrate: true });
const key = Buffer.from(process.env.DATA_ENCRYPTION_KEY, 'base64');
const result = await populateDemoData(database.db, key);
if (result.skipped) {
  console.log('Demo data already loaded.');
} else {
  console.log(`Demo loaded: ${result.students} students and ${result.faculty} faculty with active cards, 2 routines, requests, tickets and notices.`);
}
await database.close();
