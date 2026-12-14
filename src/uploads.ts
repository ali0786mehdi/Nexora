import {
  GetObjectCommand,
  PutObjectCommand,
  HeadObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { env, Failure, id, redis } from "./core";
const client = new S3Client({
  region: env.AWS_REGION,
  // The browser provides the bytes later. Signing an empty-body CRC would reject the upload.
  requestChecksumCalculation: "WHEN_REQUIRED",
});
const Bucket = env.S3_BUCKET;
export async function upload(user: string, body: unknown) {
  const { mime, size } = z
    .object({
      mime: z.enum(["image/jpeg", "image/png", "application/pdf"]),
      size: z.number().int().positive().max(env.MAX_BYTES),
    })
    .parse(body);
  if (!Bucket) throw new Failure(503, "DISABLED", "Storage is disabled");
  const key = user + "/" + randomUUID();
  const url = await getSignedUrl(
    client,
    new PutObjectCommand({
      Bucket,
      Key: key,
      ContentType: mime,
      ContentLength: size,
      IfNoneMatch: "*",
    }),
    {
      expiresIn: 300,
      signableHeaders: new Set([
        "content-type",
        "content-length",
        "if-none-match",
      ]),
    },
  );
  await redis.set("file:" + key, JSON.stringify({ mime, size }), "EX", 900);
  return { key, url };
}
export async function attachment(user: string, key?: string) {
  if (!key) return undefined;
  const invalid = new Failure(400, "FILE", "Invalid or expired attachment");
  if (
    !Bucket ||
    !key.startsWith(user + "/") ||
    !id.safeParse(key.split("/")[1]).success
  )
    throw invalid;
  const data = await redis.get("file:" + key);
  if (!data) throw invalid;
  const { size, mime } = JSON.parse(data);
  const head = await client
    .send(new HeadObjectCommand({ Bucket, Key: key }))
    .catch(() => {
      throw invalid;
    });
  if (head.ContentLength !== size || head.ContentType !== mime) throw invalid;
  return { key, size, mime };
}
export function download(key: string) {
  return getSignedUrl(
    client,
    new GetObjectCommand({
      Bucket,
      Key: key,
      ResponseContentDisposition: "attachment",
    }),
    { expiresIn: 60 },
  );
}
