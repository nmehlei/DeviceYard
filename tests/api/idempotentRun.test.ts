import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomBytes, randomUUID} from 'node:crypto';
import request from 'supertest';
import {createServer, type ServerHandle} from '../../src/server';
import {openDatabase, type Db} from '../../src/db/driver';
import {migrate} from '../../src/db/migrations';
import {IdempotencyConflict, JobRepository} from '../../src/store/jobRepository';
import {DeviceRepository} from '../../src/store/deviceRepository';
import {UserRepository} from '../../src/store/userRepository';
import {OrgRepository} from '../../src/store/orgRepository';
import {OrgTokenRepository} from '../../src/store/orgTokenRepository';
import {UserTokenRepository} from '../../src/store/userTokenRepository';
import {fakeStream} from '../helpers/fakeControlStream';

const SESSION_SECRET = 'test-secret-at-least-32-characters-long';
const token = randomBytes(24).toString('hex');

let dir: string, db: Db, app: ServerHandle, jobs: JobRepository;

/** Forces the race: both requests' pre-insert key lookups miss, so whichever
 * inserts second loses at createJob's unique index. The first two calls are
 * always those two handler lookups (createJob only queries the key after a
 * failed insert, which needs both requests past their lookup). Returns the
 * createJob spy so a test can prove the IdempotencyConflict path ran. */
const forceRace = () => {
  jest.spyOn(jobs, 'findJobByIdempotencyKey').mockReturnValueOnce(undefined).mockReturnValueOnce(undefined);
  return jest.spyOn(jobs, 'createJob');
};
const conflictThrows = (spy: jest.SpyInstance) =>
  spy.mock.results.filter((r) => r.type === 'throw' && r.value instanceof IdempotencyConflict).length;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idempotent-run-'));
  fs.mkdirSync(path.join(dir, 'uploads'));
  db = openDatabase(path.join(dir, 'farm.db')); migrate(db); jobs = new JobRepository(db);
  const devices = new DeviceRepository(db); devices.seedIfEmpty('phone');
  const users = new UserRepository(db), orgs = new OrgRepository(db);
  const key = randomBytes(32).toString('hex');
  const tokens = new OrgTokenRepository(db, key), pats = new UserTokenRepository(db, key);
  const user = users.create({username: 'admin', email: 'admin@example.com', password: randomBytes(16).toString('hex'), isAdmin: true});
  const org = orgs.create('test', [user.id]); tokens.create(org.id, 'test', token, user.id);
  app = createServer({repo: jobs, deviceRepo: devices, userRepo: users, orgRepo: orgs, orgTokenRepo: tokens, userTokenRepo: pats,
    sessionSecret: SESSION_SECRET, deviceId: 'phone', dataDir: dir, uploadDir: path.join(dir, 'uploads'),
    scheduler: {submit: () => {}}, schedulerTickMs: 0, startControlStream: async () => fakeStream().stream,
    resolveAppId: async () => ({appId: 'example.app', appVersion: null})});
});
afterEach(async () => {jest.restoreAllMocks(); app.scheduler.stop?.(); await app.control.close(); db.close(); fs.rmSync(dir, {recursive: true, force: true});});

const submit = (key?: string, flows = '["test"]', apk = 'fixture') => {
  const req = request(app).post('/run').set('Authorization', `Bearer ${token}`);
  if (key !== undefined) req.set('Idempotency-Key', key);
  return req.attach('apk', Buffer.from(apk), 'app.apk').attach('flowsArchive', Buffer.from('fixture'), 'flows.tar.gz').field('flows', flows);
};
const uploads = () => fs.readdirSync(path.join(dir, 'uploads'));
const jobInputs = () => {
  try { return fs.readdirSync(path.join(dir, 'job-inputs')); } catch { return []; }
};

test('same key and body returns the same job and creates one row', async () => {
  const key = randomUUID();
  const first = await submit(key);
  const second = await submit(key);
  expect(first.status).toBe(202);
  expect(second.status).toBe(202);
  expect(second.body).toEqual({id: first.body.id, status: 'queued'});
  expect(jobs.listJobs('test')).toHaveLength(1);
  expect(uploads()).toEqual([]);
  expect(jobInputs()).toEqual([first.body.id]);
});

test('same key with a different body is 409', async () => {
  const key = randomUUID();
  const first = await submit(key);
  expect(first.status).toBe(202);
  const otherFlows = await submit(key, '["other"]');
  expect(otherFlows.status).toBe(409);
  // A different upload with the same fields is a different request too.
  const otherApk = await submit(key, '["test"]', 'another apk');
  expect(otherApk.status).toBe(409);
  expect(jobs.listJobs('test')).toHaveLength(1);
  expect(uploads()).toEqual([]);
  expect(jobInputs()).toEqual([first.body.id]);
});

test('concurrent duplicates create one job', async () => {
  const key = randomUUID();
  const createJob = forceRace();
  const [a, b] = await Promise.all([submit(key), submit(key)]);
  expect(conflictThrows(createJob)).toBe(1);
  expect(a.status).toBe(202);
  expect(b.status).toBe(202);
  expect(a.body.id).toBe(b.body.id);
  expect(jobs.listJobs('test')).toHaveLength(1);
  expect(uploads()).toEqual([]);
  expect(jobInputs()).toEqual([a.body.id]);
});

test('concurrent same key with different bodies', async () => {
  const key = randomUUID();
  const createJob = forceRace();
  const responses = await Promise.all([submit(key), submit(key, '["other"]')]);
  expect(conflictThrows(createJob)).toBe(1);
  const statuses = responses.map((r) => r.status).sort();
  expect(statuses).toEqual([202, 409]);
  const winner = responses.find((r) => r.status === 202)!;
  expect(jobs.listJobs('test').map((j) => j.id)).toEqual([winner.body.id]);
  expect(uploads()).toEqual([]);
  expect(jobInputs()).toEqual([winner.body.id]);
});

test('no header behaves as today', async () => {
  const first = await submit();
  const second = await submit();
  expect(first.status).toBe(202);
  expect(second.status).toBe(202);
  expect(first.body.id).not.toBe(second.body.id);
  expect(jobs.listJobs('test')).toHaveLength(2);
});

test('malformed key is 400', async () => {
  for (const key of ['short', 'has space in it', 'x'.repeat(129), 'bad_underscore_key']) {
    const response = await submit(key);
    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/Idempotency-Key/);
  }
  expect(jobs.listJobs('test')).toEqual([]);
  expect(uploads()).toEqual([]);
});

test('the same key in another org is independent', () => {
  const key = randomUUID();
  const a = jobs.createJob('org-a', ['f'], undefined, 'example.app', null, undefined, [], 'disabled', {key, fingerprint: 'fp-a'});
  const b = jobs.createJob('org-b', ['f'], undefined, 'example.app', null, undefined, [], 'disabled', {key, fingerprint: 'fp-b'});
  expect(a.id).not.toBe(b.id);
  expect(jobs.findJobByIdempotencyKey('org-a', key)).toEqual({id: a.id, fingerprint: 'fp-a'});
  expect(jobs.findJobByIdempotencyKey('org-b', key)).toEqual({id: b.id, fingerprint: 'fp-b'});
  expect(() => jobs.createJob('org-a', ['f'], undefined, 'example.app', null, undefined, [], 'disabled', {key, fingerprint: 'fp-a'}))
    .toThrow(expect.objectContaining({name: 'IdempotencyConflict', existingJobId: a.id}));
});
