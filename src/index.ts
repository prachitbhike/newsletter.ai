import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import cron from "node-cron";
import { AgentMailClient } from "agentmail";
import Anthropic from "@anthropic-ai/sdk";
import { getDb } from "./db";
import { pollInbox } from "./ingest";
import { buildDigest } from "./process";
import { sendDigest, checkForReplies } from "./deliver";

const ENV_PATH = path.join(process.cwd(), ".env");

dotenv.config({ path: ENV_PATH });

const log = (msg: string) => console.log(`[main] ${new Date().toISOString()} ${msg}`);

function requireEnv(key: string): string {
  const val = process.env[key];
  if (!val) {
    console.error(`Missing required environment variable: ${key}`);
    console.error(`Please set it in your .env file at ${ENV_PATH}`);
    process.exit(1);
  }
  return val;
}

function appendToEnvFile(key: string, value: string): void {
  const envContent = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, "utf-8") : "";

  const regex = new RegExp(`^${key}=.*`, "m");
  if (regex.test(envContent)) {
    const updated = envContent.replace(regex, `${key}=${value}`);
    fs.writeFileSync(ENV_PATH, updated);
  } else {
    const separator = envContent.endsWith("\n") || envContent === "" ? "" : "\n";
    fs.writeFileSync(ENV_PATH, envContent + separator + `${key}=${value}\n`);
  }
}

interface InboxInfo {
  inboxId: string;
  email: string;
}

function extractEmailAddress(displayName: string): string {
  const match = displayName.match(/<(.+?)>/);
  return match ? match[1] : displayName;
}

async function ensureInbox(client: AgentMailClient): Promise<InboxInfo> {
  const existingId = process.env.AGENTMAIL_INBOX_ID;
  if (existingId) {
    try {
      const inbox = await client.inboxes.get(existingId);
      const email = extractEmailAddress(inbox.displayName ?? existingId);
      log(`Using existing inbox: ${inbox.displayName ?? existingId}`);
      return { inboxId: existingId, email };
    } catch {
      log("Stored inbox ID is invalid, creating a new one...");
    }
  }

  const inbox = await client.inboxes.create({
    username: "newsletter-digest",
    displayName: "Newsletter Digest <newsletter-digest@agentmail.to>",
  });

  const inboxId = inbox.inboxId;
  const email = extractEmailAddress(inbox.displayName ?? inboxId);

  appendToEnvFile("AGENTMAIL_INBOX_ID", inboxId);
  process.env.AGENTMAIL_INBOX_ID = inboxId;

  log(`Created new inbox: ${inbox.displayName ?? inboxId}`);
  return { inboxId, email };
}

async function runDigestJob(
  agentmail: AgentMailClient,
  anthropic: Anthropic,
  inboxId: string,
  recipientEmail: string
): Promise<void> {
  log("Starting daily digest job...");

  try {
    await pollInbox(agentmail, inboxId);

    const digest = await buildDigest(anthropic);

    if (!digest) {
      log("No emails to digest. Skipping.");
      return;
    }

    await sendDigest(agentmail, inboxId, recipientEmail, digest);

    log("Daily digest job completed successfully.");
  } catch (err) {
    log(`Digest job failed: ${err}`);
  }
}

async function main(): Promise<void> {
  log("Starting Automail — Newsletter Aggregator");

  const agentmailApiKey = requireEnv("AGENTMAIL_API_KEY");
  const anthropicApiKey = requireEnv("ANTHROPIC_API_KEY");
  const recipientEmail = requireEnv("RECIPIENT_EMAIL");

  const agentmail = new AgentMailClient({ apiKey: agentmailApiKey });
  const anthropic = new Anthropic({ apiKey: anthropicApiKey });

  getDb();
  log("Database initialized.");

  const { inboxId, email: inboxEmail } = await ensureInbox(agentmail);

  console.log("\n" + "=".repeat(60));
  console.log("  NEWSLETTER INBOX READY");
  console.log(`  Subscribe your newsletters to: ${inboxEmail}`);
  console.log("=".repeat(60) + "\n");

  log(`Digest will be sent to: ${recipientEmail}`);

  await pollInbox(agentmail, inboxId);

  // Concurrency guards — prevent overlapping runs of async jobs
  let pollRunning = false;
  let digestRunning = false;
  let replyCheckRunning = false;

  cron.schedule("0 * * * *", async () => {
    if (pollRunning) {
      log("Poll already in progress, skipping.");
      return;
    }
    pollRunning = true;
    try {
      await pollInbox(agentmail, inboxId);
    } catch (err) {
      log(`Scheduled poll failed: ${err}`);
    } finally {
      pollRunning = false;
    }
  });
  log("Scheduled: email polling every hour.");

  cron.schedule("0 8 * * *", async () => {
    if (digestRunning) {
      log("Digest job already in progress, skipping.");
      return;
    }
    digestRunning = true;
    try {
      await runDigestJob(agentmail, anthropic, inboxId, recipientEmail);
    } finally {
      digestRunning = false;
    }
  });
  log("Scheduled: daily digest at 8:00 AM.");

  cron.schedule("*/15 * * * *", async () => {
    if (replyCheckRunning) {
      log("Reply check already in progress, skipping.");
      return;
    }
    replyCheckRunning = true;
    try {
      await checkForReplies(agentmail, anthropic, inboxId, inboxEmail);
    } catch (err) {
      log(`Reply check failed: ${err}`);
    } finally {
      replyCheckRunning = false;
    }
  });
  log("Scheduled: reply check every 15 minutes.");

  log("Automail is running. Press Ctrl+C to stop.");

  process.on("SIGINT", () => {
    log("Shutting down...");
    process.exit(0);
  });

  process.on("SIGTERM", () => {
    log("Shutting down...");
    process.exit(0);
  });
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
