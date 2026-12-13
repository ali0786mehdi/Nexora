import express, { ErrorRequestHandler } from "express";
import helmet from "helmet";
import cors from "cors";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Server } from "socket.io";
import mongoose from "mongoose";
import { z } from "zod";
import {
  connect,
  db,
  redis,
  env,
  member,
  Message,
  id,
  objectId,
  route,
  failure,
  Failure,
  verify,
  dm,
} from "./core";
import { auth } from "./auth";
import { wire, online } from "./realtime";
import { download, upload } from "./uploads";

const app = express();
const server = createServer(app);
const io = new Server(server, {
  cors: { origin: env.CLIENT_URL, credentials: true },
  maxHttpBufferSize: 32768,
  allowRequest: (req, cb) =>
    cb(null, !req.headers.origin || req.headers.origin === env.CLIENT_URL),
});
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        upgradeInsecureRequests: env.NODE_ENV === "production" ? [] : null,
        connectSrc: [
          "'self'",
          ...(env.S3_BUCKET ? ["https://*.amazonaws.com"] : []),
        ],
      },
    },
  }),
);
app.use((req, res, next) => {
  const requestId = randomUUID(),
    start = Date.now();
  res.set("X-Request-Id", requestId);
  res.on("finish", () =>
    console.log(
      JSON.stringify({
        requestId,
        path: req.path,
        method: req.method,
        status: res.statusCode,
        ms: Date.now() - start,
      }),
    ),
  );
  if (req.headers.origin && req.headers.origin !== env.CLIENT_URL)
    return next(new Failure(403, "ORIGIN", "Origin denied"));
  next();
});
app.use(
  cors({ origin: env.CLIENT_URL, credentials: true }),
  express.json({ limit: "32kb" }),
  express.static("public"),
);
app.get(
  "/api/health",
  route(async (_req, res) => {
    try {
      await Promise.all([
        db.$queryRaw`SELECT 1`,
        mongoose.connection.db!.admin().ping(),
        redis.ping(),
      ]);
      res.json({ ok: true });
    } catch {
      res.status(503).json({ ok: false });
    }
  }),
);
const api = express.Router();
app.use("/api/v1", api);
api.use("/auth", auth);
api.get("/config", (_req, res) => {
  res.json({ uploads: !!env.S3_BUCKET });
});
api.use((req, res, next) => {
  try {
    res.locals.user = verify(
      req.headers.authorization?.match(/^Bearer (.+)$/)?.[1],
    );
    next();
  } catch (e) {
    next(e);
  }
});
api.get(
  "/users",
  route(async (_req, res) => {
    const users = await db.user.findMany({
      select: { id: true, username: true },
      orderBy: { username: "asc" },
    });
    res.json(
      await Promise.all(
        users.map(async (u) => ({ ...u, online: await online(u.id) })),
      ),
    );
  }),
);
api.get(
  "/channels",
  route(async (_req, res) => {
    const list = await db.channel.findMany({
      orderBy: { name: "asc" },
      include: { members: { where: { userId: res.locals.user.sub } } },
    });
    res.json(
      list.map(({ members, ...c }) => ({ ...c, joined: !!members.length })),
    );
  }),
);
api.post(
  "/channels",
  route(async (req, res) => {
    const name = z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9_-]{1,40}$/)
      .parse(req.body.name);
    const created = await db.channel.create({
      data: { name, members: { create: { userId: res.locals.user.sub } } },
    });
    io.emit("channel:new", created);
    res.status(201).json(created);
  }),
);
api.post(
  "/channels/:id/join",
  route(async (req, res) => {
    const pair = {
      userId: res.locals.user.sub,
      channelId: id.parse(req.params.id),
    };
    await db.membership.upsert({
      where: { userId_channelId: pair },
      create: pair,
      update: {},
    });
    res.sendStatus(204);
  }),
);
api.get(
  "/channels/:id/receipts",
  route(async (req, res) => {
    const channelId = id.parse(req.params.id);
    await member(res.locals.user.sub, channelId);
    res.json(
      await db.membership.findMany({
        where: { channelId },
        select: { userId: true, lastRead: true },
      }),
    );
  }),
);
for (const kind of ["channels", "dm"])
  api.get(
    "/" + kind + "/:id/messages",
    route(async (req, res) => {
      const target = id.parse(req.params.id),
        user = res.locals.user.sub;
      if (kind === "channels") await member(user, target);
      const room = kind === "channels" ? "channel:" + target : dm(user, target);
      const { cursor, limit } = z
        .object({
          cursor: objectId.optional(),
          limit: z.coerce.number().int().min(1).max(100).default(40),
        })
        .parse(req.query);
      const messages = await Message.find({
        room,
        ...(cursor ? { _id: { $lt: cursor } } : {}),
      })
        .sort({ _id: -1 })
        .limit(limit + 1)
        .lean();
      const more = messages.length > limit;
      if (more) messages.pop();
      res.json({ messages, nextCursor: more ? messages.at(-1)?._id : null });
    }),
  );
api.post(
  "/uploads",
  route(async (req, res) =>
    res.json(await upload(res.locals.user.sub, req.body)),
  ),
);
api.get(
  "/attachments/:id",
  route(async (req, res) => {
    const m = await Message.findById(objectId.parse(req.params.id)),
      user = res.locals.user.sub;
    if (!m?.attachment?.key)
      throw new Failure(404, "MISSING", "File unavailable");
    if (m.channelId) await member(user, m.channelId);
    else if (m.senderId !== user && m.toUserId !== user)
      throw new Failure(403, "FORBIDDEN", "Access denied");
    res.json({ url: await download(m.attachment.key) });
  }),
);
api.post(
  "/devices",
  route(async (req, res) => {
    if (!env.FIREBASE_PROJECT_ID)
      throw new Failure(503, "DISABLED", "Push disabled");
    const token = z.string().min(30).max(4096).parse(req.body.token);
    await db.device.create({ data: { token, userId: res.locals.user.sub } });
    res.sendStatus(204);
  }),
);
api.delete(
  "/devices",
  route(async (req, res) => {
    await db.device.deleteMany({
      where: {
        userId: res.locals.user.sub,
        token: z.string().parse(req.body.token),
      },
    });
    res.sendStatus(204);
  }),
);
api.get(
  "/events",
  route(async (req, res) => {
    const { sub, exp } = res.locals.user;
    const subClient = redis.duplicate();
    const end = setTimeout(() => res.end(), exp * 1000 - Date.now());
    const ping = setInterval(() => res.write(": ping\n\n"), 20000);
    req.on("close", () => {
      clearTimeout(end);
      clearInterval(ping);
      subClient.disconnect();
    });
    await subClient.subscribe("dm:" + sub);
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    subClient.on("message", (_, data) =>
      res.write("event: dm\ndata: " + data + "\n\n"),
    );
  }),
);
app.use((_req, _res, next) =>
  next(new Failure(404, "MISSING", "Unknown endpoint")),
);
const handle: ErrorRequestHandler = (err, _req, res, _next) => {
  const { code, message, status } =
    err.status === 413
      ? new Failure(413, "SIZE", "Payload too large")
      : failure(err);
  res.status(status).json({ error: { code, message } });
};
app.use(handle);
connect()
  .then(() => {
    wire(io);
    server.listen(env.PORT, () =>
      console.log(JSON.stringify({ listening: env.PORT })),
    );
  })
  .catch(() => {
    console.error("Database startup failed");
    process.exit(1);
  });
