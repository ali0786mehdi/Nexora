import { Router, Response } from "express";
import { randomBytes, createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { db, route, env, Failure, redis } from "./core";

export const auth = Router();
const lifetime = 7 * 86400000;
const options = {
  httpOnly: true,
  secure: env.NODE_ENV === "production" || env.CLIENT_URL.startsWith("https:"),
  sameSite: "strict" as const,
  path: "/api/v1/auth",
};
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const denied = new Failure(
  401,
  "UNAUTHORIZED",
  "Invalid credentials or session",
);
const credentials = z.object({
  email: z.string().trim().email().max(254).toLowerCase(),
  password: z
    .string()
    .min(8)
    .refine((s) => Buffer.byteLength(s) <= 72),
});
async function issue(
  res: Response,
  user: { id: string; username: string },
  previous?: string,
) {
  const raw = randomBytes(48).toString("hex");
  await db.$transaction(async (tx) => {
    if (previous) {
      const result = await tx.session.deleteMany({
        where: { hash: previous, expires: { gt: new Date() } },
      });
      if (result.count !== 1) throw denied;
    }
    await tx.session.create({
      data: {
        userId: user.id,
        hash: digest(raw),
        expires: new Date(Date.now() + lifetime),
      },
    });
  });
  const { id, username } = user;
  res
    .cookie("refresh", raw, { ...options, maxAge: lifetime })
    .json({
      user: { id, username },
      accessToken: jwt.sign({ username }, env.JWT_SECRET, {
        subject: id,
        expiresIn: "15m",
      }),
    });
}
auth.use(
  route(async (req, res) => {
    const k = "auth:" + req.ip + ":" + Math.floor(Date.now() / 60000);
    const n = await redis.incr(k);
    if (n === 1) await redis.expire(k, 65);
    if (n > 30) throw new Failure(429, "LIMIT", "Try again in a minute");
    if (req.method !== "POST")
      throw new Failure(405, "METHOD", "POST required");
    const hash = digest(
      (await import("cookie")).parseCookie(req.headers.cookie || "").refresh ||
        "",
    );
    switch (req.path) {
      case "/register": {
        const { email, username, password } = credentials
          .extend({
            username: z
              .string()
              .trim()
              .regex(/^[a-zA-Z0-9_]{3,24}$/)
              .toLowerCase(),
          })
          .parse(req.body);
        const user = await db.user.create({
          data: { email, username, password: await bcrypt.hash(password, 12) },
        });
        return issue(res.status(201), user);
      }
      case "/login": {
        const { email, password } = credentials.parse(req.body);
        const user = await db.user.findUnique({ where: { email } });
        if (!user || !(await bcrypt.compare(password, user.password)))
          throw denied;
        return issue(res, user);
      }
      case "/refresh": {
        const session = await db.session.findUnique({
          where: { hash },
          include: { user: true },
        });
        if (!session) throw denied;
        return issue(res, session.user, hash);
      }
      case "/logout":
        await db.session.deleteMany({ where: { hash } });
        return res.clearCookie("refresh", options).sendStatus(204);
      default:
        throw new Failure(404, "MISSING", "Unknown endpoint");
    }
  }),
);
