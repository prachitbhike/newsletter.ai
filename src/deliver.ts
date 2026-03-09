import { AgentMailClient } from "agentmail";
import Anthropic from "@anthropic-ai/sdk";
import {
  markEmailsProcessed,
  saveDigest,
  isDigestThread,
  isDigestMessage,
  isMessageRepliedTo,
  markMessageRepliedTo,
  searchEmails,
  getAllEmails,
} from "./db";
import type { Digest } from "./process";

const log = (msg: string) => console.log(`[deliver] ${new Date().toISOString()} ${msg}`);

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderDigestHtml(digest: Digest): string {
  const topicOrder = [
    "AI",
    "Tech",
    "Markets",
    "Business",
    "Science",
    "Politics",
    "Culture",
    "Other",
  ];

  const sortedTopics = Object.keys(digest.sections).sort((a, b) => {
    const ai = topicOrder.indexOf(a);
    const bi = topicOrder.indexOf(b);
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });

  let sectionsHtml = "";

  for (const topic of sortedTopics) {
    const stories = digest.sections[topic];
    let storiesHtml = "";

    for (const story of stories) {
      const sourceCount = Number(story.source_count) || 1;
      const sourceBadge =
        sourceCount > 1
          ? `<span style="background:#e0e7ff;color:#3730a3;padding:2px 8px;border-radius:12px;font-size:12px;margin-left:8px;">${escapeHtml(String(sourceCount))} sources</span>`
          : "";

      storiesHtml += `
        <div style="margin-bottom:20px;padding:16px;background:#f9fafb;border-radius:8px;border-left:4px solid #6366f1;">
          <h3 style="margin:0 0 8px 0;font-size:16px;color:#1f2937;">
            ${escapeHtml(story.title)}${sourceBadge}
          </h3>
          <p style="margin:0 0 8px 0;color:#4b5563;font-size:14px;line-height:1.5;">
            ${escapeHtml(story.summary)}
          </p>
          <p style="margin:0;color:#9ca3af;font-size:12px;">
            Sources: ${story.sources.map(escapeHtml).join(", ")}
          </p>
        </div>`;
    }

    sectionsHtml += `
      <div style="margin-bottom:32px;">
        <h2 style="font-size:20px;color:#6366f1;border-bottom:2px solid #e5e7eb;padding-bottom:8px;margin-bottom:16px;">
          ${escapeHtml(topic)}
        </h2>
        ${storiesHtml}
      </div>`;
  }

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <div style="max-width:640px;margin:0 auto;padding:24px;">
    <div style="background:#ffffff;border-radius:12px;padding:32px;box-shadow:0 1px 3px rgba(0,0,0,0.1);">
      <div style="text-align:center;margin-bottom:32px;">
        <h1 style="margin:0 0 8px 0;font-size:28px;color:#1f2937;">Your Daily Digest</h1>
        <p style="margin:0;color:#6b7280;font-size:14px;">${digest.date} &middot; ${digest.total_stories} stories from your newsletters</p>
      </div>
      ${sectionsHtml}
      <div style="text-align:center;padding-top:24px;border-top:1px solid #e5e7eb;color:#9ca3af;font-size:12px;">
        <p>Reply to this email to ask follow-up questions about any story.</p>
        <p>Powered by Automail</p>
      </div>
    </div>
  </div>
</body>
</html>`;
}

export async function sendDigest(
  client: AgentMailClient,
  inboxId: string,
  recipientEmail: string,
  digest: Digest
): Promise<void> {
  const html = renderDigestHtml(digest);
  const subject = `Your Daily Digest — ${digest.date} (${digest.total_stories} stories)`;

  log(`Sending digest to ${recipientEmail}...`);

  try {
    const result = await client.inboxes.messages.send(inboxId, {
      to: recipientEmail,
      subject,
      html,
      text: `Your Daily Digest for ${digest.date}\n\n${digest.total_stories} stories from your newsletters.\n\nView this email in HTML for the best experience.\n\nReply to ask follow-up questions about any story.`,
    });

    const messageId = (result as any).messageId ?? null;
    const threadId = (result as any).threadId ?? null;

    saveDigest({
      sent_at: new Date().toISOString(),
      thread_id: threadId,
      message_id: messageId,
      email_ids: digest.emails_processed,
    });

    markEmailsProcessed(digest.emails_processed);

    log(`Digest sent successfully. Message ID: ${messageId}, Thread ID: ${threadId}`);
  } catch (err) {
    log(`Failed to send digest: ${err}`);
    throw err;
  }
}

export async function checkForReplies(
  agentmail: AgentMailClient,
  anthropic: Anthropic,
  inboxId: string,
  inboxEmail: string
): Promise<void> {
  log("Checking for replies to digest...");

  try {
    const response = await agentmail.inboxes.messages.list(inboxId, {
      limit: 20,
      ascending: false,
    } as any);

    const messages = response.messages ?? [];

    for (const msg of messages) {
      // Skip if we already handled this reply
      if (isMessageRepliedTo(msg.messageId)) continue;

      let fullMsg;
      try {
        fullMsg = await agentmail.inboxes.messages.get(inboxId, msg.messageId);
      } catch {
        continue;
      }

      // Check if this message is a reply to any digest (by thread or in-reply-to)
      const isReply =
        (fullMsg.threadId && isDigestThread(fullMsg.threadId) !== null) ||
        (fullMsg.inReplyTo && isDigestMessage(fullMsg.inReplyTo) !== null);

      if (!isReply) continue;

      // Skip our own sent messages by comparing against our inbox email
      const fromAddr =
        typeof fullMsg.from === "string"
          ? fullMsg.from
          : (fullMsg.from as any)?.address ?? "";
      if (fromAddr.includes(inboxEmail)) continue;

      const replyBody = fullMsg.text || fullMsg.extractedText || fullMsg.html || "";
      if (!replyBody.trim()) continue;

      log(`Found reply from ${fromAddr}: "${fullMsg.subject}"`);

      await handleReply(agentmail, anthropic, inboxId, fullMsg, replyBody);

      // Mark this message as handled so we don't re-process it
      markMessageRepliedTo(fullMsg.messageId);
    }
  } catch (err) {
    log(`Error checking for replies: ${err}`);
  }
}

async function handleReply(
  agentmail: AgentMailClient,
  anthropic: Anthropic,
  inboxId: string,
  originalMessage: { messageId: string; subject?: string },
  question: string
): Promise<void> {
  log(`Processing reply question: ${question.slice(0, 100)}...`);

  // Search the email database for relevant source material
  const keywords = extractKeywords(question);
  let relevantEmails = searchEmails(keywords, 10);

  // If keyword search returns nothing, fall back to recent emails
  if (relevantEmails.length === 0) {
    relevantEmails = getAllEmails(15);
  }

  const sourceContext = relevantEmails
    .map(
      (e) =>
        `--- Source: ${e.from_address} ---\nSubject: ${e.subject}\nDate: ${e.received_at}\n\n${e.body.slice(0, 2000)}`
    )
    .join("\n\n");

  const prompt = `You are a helpful newsletter assistant. A reader received a daily digest of their newsletters and replied with a question. Use the source newsletter content below to provide a detailed, well-informed answer.

READER'S QUESTION:
${question}

SOURCE NEWSLETTERS:
${sourceContext}

Provide a thorough answer based on the source material. If the sources don't contain enough information to fully answer, say so and share what you can. Keep the tone friendly and informative.`;

  try {
    const response = await anthropic.messages.create({
      model: "claude-sonnet-4-20250514",
      max_tokens: 2048,
      messages: [{ role: "user", content: prompt }],
    });

    const answerText =
      response.content[0].type === "text" ? response.content[0].text : "";

    const answerHtml = `
      <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:600px;margin:0 auto;padding:20px;">
        <div style="background:#f0f4ff;border-radius:8px;padding:16px;margin-bottom:16px;">
          <p style="margin:0;color:#6b7280;font-size:13px;">You asked:</p>
          <p style="margin:8px 0 0;color:#1f2937;font-style:italic;">${escapeHtml(question.slice(0, 500))}</p>
        </div>
        <div style="line-height:1.6;color:#1f2937;">
          ${answerText.split("\n").map((p) => (p.trim() ? `<p>${escapeHtml(p)}</p>` : "")).join("")}
        </div>
        <hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0;">
        <p style="color:#9ca3af;font-size:12px;">Sources consulted: ${relevantEmails.map((e) => escapeHtml(e.from_address)).join(", ")}</p>
      </div>`;

    await agentmail.inboxes.messages.reply(inboxId, originalMessage.messageId, {
      text: answerText,
      html: answerHtml,
    });

    log("Reply sent successfully.");
  } catch (err) {
    log(`Failed to generate or send reply: ${err}`);
  }
}

function extractKeywords(text: string): string[] {
  const stopWords = new Set([
    "the", "a", "an", "is", "are", "was", "were", "be", "been", "being",
    "have", "has", "had", "do", "does", "did", "will", "would", "could",
    "should", "may", "might", "can", "shall", "to", "of", "in", "for",
    "on", "with", "at", "by", "from", "as", "into", "through", "about",
    "what", "which", "who", "whom", "this", "that", "these", "those",
    "am", "it", "its", "my", "your", "our", "their", "his", "her",
    "and", "but", "or", "nor", "not", "so", "if", "then", "than",
    "more", "tell", "me", "know", "any", "how", "why", "when", "where",
  ]);

  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !stopWords.has(w))
    .slice(0, 8);
}
