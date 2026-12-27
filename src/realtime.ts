import { Server, Socket } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { z } from "zod";
import {
  verify,
  db,
  env,
  failure,
  Failure,
  id,
  objectId,
  Message,
  member,
  dm,
  redis,
  jobs,
} from "./core";
import { persistMessage } from "./messages";

const channel = z.object({ channelId: id });
const body = z.object({
  content: z.string().trim().max(4000).default(""),
  key: z.string().min(1).max(100).optional(),
  clientMessageId: id.transform((key) => key.toLowerCase()).optional(),
});
export const online = async (uid: string) =>
  (await redis.zcount("presence:" + uid, Date.now(), "+inf")) > 0;
async function presence(io: Server, s: Socket, uid: string, leave = false) {
  const key = "presence:" + uid;
  const now = Date.now();
  const tx = redis.multi().zremrangebyscore(key, 0, now).zcard(key);
  if (leave) tx.zrem(key, s.id);
  else tx.zadd(key, now + 45000, s.id);
  const result = await tx.zcard(key).expire(key, 60).exec();
  if (result && Boolean(result[1][1]) !== Boolean(result[3][1])) {
    io.emit("presence:update", {
      userId: uid,
      status: leave ? "offline" : "online",
    });
  }
}
export function wire(io: Server) {
  io.adapter(createAdapter(redis.duplicate(), redis.duplicate()));
  io.use((socket, next) => {
    try {
      socket.data.user = verify(socket.handshake.auth.token);
      next();
    } catch {
      next(
        Object.assign(new Error("Sign in again"), {
          data: { code: "UNAUTHORIZED" },
        }),
      );
    }
  });
  io.on("connection", (socket) => {
    const { sub: userId, username, exp } = verifyFromSocket(socket);
    const personal = "user:" + userId;
    socket.join(personal);
    const beat = () =>
      presence(io, socket, userId).catch(() => socket.disconnect(true));
    void beat();
    const heartbeat = setInterval(beat, 15000);
    const expiry = setTimeout(
      () => socket.disconnect(true),
      exp * 1000 - Date.now(),
    );
    socket.once("disconnect", () => {
      clearInterval(heartbeat);
      clearTimeout(expiry);
      void presence(io, socket, userId, true).catch(() =>
        console.error("Presence update failed"),
      );
    });
    let credits = 40,
      updated = Date.now();
    function on(event: string, fn: (data: unknown) => Promise<unknown>) {
      socket.on(event, async (data, ack) => {
        try {
          const now = Date.now();
          credits = Math.min(40, credits + (now - updated) / 200);
          updated = now;
          if (credits < 1) throw new Failure(429, "LIMIT", "Slow down");
          credits--;
          if (now >= exp * 1000)
            throw new Failure(401, "EXPIRED", "Sign in again");
          const result = await fn(data);
          if (typeof ack === "function") ack({ ok: true, result });
        } catch (err) {
          const { code, message } = failure(err);
          if (typeof ack === "function") ack({ ok: false, code, message });
          else socket.emit("error", { code, message });
        }
      });
    }
    for (const action of ["join", "leave"] as const)
      on("channel:" + action, async (data) => {
        const { channelId } = channel.parse(data);
        await member(userId, channelId);
        await socket[action]("channel:" + channelId);
      });
    for (const action of ["start", "stop"])
      on("typing:" + action, async (data) => {
        const { channelId } = channel.parse(data);
        await member(userId, channelId);
        socket.to("channel:" + channelId).emit("typing:update", {
          userId,
          username,
          channelId,
          isTyping: action === "start",
        });
      });
    on("message:read", async (data) => {
      const { channelId, messageId } = channel
        .extend({ messageId: objectId })
        .parse(data);
      await member(userId, channelId);
      const msg = await Message.findOne({ _id: messageId, channelId });
      if (!msg) throw new Failure(404, "MISSING", "Unknown message");
      const lastRead = msg.createdAt;
      const change = await db.membership.updateMany({
        where: {
          userId,
          channelId,
          OR: [{ lastRead: null }, { lastRead: { lt: lastRead } }],
        },
        data: { lastRead },
      });
      if (change.count)
        io.to("channel:" + channelId).emit("message:read", {
          userId,
          channelId,
          lastRead,
        });
    });
    for (const direct of [false, true])
      on(direct ? "dm:send" : "message:send", async (data) => {
        const { content, key, clientMessageId } = body.parse(data);
        if (!content && !key)
          throw new Failure(400, "EMPTY", "Enter a message");
        const target = direct
          ? z.object({ toUserId: id }).parse(data).toUserId
          : channel.parse(data).channelId;
        if (direct) {
          if (
            target === userId ||
            !(await db.user.findUnique({ where: { id: target } }))
          )
            throw new Failure(400, "USER", "Invalid recipient");
        } else await member(userId, target);
        const room = direct ? dm(userId, target) : "channel:" + target;
        const { message, created } = await persistMessage({
          room,
          senderId: userId,
          username,
          content,
          key,
          clientMessageId,
          destination: direct ? { toUserId: target } : { channelId: target },
          missed: direct ? async () => !(await online(target)) : undefined,
        });
        const incoming = direct ? "dm:new" : "message:new";
        if (!created) {
          // Only echo to the requesting socket so it can recover a lost
          // acknowledgement. Peers and notification jobs are not repeated.
          socket.emit(incoming, { message: message.toJSON() });
        } else if (!direct) {
          io.to(room).emit(incoming, { message: message.toJSON() });
        } else {
          io.to([personal, "user:" + target]).emit(incoming, {
            message: message.toJSON(),
          });
          void notify(target, username, message.id, message.missed).catch(() =>
            console.error(
              JSON.stringify({ event: "notification_failed", id: message.id }),
            ),
          );
        }
        return message.id;
      });
  });
}
function verifyFromSocket(s: Socket): ReturnType<typeof verify> {
  return s.data.user;
}
async function notify(
  userId: string,
  username: string,
  messageId: string,
  missed?: boolean | null,
) {
  await redis.publish("dm:" + userId, JSON.stringify({ username, messageId }));
  if (missed) {
    for (const name of [
      env.SMTP_URL && "mail",
      env.FIREBASE_PROJECT_ID && "push",
    ]) {
      if (name)
        await jobs.add(
          name,
          { userId, username },
          { jobId: name + "-" + messageId },
        );
    }
  }
}
