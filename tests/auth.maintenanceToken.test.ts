import fs from "fs";
import os from "os";
import path from "path";
import request from "supertest";
import { createServer } from "../src/server";
import { openDatabase } from "../src/db/driver";
import { migrate } from "../src/db/migrations";
import { JobRepository } from "../src/store/jobRepository";
import { DeviceRepository } from "../src/store/deviceRepository";
import { UserRepository } from "../src/store/userRepository";
import { OrgRepository } from "../src/store/orgRepository";
import { OrgTokenRepository } from "../src/store/orgTokenRepository";
import { UserTokenRepository } from "../src/store/userTokenRepository";
import { communityRuntime } from "../src/editions/runtime";
import { isMaintenanceToken, MAINTENANCE_ROUTES } from "../src/auth";

const KEY = "0".repeat(64);
const MT = "m".repeat(40);
const ORG_TOKEN = "org-token-for-updater-0123456789";
const NOT_ALLOWED = "maintenance token not allowed here";

let dir: string;
let closeDb: () => void = () => {};
let userRepo: UserRepository;
let userId: number;

function makeApp(maintenanceToken: string | undefined) {
  const db = openDatabase(path.join(dir, "farm.db"));
  closeDb = () => db.close();
  migrate(db);
  const deviceRepo = new DeviceRepository(db);
  deviceRepo.seedIfEmpty("emulator-5554");
  userRepo = new UserRepository(db);
  const orgRepo = new OrgRepository(db);
  const orgTokenRepo = new OrgTokenRepository(db, KEY);
  const admin = userRepo.create({ username: "admin", email: "a@example.com", password: "x", isAdmin: true });
  const bob = userRepo.create({ username: "bob", email: "b@example.com", password: "x", isAdmin: false });
  userId = bob.id;
  const org = orgRepo.create("donable", [admin.id]);
  orgTokenRepo.create(org.id, "updater", ORG_TOKEN, admin.id);
  return createServer({
    userRepo, orgRepo, orgTokenRepo, userTokenRepo: new UserTokenRepository(db, KEY),
    sessionSecret: "test-session-secret", deviceId: "emulator-5554", deviceRepo,
    repo: new JobRepository(db), dataDir: dir, uploadDir: dir,
    maintenanceToken, editionFactory: communityRuntime,
  });
}
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "maint-token-")); });
afterEach(() => { closeDb(); fs.rmSync(dir, { recursive: true, force: true }); });

test("isMaintenanceToken is constant-time-safe and never true for unset or empty", () => {
  expect(isMaintenanceToken(`Bearer ${MT}`, MT)).toBe(true);
  expect(isMaintenanceToken(`Bearer ${MT}`, undefined)).toBe(false);
  expect(isMaintenanceToken(`Bearer ${MT}`, "")).toBe(false);
  expect(isMaintenanceToken("Bearer ", "")).toBe(false);
  expect(isMaintenanceToken(undefined, MT)).toBe(false);
  expect(isMaintenanceToken(`Bearer ${MT}x`, MT)).toBe(false);
  expect(isMaintenanceToken(MT, MT)).toBe(false);
  expect(MAINTENANCE_ROUTES.length).toBe(4);
});

test("token reads maintenance without X-Org-Id", async () => {
  const res = await request(makeApp(MT)).get("/api/maintenance").set(bearer(MT));
  expect(res.status).toBe(200);
});

test("token reads version and edition", async () => {
  const app = makeApp(MT);
  expect((await request(app).get("/api/version?waitForMaestro=false").set(bearer(MT))).status).toBe(200);
  expect((await request(app).get("/api/edition").set(bearer(MT))).status).toBe(200);
});

test("token can reach PUT /api/admin/maintenance past the allowlist", async () => {
  const res = await request(makeApp(MT)).put("/api/admin/maintenance").set(bearer(MT)).send({ requested: true });
  expect(res.status).toBe(200);
  expect(res.body.requested).toBe(true);
  expect(res.body.requestedBy).toBe("maintenance-service");
});

test("token cannot reach other routes", async () => {
  const app = makeApp(MT);
  for (const [method, url] of [["get", "/api/jobs"], ["post", "/run"], ["get", "/api/me/orgs"], ["get", "/api/admin/users"]] as const) {
    const res = await request(app)[method](url).set(bearer(MT));
    expect([method, url, res.status]).toEqual([method, url, 403]);
    expect([method, url, res.body.error]).toEqual([method, url, NOT_ALLOWED]);
  }
});

test("token cannot mutate admin state", async () => {
  const app = makeApp(MT);
  const res = await request(app).patch(`/api/admin/users/${userId}`).set(bearer(MT)).send({ isAdmin: true });
  expect(res.status).toBe(403);
  expect(res.body.error).toBe(NOT_ALLOWED);
  expect(userRepo.getById(userId)?.isAdmin).toBe(false);
  const put = await request(app).put(`/api/admin/users/${userId}`).set(bearer(MT)).send({ isAdmin: true });
  expect(put.status).toBe(403);
  expect(userRepo.getById(userId)?.isAdmin).toBe(false);
});

test("unset or empty token is never accepted", async () => {
  const app = makeApp(undefined);
  expect((await request(app).get("/api/maintenance").set("Authorization", "Bearer ")).status).toBe(401);
  const res = await request(app).get("/api/maintenance").set("Authorization", "Bearer x");
  expect(res.status).toBe(403);
  expect(res.body.error).toBe("invalid token");
});

test("wrong token is rejected", async () => {
  const res = await request(makeApp(MT)).get("/api/maintenance").set(bearer(MT + "x"));
  expect(res.status).toBe(403);
  expect(res.body.error).toBe("invalid token");
});

test.each([[MT], [undefined]])("org token still reads maintenance and version without X-Org-Id (maintenanceToken=%s)", async (configured) => {
  const app = makeApp(configured);
  expect((await request(app).get("/api/maintenance").set(bearer(ORG_TOKEN))).status).toBe(200);
  expect((await request(app).get("/api/version?waitForMaestro=false").set(bearer(ORG_TOKEN))).status).toBe(200);
});
