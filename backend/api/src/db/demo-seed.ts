/**
 * Populates a seeded database with realistic demo data: SWE/CSE routines,
 * ~900 student and 40 faculty card holders, payments, requests, tickets and notices.
 */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { addDays, dhakaDate } from '@diu/shared';
import type { DB } from './client.js';
import {
  classSessions, dayPasses, notices, payments, routes, routineVersions, semesters, tickets, timeSlots, transportCards, userProfiles, users,
} from './schema.js';
import { DEMO_PEOPLE, MockDirectory } from '../auth/providers.js';
import { deterministicUuid, SAMPLE_FEES } from './seed-data.js';
import { encrypt, randomToken } from '../lib/crypto.js';
import { nextTicketNumber } from '../modules/tickets/routes.js';

export async function populateDemoData(db: DB, key: Buffer, opts: { deterministic?: boolean } = {}): Promise<{ students: number; faculty: number; skipped?: boolean }> {
  const idOf = (k: string) => (opts.deterministic ? { id: deterministicUuid(k) } : {});
  const makeId = (k: string) => (opts.deterministic ? deterministicUuid(k) : randomUUID());
  let seed = 20261119;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!;

  const [sem] = await db.select().from(semesters).where(eq(semesters.isCurrent, true));
  if (!sem) throw new Error('Run seed before populating demo data.');
  const existing = await db.execute(sql`select count(*)::int as n from transport_cards`);
  if (Number((existing as unknown as { rows: { n: number }[] }).rows[0]!.n) > 0) {
    return { students: 0, faculty: 0, skipped: true };
  }

  const routeRows = await db.select().from(routes);
  const regular = routeRows.filter((r) => r.kind === 'regular');
  const weights: Record<string, number> = {
    R1: 14, R2: 12, R3: 8, R4: 14, R5: 5, R6: 6, R7: 5, R8: 8, R9: 4, R10: 5, R11: 8, R12: 5, R13: 6,
    'R-01': 26, 'R-02': 22, 'R-03': 18, 'R-04': 12, 'R-05': 10, 'SH-1': 12,
  };
  const weighted = routeRows.flatMap((r) => Array(weights[r.code] ?? 5).fill(r));
  const byCode = (...codes: string[]) => codes.map((c) => routeRows.find((r) => r.code === c)).find(Boolean) ?? routeRows[0]!;
  const namedRoute: Record<string, typeof routeRows[number]> = { '232-35-797': byCode('R4', 'R-01'), '232-35-798': byCode('R2', 'R-02') };
  const staffRouteIds = new Set((await db.selectDistinct({ id: timeSlots.routeId }).from(timeSlots).where(eq(timeSlots.audience, 'faculty'))).map((r) => r.id));
  const staffRoutes = regular.filter((r) => staffRouteIds.has(r.id));

  /* ---------- routines ---------- */
  const STARTS = [510, 600, 690, 780, 870, 960];
  const TEACHERS = ['RI', 'NRS', 'TBR', 'KMR', 'ABK', 'SAK', 'FIS', 'MHK', 'RBA', 'JNT', 'SMA', 'AKZ', 'NZH', 'MTI', 'RKH', 'SHB', 'TAR', 'MNA', 'KRS', 'FHM'];
  const DAYS = [0, 1, 2, 3, 4, 5, 6];
  for (const [dept, batches] of [['SWE', [39, 40, 41, 42, 43, 44, 45]], ['CSE', [55, 56, 57, 58, 59, 60, 61, 62, 63]]] as const) {
    const [v] = await db.insert(routineVersions).values({ ...idOf(`rv:${dept}`), department: dept, fileName: `${dept.toLowerCase()}-routine-demo.csv`, contentHash: `demo-${dept}`, status: 'active', activatedAt: new Date() }).returning();
    const rows = [];
    for (const b of batches) for (const s of 'ABCDEFGH') for (const wd of DAYS) {
      const friday = wd === 5;
      if (rnd() < (friday ? 0.75 : 0.25)) continue;
      const first = friday ? 1 + Math.floor(rnd() * 2) : Math.floor(rnd() * 4);
      const n = 1 + Math.floor(rnd() * (friday ? 2 : 3));
      for (let k = 0; k < n && first + k < STARTS.length; k++) {
        rows.push({ routineVersionId: v!.id, department: dept, batch: String(b), section: s, teacherInitial: pick(TEACHERS), weekday: wd, startMinutes: STARTS[first + k]!, endMinutes: STARTS[first + k]! + 90, courseCode: `${dept}${300 + Math.floor(rnd() * 200)}`, room: `AB4-${600 + Math.floor(rnd() * 20)}` });
      }
    }
    for (let i = 0; i < rows.length; i += 500) await db.insert(classSessions).values(rows.slice(i, i + 500));
    await db.update(routineVersions).set({ sessionCount: rows.length }).where(eq(routineVersions.id, v!.id));
  }

  /* ---------- riders with paid cards ---------- */
  const directory = new MockDirectory();
  const today = dhakaDate();
  const METHODS = ['bKash', 'bKash', 'bKash', 'Nagad', 'Nagad', 'Card', 'Rocket'];
  const ids = new Set<string>(Object.keys(namedRoute));
  const deptOf = new Map<string, 'SWE' | 'CSE'>(Object.keys(namedRoute).map((id) => [id, 'SWE']));
  while (ids.size < 900) {
    const swe = rnd() < 0.55;
    const uid = `${pick(['22', '23', '24'])}${1 + Math.floor(rnd() * 3)}-${swe ? '35' : '15'}-${String(Math.floor(rnd() * 999)).padStart(3, '0')}`;
    if (!ids.has(uid)) { ids.add(uid); deptOf.set(uid, swe ? 'SWE' : 'CSE'); }
  }
  function demoBatch(uid: string, fromDirectory?: string): string {
    if (DEMO_PEOPLE[uid]?.batch) return DEMO_PEOPLE[uid]!.batch!;
    if (deptOf.get(uid) === 'CSE') return String(55 + Math.floor(rnd() * 9));
    const b = Number(fromDirectory);
    return b >= 39 && b <= 45 ? String(b) : String(39 + Math.floor(rnd() * 7));
  }
  let tranN = 1;
  const userRows: (typeof users.$inferInsert)[] = [];
  const profileRows: (typeof userProfiles.$inferInsert)[] = [];
  const cardRows: (typeof transportCards.$inferInsert)[] = [];
  const paymentRows: (typeof payments.$inferInsert)[] = [];

  for (const uid of ids) {
    const p = (await directory.lookup(uid))!;
    const route = namedRoute[uid] ?? pick(weighted);
    const category = namedRoute[uid] ? p.category : p.category === 'hall_resident' && route.kind !== 'shuttle' ? 'student_tri_semester' : p.category;
    const userId = makeId(`user:${uid}`);
    userRows.push({ id: userId, universityId: uid, name: p.name, role: 'student', category, homeRouteId: route.id });
    profileRows.push({ userId, department: deptOf.get(uid) === 'CSE' ? 'Computer Science and Engineering' : 'Software Engineering', batch: demoBatch(uid, p.batch), section: DEMO_PEOPLE[uid]?.section ?? p.section, phone: p.phone, email: p.email });
    const paidOn = addDays(today, -Math.floor(rnd() * 14));
    let paidAt = new Date(`${paidOn}T${String(8 + Math.floor(rnd() * 14)).padStart(2, '0')}:${String(Math.floor(rnd() * 60)).padStart(2, '0')}:00+06:00`);
    if (paidAt > new Date()) paidAt = new Date(Date.now() - Math.floor(rnd() * 6 * 3600_000));
    const cardId = makeId(`card:${uid}`);
    cardRows.push({ id: cardId, userId, semesterId: sem.id, routeId: route.id, status: 'active', source: 'payment', issuedAt: paidAt, expiresOn: sem.endsOn, qrSecretEnc: encrypt(key, randomToken(32)) });
    const amount = SAMPLE_FEES[category];
    if (rnd() < 0.05) {
      const failTran = `DIU-TC-${paidOn.slice(2).replace(/-/g, '')}-F${String(tranN++).padStart(4, '0')}`;
      paymentRows.push({ ...idOf(`pay:${failTran}`), userId, cardId, semesterId: sem.id, amountBdt: amount, gateway: 'sslcommerz', tranId: failTran, status: 'failed', method: 'bKash', failureReason: 'Insufficient balance', createdAt: new Date(paidAt.getTime() - 600_000) });
    }
    const okTran = `DIU-TC-${paidOn.slice(2).replace(/-/g, '')}-${String(tranN++).padStart(5, '0')}`;
    paymentRows.push({ ...idOf(`pay:${okTran}`), userId, cardId, semesterId: sem.id, amountBdt: amount, gateway: 'sslcommerz', tranId: okTran, status: 'success', method: pick(METHODS), createdAt: paidAt, paidAt });
  }

  /* ---------- faculty riders who teach in those routines ---------- */
  for (let i = 0; i < 40; i++) {
    const initial = TEACHERS[i % TEACHERS.length]!;
    const uid = `7104${String(10 + i).padStart(2, '0')}`;
    const route = pick(staffRoutes.length ? staffRoutes : regular);
    const named = DEMO_PEOPLE[uid];
    const userId = makeId(`user:${uid}`);
    userRows.push({ id: userId, universityId: uid, name: named?.name ?? `Faculty ${initial}`, role: 'faculty', category: 'faculty', homeRouteId: route.id });
    profileRows.push({ userId, department: 'Software Engineering', teacherInitial: named?.teacherInitial ?? initial, designation: named?.designation ?? 'Lecturer' });
    cardRows.push({ id: makeId(`card:${uid}`), userId, semesterId: sem.id, routeId: route.id, status: 'active', source: 'payment', issuedAt: new Date(), expiresOn: sem.endsOn, qrSecretEnc: encrypt(key, randomToken(32)) });
  }

  for (let i = 0; i < userRows.length; i += 300) await db.insert(users).values(userRows.slice(i, i + 300));
  for (let i = 0; i < profileRows.length; i += 300) await db.insert(userProfiles).values(profileRows.slice(i, i + 300));
  for (let i = 0; i < cardRows.length; i += 300) await db.insert(transportCards).values(cardRows.slice(i, i + 300));
  for (let i = 0; i < paymentRows.length; i += 300) await db.insert(payments).values(paymentRows.slice(i, i + 300));

  /* ---------- things waiting for the transport office ---------- */
  for (const [uid, note] of [['232-35-812', 'Sports quota, letter from the Proctor'], ['241-11-205', 'Payment failed twice, asking to pay in cash']] as const) {
    const p = (await directory.lookup(uid))!;
    const r = pick(regular);
    const [u] = await db.insert(users).values({ ...idOf(`user:${uid}`), universityId: uid, name: p.name, role: 'student', category: p.category, homeRouteId: r.id }).returning({ id: users.id });
    await db.insert(userProfiles).values({ userId: u!.id, department: p.department, batch: p.batch, section: p.section, phone: p.phone });
    await db.insert(transportCards).values({ ...idOf(`card:${uid}`), userId: u!.id, semesterId: sem.id, routeId: r.id, status: 'pending_approval', reason: note });
  }
  const passUser = (await directory.lookup('233-15-020'))!;
  const [pu] = await db.insert(users).values({ ...idOf('user:233-15-020'), universityId: '233-15-020', name: passUser.name, role: 'student', category: 'student_tri_semester', homeRouteId: regular[1]!.id }).returning({ id: users.id });
  const next = addDays(today, 1);
  await db.insert(dayPasses).values([
    { ...idOf('dp:233-15-020:past'), userId: pu!.id, semesterId: sem.id, routeId: regular[1]!.id, travelDate: addDays(today, -7), status: 'used', autoApproved: true },
    { ...idOf('dp:233-15-020:next'), userId: pu!.id, semesterId: sem.id, routeId: regular[1]!.id, travelDate: next, status: 'pending', autoApproved: false },
  ]);

  const any = await db.select({ id: users.id }).from(users).where(eq(users.role, 'student')).limit(3);
  await db.insert(tickets).values([
    { ...idOf('ticket:0'), number: await nextTicketNumber(db, 'complaint'), kind: 'complaint', category: 'overcrowding', userId: any[0]!.id, routeId: regular[1]!.id, body: 'The 2:30 PM Uttara bus left about 20 people at DSC.' },
    { ...idOf('ticket:1'), number: await nextTicketNumber(db, 'suggestion'), kind: 'suggestion', category: 'other', userId: any[1]!.id, routeId: regular[2]!.id, body: 'Please add a 9:15 AM bus from Dhanmondi for 10:30 classes.' },
    { ...idOf('ticket:2'), number: await nextTicketNumber(db, 'help'), kind: 'help', subject: 'Card not showing', userId: any[2]!.id, body: 'I paid this morning but My Card still says pending.' },
  ]);
  await db.insert(notices).values([
    { ...idOf('notice:0'), title: 'Friday bus schedule', body: 'On Fridays buses leave for DSC at 7:30 AM and return at 11:30 AM and 4:30 PM (Savar route 11:50 AM and 4:50 PM).', audience: 'all' },
    { ...idOf('notice:1'), title: `${sem.name} transport card renewal is open`, body: 'Renew from the app to keep riding next semester.', audience: 'all' },
  ]);

  return { students: ids.size, faculty: 40 };
}
