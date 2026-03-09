import Anthropic from "@anthropic-ai/sdk";
import { getUnprocessedEmails, type StoredEmail } from "./db";

const log = (msg: string) => console.log(`[process] ${new Date().toISOString()} ${msg}`);

export interface DigestStory {
  title: string;
  summary: string;
  sources: string[];
  source_count: number;
  topic: string;
}

export interface Digest {
  sections: Record<string, DigestStory[]>;
  date: string;
  total_stories: number;
  emails_processed: string[];
}

function validateStory(raw: unknown): DigestStory | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.title !== "string" || !obj.title) return null;
  if (typeof obj.summary !== "string" || !obj.summary) return null;

  return {
    title: obj.title,
    summary: obj.summary,
    sources: Array.isArray(obj.sources)
      ? obj.sources.filter((s): s is string => typeof s === "string")
      : [],
    source_count:
      typeof obj.source_count === "number" && obj.source_count > 0
        ? obj.source_count
        : 1,
    topic:
      typeof obj.topic === "string" && obj.topic
        ? obj.topic
        : "Other",
  };
}

export async function buildDigest(anthropic: Anthropic): Promise<Digest | null> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const emails = getUnprocessedEmails(since);

  if (emails.length === 0) {
    log("No unprocessed emails in the last 24 hours.");
    return null;
  }

  log(`Processing ${emails.length} unprocessed email(s)...`);

  const digest = await deduplicateAndSummarize(anthropic, emails);
  return digest;
}

async function deduplicateAndSummarize(
  anthropic: Anthropic,
  emails: StoredEmail[]
): Promise<Digest> {
  // Truncate very long emails to stay within context limits
  const emailSummaries = emails.map((e, i) => {
    const bodyPreview = e.body.length > 3000 ? e.body.slice(0, 3000) + "..." : e.body;
    return `--- EMAIL ${i + 1} ---\nFrom: ${e.from_address}\nSubject: ${e.subject}\nDate: ${e.received_at}\n\n${bodyPreview}`;
  });

  // Break into batches if there are too many emails
  const MAX_BATCH = 30;
  const batches: string[][] = [];
  for (let i = 0; i < emailSummaries.length; i += MAX_BATCH) {
    batches.push(emailSummaries.slice(i, i + MAX_BATCH));
  }

  let allStories: DigestStory[] = [];

  for (const batch of batches) {
    const prompt = `You are a newsletter digest engine. Below are newsletter emails received in the last 24 hours. Your job:

1. Identify all distinct news stories/topics across these emails.
2. Deduplicate: if the same story appears in multiple newsletters, group them.
3. For each unique story, write a concise summary (2-3 sentences) using the best available description.
4. Count how many sources covered each story (source_count).
5. Assign each story a topic from: AI, Markets, Tech, Science, Business, Politics, Culture, Other.
6. Sort stories within each topic by source_count descending (most covered = most important).

Respond with ONLY valid JSON in this exact format:
{
  "stories": [
    {
      "title": "Story headline",
      "summary": "2-3 sentence summary",
      "sources": ["Newsletter Name 1", "Newsletter Name 2"],
      "source_count": 2,
      "topic": "AI"
    }
  ]
}

NEWSLETTERS:
${batch.join("\n\n")}`;

    const response = await anthropic.messages.create({
      model: "claude-sonnet-4-20250514",
      max_tokens: 4096,
      messages: [{ role: "user", content: prompt }],
    });

    const text =
      response.content[0].type === "text" ? response.content[0].text : "";

    try {
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (!jsonMatch) throw new Error("No JSON found in response");
      const parsed = JSON.parse(jsonMatch[0]);
      const rawStories: unknown[] = Array.isArray(parsed.stories) ? parsed.stories : [];
      for (const raw of rawStories) {
        const story = validateStory(raw);
        if (story) allStories.push(story);
      }
    } catch (err) {
      log(`Warning: failed to parse Claude response: ${err}`);
      log(`Raw response: ${text.slice(0, 500)}`);
    }
  }

  // If there were multiple batches, do a second pass to deduplicate across batches
  if (batches.length > 1 && allStories.length > 0) {
    allStories = await crossBatchDeduplicate(anthropic, allStories);
  }

  // Organize into sections
  const sections: Record<string, DigestStory[]> = {};
  for (const story of allStories) {
    const topic = story.topic || "Other";
    if (!sections[topic]) sections[topic] = [];
    sections[topic].push(story);
  }

  // Sort each section by source_count descending
  for (const topic of Object.keys(sections)) {
    sections[topic].sort((a, b) => b.source_count - a.source_count);
  }

  return {
    sections,
    date: new Date().toISOString().split("T")[0],
    total_stories: allStories.length,
    emails_processed: emails.map((e) => e.id),
  };
}

async function crossBatchDeduplicate(
  anthropic: Anthropic,
  stories: DigestStory[]
): Promise<DigestStory[]> {
  const storyList = stories
    .map(
      (s, i) =>
        `[${i}] "${s.title}" (topic: ${s.topic}, sources: ${s.source_count}) — ${s.summary}`
    )
    .join("\n");

  const prompt = `Below is a list of news stories extracted from multiple batches. Some may be duplicates covering the same event. Merge duplicates by:
- Combining source counts
- Merging source lists
- Keeping the better summary

Return ONLY valid JSON:
{
  "stories": [
    {
      "title": "Story headline",
      "summary": "Best summary",
      "sources": ["Source1", "Source2"],
      "source_count": 3,
      "topic": "AI"
    }
  ]
}

STORIES:
${storyList}`;

  const response = await anthropic.messages.create({
    model: "claude-sonnet-4-20250514",
    max_tokens: 4096,
    messages: [{ role: "user", content: prompt }],
  });

  const text =
    response.content[0].type === "text" ? response.content[0].text : "";

  try {
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("No JSON found");
    const parsed = JSON.parse(jsonMatch[0]);
    const rawStories: unknown[] = Array.isArray(parsed.stories) ? parsed.stories : [];
    const validated = rawStories
      .map(validateStory)
      .filter((s): s is DigestStory => s !== null);
    return validated.length > 0 ? validated : stories;
  } catch {
    log("Cross-batch dedup failed, returning unmerged stories.");
    return stories;
  }
}
