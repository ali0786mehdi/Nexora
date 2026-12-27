const $ = (s) => document.querySelector(s);
const main = $("main"),
  auth = $("#auth"),
  composer = $("#compose"),
  input = $("#compose input:not([type=file])"),
  file = $("#attach input"),
  feed = $("#feed");
let token,
  me,
  socket,
  active,
  cursor,
  renewal,
  register = false,
  typingTimer,
  activityTimer,
  errorTimer,
  pendingSend;
const unread = new Set();
const node = (tag, text) => {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
};
function report(err) {
  $("output").hidden = false;
  $("output").textContent = err.message;
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => ($("output").hidden = true), 4500);
}
const run =
  (fn) =>
  (...args) =>
    Promise.resolve()
      .then(() => fn(...args))
      .catch(report);
async function api(path, body) {
  const res = await fetch("/api/v1/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
    },
    body: body && JSON.stringify(body),
  });
  if (res.status === 204) return;
  const data = await res.json();
  if (!res.ok) throw new Error(data.error.message);
  return data;
}
async function emit(event, data) {
  if (!socket.connected) throw new Error("Reconnecting. Try again shortly.");
  const ack = await socket.timeout(7000).emitWithAck(event, data);
  if (!ack.ok) throw new Error(ack.message);
  return ack.result;
}
$("#toggle").onclick = () => {
  register = !register;
  $("#handle").hidden = !register;
  auth.username.required = register;
  auth.username.disabled = !register;
  auth.password.autocomplete = register ? "new-password" : "current-password";
  $("#headline").textContent = register ? "Join Nexora" : "Welcome back";
  $("#enter").textContent = register ? "Create account" : "Sign in";
  $("#toggle").textContent = register
    ? "Already registered? Sign in"
    : "Create an account";
};
auth.onsubmit = (e) => {
  e.preventDefault();
  $("#enter").disabled = true;
  api(
    "auth/" + (register ? "register" : "login"),
    Object.fromEntries(new FormData(auth)),
  )
    .then(start)
    .catch(report)
    .finally(() => ($("#enter").disabled = false));
};
$("#logout").onclick = run(async () => {
  await api("auth/logout", {});
  socket.disconnect();
  location.reload();
});
$("#menu").onclick = () => main.classList.toggle("open");
$("article").onclick = (e) => {
  if (e.target !== $("#menu")) main.classList.remove("open");
};
async function refresh() {
  const session = await api("auth/refresh", {});
  if (me && session.user.id !== me.id) return location.reload();
  start(session);
}
function start(session) {
  token = session.accessToken;
  me = session.user;
  auth.reset();
  $("#welcome").hidden = true;
  main.hidden = false;
  $("#me").textContent = "@" + me.username;
  socket?.disconnect();
  socket = io({ auth: { token }, transports: ["websocket"], forceNew: true });
  clearTimeout(renewal);
  renewal = setTimeout(
    () => refresh().catch(() => location.reload()),
    13 * 60000,
  );
  socket.on(
    "connect",
    run(async () => {
      $("#status").textContent = "● Online";
      await directory();
      if (active) await select(active);
    }),
  );
  socket.on("disconnect", () => ($("#status").textContent = "Reconnecting…"));
  socket.on("connect_error", (err) => {
    if (err.data?.code === "UNAUTHORIZED")
      refresh().catch(() => location.reload());
  });
  socket.on("presence:update", run(directory));
  socket.on("channel:new", run(directory));
  socket.on("message:new", receive);
  socket.on("dm:new", receive);
  socket.on("typing:update", (e) => {
    if (e.channelId !== active?.id) return;
    $("#activity").textContent = e.isTyping ? e.username + " is typing…" : "";
    clearTimeout(activityTimer);
    activityTimer = setTimeout(() => ($("#activity").textContent = ""), 3000);
  });
  socket.on("message:read", (e) => {
    if (e.channelId === active?.id && e.userId !== me.id)
      $("#activity").textContent = "Read by a teammate";
  });
  api("config")
    .then((c) => ($("#attach").hidden = !c.uploads))
    .catch(report);
}
function highlight() {
  for (const btn of document.querySelectorAll("nav [data-id]")) {
    btn.classList.toggle("active", btn.dataset.id === active?.id);
    btn.classList.toggle("unread", unread.has(btn.dataset.id));
  }
}
async function directory() {
  const [channels, users] = await Promise.all([api("channels"), api("users")]);
  $("#channels").replaceChildren();
  $("#people").replaceChildren();
  for (const c of channels) {
    const btn = node("button", "# " + c.name + (c.joined ? "" : "  · Join"));
    btn.dataset.id = c.id;
    btn.onclick = run(async () => {
      if (!c.joined) {
        await api("channels/" + c.id + "/join", {});
        await directory();
      }
      await select({ kind: "channels", id: c.id, name: "# " + c.name });
    });
    $("#channels").append(btn);
  }
  for (const u of users)
    if (u.id !== me.id) {
      const btn = node("button", (u.online ? "🟢 " : "○ ") + u.username);
      btn.dataset.id = u.id;
      btn.onclick = run(() =>
        select({ kind: "dm", id: u.id, name: "@" + u.username }),
      );
      $("#people").append(btn);
    }
  highlight();
}
$("#create").onsubmit = (e) => {
  e.preventDefault();
  const field = $("#create input");
  run(async () => {
    const c = await api("channels", { name: field.value });
    field.value = "";
    await directory();
    await select({ kind: "channels", id: c.id, name: "# " + c.name });
  })();
};
async function select(chat) {
  if (active?.kind === "channels" && active.id !== chat.id)
    socket.emit("channel:leave", { channelId: active.id });
  if (active?.id !== chat.id || active?.kind !== chat.kind) {
    pendingSend = undefined;
    input.value = "";
    file.value = "";
  }
  active = chat;
  unread.delete(chat.id);
  highlight();
  main.classList.remove("open");
  $("#title").textContent = chat.name;
  $("#messages").replaceChildren();
  $("#activity").textContent = "";
  $("#empty").hidden = true;
  $("#more").hidden = true;
  composer.hidden = false;
  if (chat.kind === "channels")
    await emit("channel:join", { channelId: chat.id });
  await historyPage(chat);
}
async function historyPage(chat, before) {
  const data = await api(
    chat.kind +
      "/" +
      chat.id +
      "/messages" +
      (before ? "?cursor=" + before : ""),
  );
  if (active !== chat) return;
  const height = feed.scrollHeight;
  for (const m of data.messages) render(m);
  cursor = data.nextCursor;
  $("#more").hidden = !cursor;
  feed.scrollTop = before ? feed.scrollHeight - height : feed.scrollHeight;
  if (!before && data.messages.length) read(data.messages[0]);
}
$("#more").onclick = run(() => historyPage(active, cursor));
function read(m) {
  if (m.channelId && !document.hidden)
    socket.emit("message:read", { channelId: m.channelId, messageId: m._id });
}
function receive({ message: m }) {
  const target =
    m.channelId || (m.senderId === me.id ? m.toUserId : m.senderId);
  if (active?.id !== target) {
    unread.add(target);
    highlight();
    return;
  }
  render(m);
  feed.scrollTop = feed.scrollHeight;
  read(m);
}
function render(m) {
  if (document.getElementById(m._id)) return;
  const row = node("div", "");
  row.id = m._id;
  row.append(
    node("b", m.username),
    node("time", new Date(m.createdAt).toLocaleString()),
    node("p", m.content),
  );
  if (m.attachment) {
    const link = node("button", "Download " + m.attachment.mime);
    link.onclick = run(async () =>
      location.assign((await api("attachments/" + m._id)).url),
    );
    row.append(link);
  }
  // History and live messages (including a replay to the sender) can
  // arrive in either order. Keep the same ObjectId order as history.
  const list = $("#messages");
  let low = 0,
    high = list.children.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (list.children[mid].id < m._id) low = mid + 1;
    else high = mid;
  }
  list.insertBefore(row, list.children[low] || null);
}
input.oninput = () => {
  if (pendingSend && pendingSend.content !== input.value.trim())
    pendingSend = undefined;
  if (active.kind !== "channels") return;
  const data = { channelId: active.id };
  if (!typingTimer) socket.emit("typing:start", data);
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => {
    socket.emit("typing:stop", data);
    typingTimer = null;
  }, 1300);
};
file.onchange = () => {
  if (pendingSend && pendingSend.item !== file.files[0])
    pendingSend = undefined;
  $("#activity").textContent = file.files[0]?.name || "";
};
composer.onsubmit = (e) => {
  e.preventDefault();
  const chat = active,
    content = input.value.trim(),
    item = file.files[0];
  if (!content && !item) return;
  const button = $("#compose button");
  if (button.disabled) return;
  // One retry key per unchanged draft, not per network attempt. Keep the
  // completed upload key as well, so retries refer to the same payload.
  if (
    !pendingSend ||
    pendingSend.chat.id !== chat.id ||
    pendingSend.chat.kind !== chat.kind ||
    pendingSend.content !== content ||
    pendingSend.item !== item
  ) {
    pendingSend = {
      chat,
      content,
      item,
      clientMessageId: crypto.randomUUID(),
      key: undefined,
    };
  }
  const attempt = pendingSend;
  button.disabled = true;
  run(async () => {
    try {
      if (item && !attempt.key) {
        const upload = await api("uploads", {
          size: item.size,
          mime: item.type,
        });
        const res = await fetch(upload.url, {
          method: "PUT",
          headers: { "Content-Type": item.type, "If-None-Match": "*" },
          body: item,
        });
        if (!res.ok) throw new Error("Upload failed");
        attempt.key = upload.key;
      }
      if (active !== chat) return;
      const data = {
        content,
        key: attempt.key,
        clientMessageId: attempt.clientMessageId,
      };
      if (chat.kind === "channels")
        await emit("message:send", { channelId: chat.id, ...data });
      else await emit("dm:send", { toUserId: chat.id, ...data });
      if (pendingSend === attempt) {
        pendingSend = undefined;
        input.value = "";
        file.value = "";
        $("#activity").textContent = "";
        input.focus();
      }
    } finally {
      button.disabled = false;
    }
  })();
};
refresh().catch(() => {
  auth.email.focus();
});
