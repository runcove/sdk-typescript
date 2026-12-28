// Aborting a streamed answer, against a real server and Node's own fetch: the
// abort must work after a garbage collection too, when fetch has lost track of
// the Response the SDK wrapped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import v8 from "node:v8";
import vm from "node:vm";
import { CoveClient } from "../dist/index.js";
import { COVE_API_VERSION } from "../dist/http.js";

// `node --test` runs each file in its own process, so the flag stays in here.
v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc");

async function collect() {
  for (let i = 0; i < 5; i++) {
    gc();
    await sleep(10);
  }
}

/** `promise`, or a failure after two seconds: the bug is a read that never settles. */
function settles(promise, what) {
  const timer = new AbortController();
  return Promise.race([
    promise,
    sleep(2000, undefined, { signal: timer.signal }).then(() => assert.fail(`${what} did not happen`)),
  ]).finally(() => timer.abort());
}

const CHUNK = "event: stdout\ndata: x\n\n";

/** A server that sends one chunk and then leaves the answer open, or ends it. */
async function serve(t, { end = false } = {}) {
  let closed;
  const sawClose = new Promise((resolve) => (closed = resolve));
  const server = http.createServer((_req, res) => {
    res.on("close", closed);
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "x-cove-api-version": String(COVE_API_VERSION),
      // A download needs a length; one longer than the chunk leaves the answer unfinished.
      "content-length": end ? CHUNK.length : 1000,
    });
    res.write(CHUNK);
    if (end) res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, sawClose };
}

/** Each kind of streamed answer, as a `next()` that reads and a `leave()` that cancels. */
const kinds = {
  async exec(client, signal) {
    const events = client.vms.exec("v", { command: ["x"] }, { signal });
    return { next: () => events.next(), leave: () => events.return() };
  },
  async download(client, signal) {
    const { body } = await client.vms.files.download("v", "/a", { signal });
    const reader = body.getReader();
    return { next: () => reader.read(), leave: () => reader.cancel() };
  },
};

/** Node's fetch without the signal: every listener left on it is then the SDK's own. */
const fetchWithoutSignal = (url, init) => fetch(url, { ...init, signal: undefined });

const listeners = (signal) => getEventListeners(signal, "abort").length;

for (const [kind, open] of Object.entries(kinds)) {
  // With a timeout the SDK composes a signal of its own; without, fetch gets the caller's.
  for (const timeoutMs of [undefined, 60_000]) {
    const label = `${kind}, ${timeoutMs ? "with" : "without"} a timeout`;

    for (const collected of [false, true]) {
      test(`${label}: an abort ${collected ? "after a garbage collection " : ""}rejects the pending read and closes the connection`, async (t) => {
        const { baseUrl, sawClose } = await serve(t);
        const client = new CoveClient({ baseUrl, token: "x", timeoutMs });
        const ac = new AbortController();
        const stream = await open(client, ac.signal);
        await stream.next();
        const pending = stream.next().then(
          () => assert.fail("the read ended without an error"),
          (err) => err,
        );
        if (collected) await collect();
        ac.abort();
        assert.equal(await settles(pending, "the pending read's rejection"), ac.signal.reason);
        await settles(sawClose, "the connection's close");
        assert.equal(listeners(ac.signal), 0);
      });
    }

    for (const how of ["ended", "was cancelled"]) {
      test(`${label}: an abort after the stream ${how} does nothing, and no listener is left`, async (t) => {
        const { baseUrl } = await serve(t, { end: how === "ended" });
        const client = new CoveClient({ baseUrl, token: "x", timeoutMs, fetch: fetchWithoutSignal });
        const ac = new AbortController();
        const stream = await open(client, ac.signal);
        await stream.next();
        assert.ok(how === "ended" || listeners(ac.signal) > 0, "no listener seen while streaming");
        if (how === "ended") while (!(await stream.next()).done);
        else await stream.leave();
        assert.equal(listeners(ac.signal), 0);
        ac.abort();
        assert.equal((await stream.next()).done, true);
      });
    }
  }
}

test("an abort before the first read ends the reads with the abort error, closes the connection and leaves no listener", async (t) => {
  const { baseUrl, sawClose } = await serve(t);
  const ac = new AbortController();
  const stream = await kinds.download(new CoveClient({ baseUrl, token: "x" }), ac.signal);
  await collect();
  ac.abort();
  // The chunk that had already arrived may still come first.
  const drain = async () => {
    while (!(await stream.next()).done);
  };
  await assert.rejects(settles(drain(), "the reads' rejection"), (err) => err === ac.signal.reason);
  await settles(sawClose, "the connection's close");
  assert.equal(listeners(ac.signal), 0);
});
