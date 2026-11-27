import { NextRequest, NextResponse } from "next/server";
import Anthropic from "@anthropic-ai/sdk";
import { supabaseAdmin } from "@/lib/supabase";

// Summarizing a 10+ MB PDF can take longer than a short default function timeout.
export const maxDuration = 60;

// Anthropic rejects requests over 32 MB, and base64 makes the PDF ~4/3 larger, so raw
// PDFs above ~23 MB can never be sent. Stop before downloading/encoding those.
const MAX_PDF_BYTES = 23 * 1024 * 1024;

function extractDriveId(driveLink: string): string | null {
  const match = driveLink.match(/\/d\/([a-zA-Z0-9_-]{25,})/);
  return match ? match[1] : null;
}

// The page shows summaries as plain text, but Haiku often opens with a Markdown heading
// ("# Summary") and bolds phrases. Strip that here so cached summaries are cleaned too.
function cleanSummary(text: string): string {
  return text
    .replace(/^\s*#{1,6}\s+.*\n+/, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .trim();
}

function fail(error: string, status: number, detail?: unknown) {
  if (detail) console.error(`[summarize] ${error}:`, detail);
  return NextResponse.json({ error }, { status });
}

export async function POST(req: NextRequest) {
  let driveLink: string | undefined;
  let title: string | undefined;
  try {
    ({ driveLink, title } = await req.json());
  } catch {
    return fail("Invalid request body", 400);
  }
  if (!driveLink || !title) {
    return fail("Missing driveLink or title", 400);
  }

  // Check cache first (works even if the Anthropic key is missing)
  const { data: cached } = await supabaseAdmin
    .from("summary_cache")
    .select("summary")
    .eq("drive_link", driveLink)
    .maybeSingle();

  if (cached?.summary) {
    return NextResponse.json({ summary: cleanSummary(cached.summary), cached: true });
  }

  // Previously `new Anthropic()` ran at module load; with no key in the Production
  // environment every request crashed with an empty 500 and the page showed
  // "Failed to generate summary." Check explicitly and say what's wrong.
  if (!process.env.ANTHROPIC_API_KEY) {
    return fail("Summaries are temporarily unavailable.", 503, "ANTHROPIC_API_KEY is not set");
  }

  const fileId = extractDriveId(driveLink);
  if (!fileId) {
    return fail("Invalid Google Drive link", 400);
  }

  try {
    const response = await fetch(`https://drive.google.com/uc?export=download&id=${fileId}`);
    if (!response.ok) {
      return fail("Could not fetch the PDF from Google Drive.", 502, response.status);
    }
    const size = Number(response.headers.get("content-length") || 0);
    if (size > MAX_PDF_BYTES) {
      return fail("This PDF is too large to summarize automatically. Please open the full paper.", 413, size);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_PDF_BYTES) {
      return fail("This PDF is too large to summarize automatically. Please open the full paper.", 413, buffer.length);
    }
    if (buffer.subarray(0, 5).toString() !== "%PDF-") {
      // Drive serves an HTML page instead of the file when sharing is off
      return fail("Could not fetch the PDF from Google Drive.", 502, "response was not a PDF");
    }

    const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const message = await anthropic.messages.create({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 512,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "document",
              source: { type: "base64", media_type: "application/pdf", data: buffer.toString("base64") },
            },
            {
              type: "text",
              text: `Provide a concise 3-5 sentence summary of this document titled "${title}". Focus on the objective, methodology, and key findings. Write plain prose: no heading, no Markdown formatting.`,
            },
          ],
        },
      ],
    });

    const block = message.content.find((b) => b.type === "text");
    const summary = cleanSummary(block && block.type === "text" ? block.text : "");
    if (!summary) {
      return fail("The summary came back empty. Please try again.", 502, message.stop_reason);
    }

    await supabaseAdmin.from("summary_cache").insert({ drive_link: driveLink, summary });
    return NextResponse.json({ summary, cached: false });
  } catch (err) {
    return fail("Could not generate a summary right now. Please try again later.", 500, err);
  }
}
