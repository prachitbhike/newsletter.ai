import { AgentMailClient } from "agentmail";
import { insertEmail, getLastIngestedTimestamp } from "./db";

const log = (msg: string) => console.log(`[ingest] ${new Date().toISOString()} ${msg}`);

export async function pollInbox(
  client: AgentMailClient,
  inboxId: string
): Promise<number> {
  log("Polling for new emails...");

  let ingested = 0;
  let pageToken: string | undefined;

  const lastTimestamp = getLastIngestedTimestamp();

  try {
    do {
      const params: Record<string, unknown> = {
        limit: 50,
        ascending: false,
      };
      if (pageToken) params.pageToken = pageToken;
      if (lastTimestamp) params.after = lastTimestamp;

      const response = await client.inboxes.messages.list(inboxId, params as any);
      const messages = response.messages ?? [];

      if (messages.length === 0) break;

      let pageNewCount = 0;

      for (const msg of messages) {
        let fullMsg;
        try {
          fullMsg = await client.inboxes.messages.get(inboxId, msg.messageId);
        } catch (err) {
          log(`Failed to fetch message ${msg.messageId}: ${err}`);
          continue;
        }

        const body = fullMsg.text || fullMsg.extractedText || fullMsg.html || fullMsg.extractedHtml || "";
        const fromAddress =
          typeof fullMsg.from === "string"
            ? fullMsg.from
            : (fullMsg.from as any)?.address ?? String(fullMsg.from ?? "unknown");

        const receivedAt = fullMsg.timestamp ?? fullMsg.createdAt ?? new Date().toISOString();

        const wasNew = insertEmail({
          id: fullMsg.messageId,
          from_address: fromAddress,
          subject: fullMsg.subject ?? "(no subject)",
          body,
          received_at: typeof receivedAt === "string" ? receivedAt : new Date(receivedAt).toISOString(),
          thread_id: fullMsg.threadId ?? null,
          message_id: fullMsg.messageId ?? null,
          in_reply_to: fullMsg.inReplyTo ?? null,
          raw_headers: fullMsg.headers ? JSON.stringify(fullMsg.headers) : null,
        });

        if (wasNew) {
          ingested++;
          pageNewCount++;
          log(`Stored: "${fullMsg.subject}" from ${fromAddress}`);
        }
      }

      // If no new emails on this page, all remaining pages are older — stop
      if (pageNewCount === 0) break;

      pageToken = (response as any).nextPageToken ?? undefined;
    } while (pageToken);

    log(`Ingestion complete. ${ingested} new email(s) stored.`);
  } catch (err) {
    log(`Error during polling: ${err}`);
    throw err;
  }

  return ingested;
}
