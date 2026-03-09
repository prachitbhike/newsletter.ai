# Automail — Newsletter Aggregator

Aggregates your newsletter subscriptions into a single daily digest using [AgentMail](https://agentmail.to) and Claude.

## How It Works

1. **Inbox** — Creates a dedicated AgentMail inbox on first run. Subscribe your newsletters to this address.
2. **Ingestion** — Polls the inbox every hour and stores emails in a local SQLite database.
3. **Processing** — At 8am daily, deduplicates stories across newsletters, scores by coverage, and organizes by topic.
4. **Delivery** — Sends a clean HTML digest to your email.
5. **Replies** — Reply to any digest to ask follow-up questions. The agent searches source material and responds with more detail.

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment

Copy the example env file and fill in your API keys:

```bash
cp .env.example .env
```

Edit `.env`:

```
AGENTMAIL_API_KEY=your_agentmail_api_key
ANTHROPIC_API_KEY=your_anthropic_api_key
RECIPIENT_EMAIL=you@example.com
```

Get your API keys:
- **AgentMail**: Sign up at [agentmail.to](https://agentmail.to)
- **Anthropic**: Get a key at [console.anthropic.com](https://console.anthropic.com)

### 3. Run

```bash
# Development (with hot reload)
npm run dev

# Production
npm run build
npm start
```

On first run, the app will:
- Create a new AgentMail inbox
- Print the inbox email address
- Save the inbox ID to `.env` so it persists

## Subscribing Newsletters

Once running, subscribe your favorite newsletters to the inbox address printed at startup. For example:

```
============================================================
  NEWSLETTER INBOX READY
  Subscribe your newsletters to: newsletter-digest@agentmail.to
============================================================
```

Go to each newsletter's website and subscribe using that email address:
- [TLDR](https://tldr.tech)
- [Morning Brew](https://morningbrew.com)
- [The Hustle](https://thehustle.co)
- [Ben's Bites](https://bensbites.com)
- Any other newsletters you read

## Daily Digest

Every day at 8:00 AM, the app will:

1. Collect all unprocessed emails from the last 24 hours
2. Use Claude to deduplicate stories across newsletters
3. Score stories by how many sources covered them
4. Organize into sections (AI, Tech, Markets, Business, etc.)
5. Send a formatted HTML digest to your `RECIPIENT_EMAIL`

## Reply for More Detail

Reply to any digest email with a question like:

> "Tell me more about the OpenAI funding round"

The agent will search the raw newsletter content and reply with a detailed answer sourced from the original material.

## Project Structure

```
src/
  index.ts      — Entry point, scheduling, inbox setup
  ingest.ts     — Polls AgentMail, stores to SQLite
  process.ts    — Dedup, summarize, build digest with Claude
  deliver.ts    — Send digest, handle reply questions
  db.ts         — SQLite schema and queries
```

## Stack

- **TypeScript** — Type-safe application code
- **AgentMail SDK** — Email inbox management
- **Anthropic SDK** — Claude for summarization and Q&A
- **better-sqlite3** — Local email storage
- **node-cron** — Hourly polling and daily digest scheduling
