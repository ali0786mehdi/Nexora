import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { io } from "socket.io-client";

const primary = "http://127.0.0.1:5000";
const secondary = "http://127.0.0.1:5001";
const suffix = randomUUID().slice(0, 8);
const sockets = [];
const docker = promisify(execFile);

async function api(base, path, token, body, status = 200) {
  const res = await fetch(base + "/api/v1/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(res.status, status, path);
  if (status !== 204) return res.json();
}

async function waitFor(predicate, description) {
  const deadline = performance.now() + 15000;
  do {
    if (await predicate()) return;
    await delay(100);
  } while (performance.now() < deadline);
  assert.fail("Timed out waiting for " + description);
}

async function healthy(base) {
  try {
    return (
      await fetch(base + "/api/health", {
        signal: AbortSignal.timeout(1500),
      })
    ).ok;
  } catch {
    return false;
  }
}

async function connect(base, accessToken) {
  const socket = io(base, {
    auth: { token: accessToken },
    transports: ["websocket"],
    reconnection: false,
    autoConnect: false,
  });
  sockets.push(socket);
  const received = new Map();
  socket.on("message:new", ({ message }) => {
    received.set(message._id, (received.get(message._id) || 0) + 1);
  });
  socket.connect();
  await waitFor(() => socket.connected, "socket connection on " + base);
  return { socket, received };
}

async function emit(peer, event, data) {
  const ack = await peer.socket.timeout(5000).emitWithAck(event, data);
  assert.equal(ack.ok, true, ack.message);
  return ack.result;
}

async function send(peer, channelId, content, clientMessageId = randomUUID()) {
  return emit(peer, "message:send", { channelId, content, clientMessageId });
}

async function run() {
  assert.equal(await healthy(primary), true, "Start app on port 5000");
  assert.equal(
    await healthy(secondary),
    true,
    "Start another app on port 5001",
  );
  const accounts = [];
  for (let i = 0; i < 6; i++) {
    const username = "recovery" + i + suffix;
    accounts.push(
      await api(
        primary,
        "auth/register",
        null,
        {
          username,
          email: username + "@example.org",
          password: "disposable-test-password",
        },
        201,
      ),
    );
  }
  const { id: channelId } = await api(
    primary,
    "channels",
    accounts[0].accessToken,
    {
      name: "recovery-" + suffix,
    },
    201,
  );
  const channel = "channels/" + channelId;
  const peers = await Promise.all(
    accounts.map(async ({ accessToken }, i) => {
      const base = i % 2 ? secondary : primary;
      if (i) await api(base, channel + "/join", accessToken, {}, 204);
      const peer = await connect(base, accessToken);
      await emit(peer, "channel:join", { channelId });
      return peer;
    }),
  );

  const timings = [];
  const ids = (
    await Promise.all(
      peers.map(async (peer, i) => {
        const acknowledged = [];
        for (let n = 0; n < 12; n++) {
          const start = performance.now();
          acknowledged.push(
            await send(peer, channelId, "burst " + i + "/" + n),
          );
          timings.push(performance.now() - start);
        }
        return acknowledged;
      }),
    )
  ).flat();
  const expected = new Set(ids);
  assert.equal(expected.size, 72);
  await waitFor(
    () => peers.every((peer) => peer.received.size >= expected.size),
    "all burst deliveries",
  );
  for (const peer of peers) {
    assert.deepEqual(new Set(peer.received.keys()), expected);
    assert.ok([...peer.received.values()].every((count) => count === 1));
  }
  timings.sort((first, second) => first - second);
  console.log(
    "72 messages delivered to all six clients. p95 acknowledgement:",
    Math.round(timings[Math.ceil(timings.length * 0.95) - 1]),
    "ms",
  );

  const retryKey = randomUUID();
  const beforeStop = await send(
    peers[0],
    channelId,
    "acknowledged before shutdown",
    retryKey,
  );
  let duringStop;
  try {
    await docker("docker", ["compose", "stop", "-t", "2", "app"], {
      timeout: 30000,
    });
    await waitFor(
      () => !peers[0].socket.connected,
      "primary socket disconnect",
    );
    assert.equal(peers[1].socket.connected, true);
    // The same sender can retry an acknowledged write via the surviving app.
    // This mimics an acknowledgement that the original client never observed.
    const retryPeer = await connect(secondary, accounts[0].accessToken);
    assert.equal(
      await send(
        retryPeer,
        channelId,
        "acknowledged before shutdown",
        retryKey,
      ),
      beforeStop,
    );
    retryPeer.socket.close();

    duringStop = await send(
      peers[1],
      channelId,
      "sent while primary was offline",
    );
    await waitFor(
      () => peers[3].received.has(duringStop),
      "delivery via surviving instance",
    );
  } finally {
    await docker("docker", ["compose", "start", "app"], { timeout: 30000 });
  }
  await waitFor(() => healthy(primary), "primary readiness after restart");
  const recovered = await connect(primary, accounts[0].accessToken);
  await emit(recovered, "channel:join", { channelId });
  const history = await api(
    primary,
    channel + "/messages?limit=100",
    accounts[0].accessToken,
  );
  assert.equal(history.messages.length, expected.size + 2);
  assert.deepEqual(
    new Set(history.messages.map((message) => message._id)),
    new Set([...expected, beforeStop, duringStop]),
  );
  const afterRestart = await send(
    peers[1],
    channelId,
    "sent after primary rejoined",
  );
  await waitFor(
    () => recovered.received.has(afterRestart),
    "delivery to the restarted instance",
  );
  console.log(
    "Surviving instance accepted the same retry key without duplicating history and delivered during outage. Restarted instance recovered history and live messages.",
  );
}

assert.equal(
  process.env.NEXORA_DISPOSABLE_STACK,
  "1",
  "This test stops the Compose app. Set NEXORA_DISPOSABLE_STACK=1 for a disposable stack.",
);
try {
  await run();
} finally {
  for (const socket of sockets) socket.close();
}
