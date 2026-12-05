// tests/mcp/client.test.ts
import http from "http";
import type { AddressInfo } from "net";
import fs from "fs";
import os from "os";
import path from "path";
import { createFarmClient, FarmError, retryDelays } from "../../src/mcp/client";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

let server: http.Server;
let handler: Handler;
let baseUrl: string;

beforeAll(async () => {
  server = http.createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Retries are exercised in their own describe block; tests about the
 * terminal error just need the loop to end quickly. Each skipped wait jumps a
 * fake clock 100s, so the 5 minute budget is gone after a few attempts. */
const fastFail = () => {
  let clock = 0;
  return { sleep: async () => { clock += 100000; }, now: () => clock };
};

const client = () => createFarmClient({ farmUrl: baseUrl, token: "s3cret", timeoutMs: 2000 });

describe("getJson", () => {
  it("sends the bearer token in the Authorization header", async () => {
    let seen: string | undefined;
    handler = (req, res) => {
      seen = req.headers.authorization;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    };
    await expect(client().getJson<{ ok: boolean }>("/api/jobs")).resolves.toEqual({ ok: true });
    expect(seen).toBe("Bearer s3cret");
  });

  it("never puts the token in the URL, where it would land in access logs", async () => {
    let seenUrl: string | undefined;
    handler = (req, res) => {
      seenUrl = req.url;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    };
    await client().getJson("/api/jobs?limit=5");
    expect(seenUrl).toBe("/api/jobs?limit=5");
    expect(seenUrl).not.toContain("s3cret");
  });

  it("maps 401 to kind 'auth'", async () => {
    handler = (_req, res) => { res.writeHead(401); res.end("nope"); };
    const err = await client().getJson("/api/jobs").catch((e) => e as FarmError);
    expect(err).toBeInstanceOf(FarmError);
    expect((err as FarmError).kind).toBe("auth");
    expect((err as FarmError).status).toBe(401);
  });

  // I2: the pre-fix code read the 403 body and then discarded it, throwing a
  // fixed "Check MOBILE_FARM_TOKEN" message regardless of what the server
  // actually said. That loses the one piece of information ("not a member of
  // that org", "this token belongs to a person, not an org...") that tells
  // the agent (or its human) what to actually do differently.
  it("includes the server's own reason in the error, not just a fixed hint", async () => {
    handler = (_req, res) => {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "this token belongs to a person, not an org - name the org with the X-Org-Id header" }));
    };
    const err = await client().getJson("/api/devices").catch((e) => e as FarmError);
    expect((err as FarmError).kind).toBe("auth");
    expect((err as FarmError).message).toContain("this token belongs to a person, not an org");
  });

  it("maps 404 to kind 'not_found'", async () => {
    handler = (_req, res) => { res.writeHead(404); res.end("gone"); };
    const err = await client().getJson("/api/jobs/x").catch((e) => e as FarmError);
    expect((err as FarmError).kind).toBe("not_found");
  });

  it("maps 500 to kind 'server' and includes the body for diagnosis", async () => {
    handler = (_req, res) => { res.writeHead(500); res.end("boom"); };
    const err = await client().getJson("/api/jobs").catch((e) => e as FarmError);
    expect((err as FarmError).kind).toBe("server");
    expect((err as FarmError).message).toContain("boom");
  });

  it("redacts the token if the server echoes it back in an error body", async () => {
    handler = (_req, res) => { res.writeHead(500); res.end("token s3cret rejected"); };
    const err = await client().getJson("/api/jobs").catch((e) => e as FarmError);
    expect((err as FarmError).message).not.toContain("s3cret");
    expect((err as FarmError).message).toContain("<redacted>");
  });

  it("maps a connection failure to kind 'unreachable' without leaking credentials", async () => {
    const dead = createFarmClient({ farmUrl: "http://127.0.0.1:1", token: "s3cret", timeoutMs: 2000, ...fastFail() });
    const err = await dead.getJson("/api/jobs").catch((e) => e as FarmError);
    expect((err as FarmError).kind).toBe("unreachable");
    expect((err as FarmError).message).not.toContain("s3cret");
  });

  it("maps a slow response to kind 'timeout'", async () => {
    handler = () => { /* never respond */ };
    const slow = createFarmClient({ farmUrl: baseUrl, token: "s3cret", timeoutMs: 150, ...fastFail() });
    const err = await slow.getJson("/api/jobs").catch((e) => e as FarmError);
    expect((err as FarmError).kind).toBe("timeout");
  });

  it("lets one call take a tighter timeout than the client default", async () => {
    // A poll for a job that already finished must not inherit the 15-minute
    // default: a stalled connection then outlives the pipeline's own job limit.
    handler = () => { /* never respond */ };
    const started = Date.now();
    const err = await createFarmClient({ farmUrl: baseUrl, token: "s3cret", timeoutMs: 60_000, ...fastFail() })
      .getJson("/api/jobs/x", { timeoutMs: 150 })
      .catch((e) => e as FarmError);
    expect((err as FarmError).kind).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("times out a response whose headers arrive but whose body then stalls", async () => {
    // The failure the old code could not see: the timer was cleared as soon
    // as fetch() resolved (headers received), leaving the body read - which
    // is where a host at 99% disk actually stalls - completely unbounded.
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"partial":');
      // body deliberately never completed, connection left open
    };
    const slow = createFarmClient({ farmUrl: baseUrl, token: "s3cret", timeoutMs: 200, ...fastFail() });
    const err = await slow.getJson("/api/jobs").catch((e) => e as FarmError);
    expect(err).toBeInstanceOf(FarmError);
    expect((err as FarmError).kind).toBe("timeout");
  });

  it("turns a 200 that is not JSON into a FarmError, not a raw SyntaxError", async () => {
    // A misconfigured MOBILE_FARM_URL landing on dashboard HTML, or a proxy
    // interstitial. res.json() would have thrown a SyntaxError straight past
    // the redaction funnel.
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<!doctype html><html><body>login</body></html>");
    };
    const err = await client().getJson("/api/jobs").catch((e) => e as Error);
    expect(err).toBeInstanceOf(FarmError);
    expect(err).not.toBeInstanceOf(SyntaxError);
    expect((err as FarmError).kind).toBe("server");
    expect((err as FarmError).message).toContain("non-JSON");
  });

  it("redacts the token from a non-JSON body it echoes back", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html>token s3cret</html>");
    };
    const err = await client().getJson("/api/jobs").catch((e) => e as FarmError);
    expect((err as FarmError).message).not.toContain("s3cret");
  });
});

describe("getBinary", () => {
  it("returns raw bytes and the declared content type", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(Buffer.from([1, 2, 3]));
    };
    const out = await client().getBinary("/api/artifacts/1");
    expect(out.contentType).toBe("image/png");
    expect(Array.from(out.bytes)).toEqual([1, 2, 3]);
    expect(out.partial).toBe(false);
    expect(out.totalBytes).toBe(3);
  });

  it("sends a Range header and reports the total size from Content-Range", async () => {
    let seenRange: string | undefined;
    handler = (req, res) => {
      seenRange = req.headers.range;
      res.writeHead(206, { "Content-Type": "video/mp4", "Content-Range": "bytes 0-0/12345678" });
      res.end(Buffer.from([9]));
    };
    const out = await client().getBinary("/api/artifacts/1", { start: 0, end: 0 });
    expect(seenRange).toBe("bytes=0-0");
    expect(out.partial).toBe(true);
    expect(out.totalBytes).toBe(12345678);
    expect(out.bytes.byteLength).toBe(1);
  });

  it("sends an open-ended range when no end is given", async () => {
    let seenRange: string | undefined;
    handler = (req, res) => {
      seenRange = req.headers.range;
      res.writeHead(206, { "Content-Range": "bytes 5-9/10" });
      res.end(Buffer.from("world"));
    };
    await client().getBinary("/api/artifacts/1", { start: 5 });
    expect(seenRange).toBe("bytes=5-");
  });

  it("degrades to the whole body when the server ignores Range and answers 200", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("the whole file");
    };
    const out = await client().getBinary("/api/artifacts/1", { start: 0, end: 0 });
    expect(out.partial).toBe(false);
    expect(out.bytes.toString()).toBe("the whole file");
    expect(out.totalBytes).toBe("the whole file".length);
  });

  it("times out a binary body that stalls after its headers", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": "1024" });
      res.write(Buffer.alloc(8));
      // never finishes the declared 1024 bytes
    };
    const slow = createFarmClient({ farmUrl: baseUrl, token: "s3cret", timeoutMs: 200, ...fastFail() });
    const err = await slow.getBinary("/api/artifacts/1").catch((e) => e as FarmError);
    expect((err as FarmError).kind).toBe("timeout");
  });
});

describe("org scoping", () => {
  it("sends X-Org-Id when the client is bound to an org", async () => {
    let seen: string | undefined;
    handler = (req, res) => {
      seen = req.headers["x-org-id"] as string | undefined;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    };
    const scoped = createFarmClient({ farmUrl: baseUrl, token: "t", timeoutMs: 2000 }, 42);
    await scoped.getJson("/api/jobs");
    expect(seen).toBe("42");
  });

  it("omits X-Org-Id when unscoped, so an org token behaves exactly as before", async () => {
    let seen: string | undefined;
    handler = (req, res) => {
      seen = req.headers["x-org-id"] as string | undefined;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    };
    await createFarmClient({ farmUrl: baseUrl, token: "t", timeoutMs: 2000 }).getJson("/api/jobs");
    expect(seen).toBeUndefined();
  });
});

describe("openEvents", () => {
  it("parses data: frames and stops when the server ends the stream", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: {\"n\":1}\n\n");
      res.write("data: {\"n\":2}\n\n");
      res.end();
    };
    const frames: unknown[] = [];
    await client().openEvents("/api/jobs/x/events", (f) => frames.push(f), new AbortController().signal);
    expect(frames).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("stops when the caller aborts", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: {\"n\":1}\n\n");
      // deliberately left open
    };
    const controller = new AbortController();
    const frames: unknown[] = [];
    const done = client().openEvents("/api/jobs/x/events", (f) => {
      frames.push(f);
      controller.abort();
    }, controller.signal);
    await expect(done).resolves.toBeUndefined();
    expect(frames).toEqual([{ n: 1 }]);
  });

  it("skips a malformed frame without tearing down the stream", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: {\"n\":1}\n\n");
      res.write("data: not-json\n\n");
      res.write("data: {\"n\":2}\n\n");
      res.end();
    };
    const frames: unknown[] = [];
    await client().openEvents("/api/jobs/x/events", (f) => frames.push(f), new AbortController().signal);
    expect(frames).toEqual([{ n: 1 }, { n: 2 }]);
  });
});

describe("retries through a farm restart", () => {
  const retrying = (over: Record<string, unknown> = {}) => {
    const waits: number[] = [];
    const infos: Array<{ attempt: number; waitMs: number; reason: string }> = [];
    let clock = 0;
    const c = createFarmClient({
      farmUrl: baseUrl, token: "s3cret", timeoutMs: 2000,
      sleep: async (ms: number) => { waits.push(ms); clock += ms; },
      now: () => clock,
      onRetry: (i: { attempt: number; waitMs: number; reason: string }) => { infos.push(i); },
      ...over,
    } as never);
    return { c, waits, infos, clock: () => clock, advance: (ms: number) => { clock += ms; } };
  };

  it("retryDelays is 1,2,4,8 then 15s forever", () => {
    expect(retryDelays().slice(0, 7)).toEqual([1000, 2000, 4000, 8000, 15000, 15000, 15000]);
  });

  it("getJson retries 503 then succeeds", async () => {
    let n = 0;
    handler = (_req, res) => {
      n += 1;
      if (n === 1) { res.writeHead(503); res.end("restarting"); return; }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{\"ok\":true}");
    };
    const { c, infos } = retrying();
    await expect(c.getJson("/api/jobs")).resolves.toEqual({ ok: true });
    expect(n).toBe(2);
    expect(infos).toHaveLength(1);
    expect(infos[0].waitMs).toBe(1000);
    expect(infos[0].attempt).toBe(1);
    expect(JSON.stringify(infos)).not.toContain("s3cret");
  });

  it("getBinary retries 502 and 504", async () => {
    let n = 0;
    handler = (_req, res) => {
      n += 1;
      if (n <= 2) { res.writeHead(n === 1 ? 502 : 504); res.end(); return; }
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(Buffer.from([1, 2]));
    };
    const { c } = retrying();
    expect((await c.getBinary("/a")).bytes.byteLength).toBe(2);
    expect(n).toBe(3);
  });

  it("retries a refused connection", async () => {
    const dead = http.createServer();
    await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
    const port = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    const { c, infos } = retrying({ farmUrl: `http://127.0.0.1:${port}` });
    const err = await c.getJson("/x").catch((e) => e as FarmError);
    expect((err as FarmError).kind).toBe("unreachable");
    expect(infos.length).toBeGreaterThan(3);
  });

  it("401 and 404 are not retried", async () => {
    let n = 0;
    handler = (_req, res) => { n += 1; res.writeHead(401); res.end("no"); };
    const { c, infos } = retrying();
    const err = await c.getJson("/x").catch((e) => e as FarmError);
    expect((err as FarmError).kind).toBe("auth");
    expect(n).toBe(1);
    expect(infos).toHaveLength(0);
  });

  it("postForm repeats the same Idempotency-Key", async () => {
    const keys: Array<string | undefined> = [];
    handler = (req, res) => {
      keys.push(req.headers["idempotency-key"] as string | undefined);
      req.resume();
      req.on("end", () => {
        if (keys.length < 3) { res.writeHead(502); res.end(); return; }
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end("{\"id\":\"j\",\"status\":\"queued\"}");
      });
    };
    const { c } = retrying();
    await c.postForm("/run", new FormData());
    expect(keys).toHaveLength(3);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(keys).size).toBe(1);
    const firstKey = keys[0];
    keys.length = 0;
    await c.postForm("/run", new FormData());
    expect(keys.length).toBeGreaterThanOrEqual(1);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).not.toBe(firstKey);
  });

  it("postForm resends the full body after a 502", async () => {
    const lengths: number[] = [];
    handler = (req, res) => {
      let size = 0;
      req.on("data", (d) => { size += d.length; });
      req.on("end", () => {
        lengths.push(size);
        if (lengths.length === 1) { res.writeHead(502); res.end(); return; }
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end("{\"id\":\"j\",\"status\":\"queued\"}");
      });
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "retry-"));
    try {
      const file = path.join(dir, "a.apk");
      fs.writeFileSync(file, Buffer.alloc(50000, 7));
      const form = new FormData();
      form.set("apk", await fs.openAsBlob(file), "a.apk");
      form.set("flows", "[\"x\"]");
      const { c } = retrying();
      await c.postForm("/run", form);
      expect(lengths).toHaveLength(2);
      expect(lengths[0]).toBe(lengths[1]);
      expect(lengths[0]).toBeGreaterThan(50000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not retry a 503 that carries a DeviceYard JSON error", async () => {
    let n = 0;
    handler = (_req, res) => {
      n += 1;
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "no device is enrolled" }));
    };
    const { c, waits } = retrying();
    const err = await c.getJson("/x").catch((e) => e as FarmError);
    expect(err).toBeInstanceOf(FarmError);
    expect((err as FarmError).status).toBe(503);
    expect((err as FarmError).message).toContain("no device is enrolled");
    expect(n).toBe(1);
    expect(waits).toEqual([]);
  });

  it("does not retry a 503 with a MAINTENANCE_MODE code", async () => {
    let n = 0;
    handler = (_req, res) => { n += 1; res.writeHead(503); res.end(JSON.stringify({ code: "MAINTENANCE_MODE" })); };
    const { c } = retrying();
    await expect(c.getJson("/x")).rejects.toMatchObject({ status: 503 });
    expect(n).toBe(1);
  });

  it("retries a 503 with an HTML body and a 502 with no body", async () => {
    let n = 0;
    handler = (_req, res) => {
      n += 1;
      if (n === 1) { res.writeHead(503, { "Content-Type": "text/html" }); res.end("<html>Service Unavailable</html>"); return; }
      if (n === 2) { res.writeHead(502); res.end(); return; }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{\"ok\":true}");
    };
    const { c } = retrying();
    await expect(c.getJson("/x")).resolves.toEqual({ ok: true });
    expect(n).toBe(3);
  });

  it("gives up after 5 minutes with the same FarmError", async () => {
    handler = (_req, res) => { res.writeHead(503); res.end("down"); };
    const { c, waits } = retrying();
    const err = await c.getJson("/x").catch((e) => e as FarmError);
    expect(err).toBeInstanceOf(FarmError);
    expect((err as FarmError).kind).toBe("server");
    expect((err as FarmError).status).toBe(503);
    expect(waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(300000);
    expect(waits.slice(0, 6)).toEqual([1000, 2000, 4000, 8000, 15000, 15000]);
  });

  it("slow attempts count against the deadline, which starts at the first failure", async () => {
    let clockNow = (): number => 0;
    let advance: (ms: number) => void = () => undefined;
    let n = 0;
    let firstFailureAt = -1;
    handler = (_req, res) => {
      n += 1;
      if (n === 1) { firstFailureAt = clockNow(); res.writeHead(503); res.end(); return; }
      // later attempts hang; only attempt 2 consumes budget, leaving 51ms
      if (n === 2) advance(296949);
    };
    const r = retrying({ timeoutMs: 100 });
    advance = r.advance;
    clockNow = r.clock;
    const err = await r.c.getJson("/x").catch((e) => e as FarmError);
    expect((err as FarmError).kind).toBe("timeout");
    // attempt 3 had only 300000 - (296949 + 1000 + 2000) = 51ms left
    expect((err as FarmError).message).toContain("51ms");
    expect(n).toBe(3);
    expect(r.clock()).toBeLessThanOrEqual(firstFailureAt + 300000);
    expect(r.waits).toEqual([1000, 2000]);
  });

  it("bounds attempt 0 by the full timeout and later attempts by the remaining budget", async () => {
    const spy = jest.spyOn(global, "setTimeout");
    try {
      let n = 0;
      let advance: (ms: number) => void = () => undefined;
      handler = (_req, res) => {
        n += 1;
        if (n === 1) { advance(50000); res.writeHead(503); res.end(); return; }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
      };
      const r = retrying({ timeoutMs: 900000 });
      advance = r.advance;
      await r.c.getJson("/x");
      const attemptDelays = spy.mock.calls.map((c) => c[1]).filter((d) => typeof d === "number" && d >= 100000);
      // failure at fake T=50000, wait 1000, so 300000 - 1000 remain
      expect(attemptDelays).toEqual([900000, 299000]);

      spy.mockClear();
      n = 1; // next request succeeds straight away
      await r.c.getJson("/x", { timeoutMs: 777777 });
      expect(spy.mock.calls.map((c) => c[1]).filter((d) => d === 777777)).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not abort a first attempt that takes longer than the retry budget", async () => {
    let advance: (ms: number) => void = () => undefined;
    handler = (_req, res) => {
      advance(400000);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{\"ok\":true}");
    };
    const r = retrying({ timeoutMs: 2000 });
    advance = r.advance;
    await expect(r.c.getJson("/x")).resolves.toEqual({ ok: true });
    expect(r.infos).toHaveLength(0);
  });
});
