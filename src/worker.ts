import { Worker } from "bullmq";
import { createTransport } from "nodemailer";
import { initializeApp } from "firebase-admin/app";
import { getMessaging } from "firebase-admin/messaging";
import { env, db, connect, jobs, Message } from "./core";
async function start() {
  await connect();
  const mail = env.SMTP_URL ? createTransport(env.SMTP_URL) : null;
  const push = env.FIREBASE_PROJECT_ID
    ? getMessaging(initializeApp({ projectId: env.FIREBASE_PROJECT_ID }))
    : null;
  await jobs.upsertJobScheduler(
    "cleanup",
    { pattern: "0 * * * *" },
    { name: "cleanup" },
  );
  if (mail)
    await jobs.upsertJobScheduler(
      "digest",
      { pattern: "0 9 * * *" },
      { name: "digest" },
    );
  const worker = new Worker(
    "notifications",
    async (job) => {
      const { userId, username } = job.data;
      if (job.name === "cleanup") {
        await db.session.deleteMany({
          where: { expires: { lte: new Date() } },
        });
        return;
      }
      if (job.name === "digest") {
        const users = await Message.aggregate([
          {
            $match: {
              toUserId: { $exists: true },
              createdAt: { $gte: new Date(Date.now() - 86400000) },
            },
          },
          { $group: { _id: "$toUserId", count: { $sum: 1 } } },
        ]);
        for (const u of users)
          await jobs.add(
            "summary",
            { userId: u._id, count: u.count },
            { jobId: "summary-" + job.timestamp + "-" + u._id },
          );
        return;
      }
      const user = await db.user.findUniqueOrThrow({
        where: { id: userId },
        include: { devices: true },
      });
      if (job.name === "push" && push) {
        for (const device of user.devices)
          await push.send({
            token: device.token,
            notification: {
              title: "Nexora",
              body: "New message from " + username,
            },
          });
      } else if (mail)
        await mail.sendMail({
          from: env.MAIL_FROM,
          to: user.email,
          subject: "Nexora activity",
          text:
            job.name === "summary"
              ? "Direct messages in the last day: " + job.data.count
              : "New message from " + username,
        });
    },
    { connection: { url: env.REDIS_URL } },
  );
  worker.on("failed", (job) =>
    console.error(
      JSON.stringify({ failed: job?.id, attempts: job?.attemptsMade }),
    ),
  );
}
start().catch(() => {
  console.error("Worker startup failed");
  process.exit(1);
});
