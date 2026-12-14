import { test } from "node:test";
import assert from "node:assert/strict";
import { io } from "socket.io-client";
import { randomUUID } from "node:crypto";

const base = process.env.BASE_URL || "http://127.0.0.1:5000";
const suffix = randomUUID().slice(0, 10).replace("-", "");
async function api(path, token, body, status = 200, cookie = "") {
  const response = await fetch(base + "/api/v1/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
      Cookie: cookie,
    },
    body: body && JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, status, path + " " + text.slice(0, 120));
  return {
    ...(text && JSON.parse(text)),
    cookie: response.headers.get("set-cookie")?.split(";")[0],
  };
}
const account = (name) => ({
  username: name + suffix,
  email: name + suffix + "@example.org",
  password: "integration-test-123",
});
const register = (name) => api("auth/register", null, account(name), 201);
const event = (s, name, accept = () => true) =>
  new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("Missing " + name)),
      5000,
    );
    function receive(data) {
      if (accept(data)) {
        s.off(name, receive);
        clearTimeout(timeout);
        resolve(data);
      }
    }
    s.on(name, receive);
  });
const send = (s, name, data) => s.timeout(4000).emitWithAck(name, data);

test("Authentication, rotation, replay rejection and logout", async () => {
  assert.equal((await fetch(base + "/api/health")).status, 200);
  await api("channels", null, null, 401);
  await register("account");
  await api("auth/register", null, account("account"), 409);
  await api(
    "auth/login",
    null,
    { ...account("account"), password: "wrongpass" },
    401,
  );
  const a = await api("auth/login", null, account("account"));
  const rotated = await api("auth/refresh", null, {}, 200, a.cookie);
  assert.notEqual(rotated.cookie, a.cookie);
  await api("auth/refresh", null, {}, 401, a.cookie);
  await api("auth/logout", rotated.accessToken, {}, 204, rotated.cookie);
  await api("auth/refresh", null, {}, 401, rotated.cookie);
});
test("Invalid socket token rejected", async (t) => {
  const s = io(base, { auth: { token: "bad" }, reconnection: false });
  t.after(() => s.close());
  assert.equal((await event(s, "connect_error")).data.code, "UNAUTHORIZED");
});
test("Membership, cross-instance delivery, history, receipts and DM isolation", async (t) => {
  const [a, b, c] = await Promise.all(
    ["alice", "bob", "outsider"].map(register),
  );
  async function open(user, url) {
    const s = io(url, {
      auth: { token: user.accessToken },
      transports: ["websocket"],
      reconnection: false,
    });
    t.after(() => s.close());
    await event(s, "connect");
    return s;
  }
  const x = await open(a, base);
  const presence = event(x, "presence:update", (u) => u.userId === b.user.id);
  const y = await open(b, process.env.SECOND_URL || base);
  assert.equal((await presence).userId, b.user.id);
  const { id: channelId } = await api(
    "channels",
    a.accessToken,
    { name: "team" + suffix },
    201,
  );
  const channel = "channels/" + channelId;
  await api(channel + "/messages", b.accessToken, null, 403);
  assert.equal(
    (await send(y, "message:send", { channelId, content: "denied" })).code,
    "FORBIDDEN",
  );
  await api(channel + "/join", b.accessToken, {}, 204);
  for (const s of [x, y])
    assert.ok((await send(s, "channel:join", { channelId })).ok);
  const typing = event(y, "typing:update");
  await send(x, "typing:start", { channelId });
  assert.equal((await typing).isTyping, true);
  for (const content of ["first", "second"]) {
    const incoming = event(y, "message:new");
    assert.ok((await send(x, "message:send", { channelId, content })).ok);
    assert.equal((await incoming).message.content, content);
  }
  const first = await api(channel + "/messages?limit=1", b.accessToken);
  assert.equal(first.messages[0].content, "second");
  const older = await api(
    channel + "/messages?cursor=" + first.nextCursor,
    a.accessToken,
  );
  assert.equal(older.messages[0].content, "first");
  const receipt = event(x, "message:read");
  await send(y, "message:read", {
    channelId,
    messageId: first.messages[0]._id,
  });
  assert.equal((await receipt).userId, b.user.id);
  const incoming = event(y, "dm:new");
  await send(x, "dm:send", { toUserId: b.user.id, content: "private" });
  assert.equal((await incoming).message.content, "private");
  assert.equal(
    (await api("dm/" + a.user.id + "/messages", b.accessToken)).messages.length,
    1,
  );
  assert.equal(
    (await api("dm/" + a.user.id + "/messages", c.accessToken)).messages.length,
    0,
  );
  await api("uploads", a.accessToken, { mime: "text/html", size: 10 }, 400);
  const offline = event(x, "presence:update");
  y.close();
  assert.equal((await offline).status, "offline");
});
test("Offline DM is persisted and delivered over authenticated SSE", async (t) => {
  const [a, b] = await Promise.all(["sender", "reader"].map(register));
  const socket = io(base, {
    auth: { token: a.accessToken },
    transports: ["websocket"],
  });
  t.after(() => socket.close());
  await event(socket, "connect");
  const stream = await fetch(base + "/api/v1/events", {
    headers: { Authorization: "Bearer " + b.accessToken },
    signal: AbortSignal.timeout(6000),
  });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  t.after(() => reader.cancel());
  const sent = await send(socket, "dm:send", {
    toUserId: b.user.id,
    content: "offline",
  });
  const { value } = await reader.read();
  assert.match(new TextDecoder().decode(value), new RegExp(sent.result));
  assert.equal(
    (await api("dm/" + a.user.id + "/messages", b.accessToken)).messages[0]
      .content,
    "offline",
  );
});
