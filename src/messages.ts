import { Failure, Message } from "./core";
import { attachment } from "./uploads";

type SendInput = {
  room: string;
  senderId: string;
  username: string;
  content: string;
  key?: string;
  clientMessageId?: string;
  destination: { channelId: string } | { toUserId: string };
  missed?: () => Promise<boolean>;
};

/**
 * A keyed send represents one immutable logical message. Authorization
 * belongs to the caller; it is checked before looking up the retry key.
 */
export async function persistMessage(input: SendInput) {
  const { room, senderId, username, content, key, clientMessageId } = input;

  async function findReplay() {
    if (!clientMessageId) return null;
    const existing = await Message.findOne({ senderId, clientMessageId });
    if (!existing) return null;
    if (
      existing.room !== room ||
      existing.content !== content ||
      (existing.attachment?.key ?? undefined) !== key
    ) {
      throw new Failure(
        409,
        "IDEMPOTENCY_CONFLICT",
        "This send key is already used for a different message",
      );
    }
    return { message: existing, created: false };
  }

  // A persisted attachment must be replayable even if the original
  // temporary upload receipt or signed URL has expired.
  const prior = await findReplay();
  if (prior) return prior;

  try {
    const message = await Message.create({
      room,
      senderId,
      username,
      content,
      clientMessageId,
      attachment: await attachment(senderId, key),
      ...input.destination,
      ...(input.missed ? { missed: await input.missed() } : {}),
    });
    return { message, created: true };
  } catch (err) {
    // The pre-read is only an optimization. The unique index is the
    // arbiter of concurrent inserts. A losing writer reads the winner.
    if (
      clientMessageId &&
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      err.code === 11000
    ) {
      const replay = await findReplay();
      if (replay) return replay;
    }
    throw err;
  }
}
