import "dotenv/config";
import { z } from "zod";
import { PrismaClient, Prisma } from "@prisma/client";
import mongoose from "mongoose";
import Redis from "ioredis";
import { Queue } from "bullmq";
import jwt from "jsonwebtoken";
import { Request, Response, RequestHandler } from "express";

export const env = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65535).default(5000),
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    CLIENT_URL: z
      .string()
      .url()
      .refine((s) => /^https?:/.test(s) && new URL(s).origin === s),
    JWT_SECRET: z.string().min(32),
    DATABASE_URL: z
      .string()
      .url()
      .regex(/^postgres(ql)?:/),
    MONGODB_URI: z
      .string()
      .url()
      .regex(/^mongodb(\+srv)?:/),
    REDIS_URL: z
      .string()
      .url()
      .regex(/^rediss?:/),
    MAX_BYTES: z.coerce.number().int().positive().default(5242880),
    S3_BUCKET: z.string().min(3).optional(),
    AWS_REGION: z.string().min(1).optional(),
    SMTP_URL: z
      .string()
      .url()
      .regex(/^smtps?:/)
      .optional(),
    MAIL_FROM: z.string().email().optional(),
    FIREBASE_PROJECT_ID: z.string().min(1).optional(),
    JOB_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(5),
  })
  .refine(
    (v) => !!v.SMTP_URL === !!v.MAIL_FROM && !!v.S3_BUCKET === !!v.AWS_REGION,
    "Configure both SMTP fields and both S3 fields when enabled",
  )
  .parse(process.env);

export const db = new PrismaClient();
export const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 1 });
export const jobs = new Queue("notifications", {
  connection: { url: env.REDIS_URL },
  defaultJobOptions: {
    attempts: env.JOB_ATTEMPTS,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: 100,
    removeOnFail: 1000,
  },
});
const schema = new mongoose.Schema({
  room: { type: String, required: true },
  senderId: { type: String, required: true },
  clientMessageId: String,
  username: String,
  channelId: String,
  toUserId: String,
  missed: Boolean,
  content: String,
  createdAt: { type: Date, default: Date.now },
  attachment: {
    type: new mongoose.Schema(
      { key: String, mime: String, size: Number },
      { _id: false },
    ),
    default: undefined,
  },
});
// Legacy clients may omit the retry key. A partial unique index preserves
// those documents and enforces one keyed message per authenticated sender,
// even when two app instances accept the same request concurrently.
schema.index(
  { senderId: 1, clientMessageId: 1 },
  {
    unique: true,
    partialFilterExpression: { clientMessageId: { $type: "string" } },
    name: "sender_client_message_unique",
  },
);
schema.index({ room: 1, _id: -1 });
schema.index({ toUserId: 1, createdAt: -1 });
export const Message = mongoose.model("Message", schema);
export const dm = (a: string, b: string) => "dm:" + [a, b].sort().join(":");
export const id = z.string().uuid();
export const objectId = z.string().regex(/^[a-f0-9]{24}$/);
export class Failure extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
export function failure(e: unknown) {
  if (e instanceof Failure) return e;
  if (e instanceof z.ZodError || e instanceof SyntaxError)
    return new Failure(400, "INVALID", "Invalid input");
  if (e instanceof Prisma.PrismaClientKnownRequestError) {
    if (e.code === "P2002")
      return new Failure(409, "CONFLICT", "Already in use");
    if (["P2025", "P2003"].includes(e.code))
      return new Failure(404, "MISSING", "Resource unavailable");
  }
  console.error(
    JSON.stringify({ error: e instanceof Error ? e.name : "unknown" }),
  );
  return new Failure(500, "INTERNAL", "Request failed");
}
export const route =
  (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res).catch(next);
  };
export function verify(token: unknown) {
  try {
    return z.object({ sub: id, username: z.string(), exp: z.number() }).parse(
      jwt.verify(z.string().parse(token), env.JWT_SECRET, {
        algorithms: ["HS256"],
      }),
    );
  } catch {
    throw new Failure(401, "UNAUTHORIZED", "Sign in again");
  }
}
export async function member(userId: string, channelId: string) {
  if (
    !(await db.membership.findUnique({
      where: { userId_channelId: { userId, channelId } },
    }))
  )
    throw new Failure(403, "FORBIDDEN", "Join this channel first");
}
export async function connect() {
  await Promise.all([
    db.$connect(),
    redis.ping(),
    mongoose.connect(env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 }),
  ]);
  await Message.init();
}
