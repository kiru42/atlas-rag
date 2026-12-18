/**
 * Format-specific extraction → one common shape.
 *
 * Every extractor returns Markdown-flavoured text so a single structure-aware
 * chunker works for all formats. PDFs additionally return pages, so chunks can
 * cite page numbers. Scanned PDFs (no text layer) are rejected with a clear
 * error: OCR / layout analysis (Azure AI Document Intelligence) is an optional
 * extension, see docs/STATUS.md.
 */
import mammoth from "mammoth";
import { extractText, getDocumentProxy } from "unpdf";
import { PermanentError } from "@/lib/queue/retry";
import { dehyphenate, normalizeText, removeRepeatedHeadersFooters } from "../normalize";
import { htmlToMarkdown } from "./html";

export const SUPPORTED_TYPES = {
  "text/markdown": [".md", ".markdown"],
  "text/plain": [".txt"],
  "text/html": [".html", ".htm"],
  "text/csv": [".csv"],
  "application/pdf": [".pdf"],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"],
} as const;

export type SupportedMimeType = keyof typeof SUPPORTED_TYPES;

export interface ExtractedDocument {
  text: string;
  pages?: { pageNumber: number; text: string }[];
  title: string | null;
  /** Front-matter or document properties (never used as instructions). */
  metadata: Record<string, unknown>;
}

export function mimeTypeForFilename(filename: string): SupportedMimeType | null {
  const lower = filename.toLowerCase();
  for (const [mime, exts] of Object.entries(SUPPORTED_TYPES)) {
    if ((exts as readonly string[]).some((e) => lower.endsWith(e))) return mime as SupportedMimeType;
  }
  return null;
}

/** Magic-byte check: the declared type must match the bytes. */
export function sniffMatches(mime: SupportedMimeType, bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, 8)).toString("latin1");
  if (mime === "application/pdf") return head.startsWith("%PDF-");
  if (mime.includes("wordprocessingml")) return head.startsWith("PK\u0003\u0004");
  // Text formats: must be valid UTF-8 without NUL bytes.
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return !text.includes("\u0000");
  } catch {
    return false;
  }
}

/** Minimal YAML-like front matter: `key: value` and `key: [a, b]`. */
export function parseFrontMatter(raw: string): { body: string; data: Record<string, string | string[]> } {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(raw);
  if (!m) return { body: raw, data: {} };
  const data: Record<string, string | string[]> = {};
  for (const line of m[1]!.split("\n")) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    const value = kv[2]!.trim();
    data[kv[1]!] =
      value.startsWith("[") && value.endsWith("]")
        ? value
            .slice(1, -1)
            .split(",")
            .map((s) => s.trim().replace(/^["']|["']$/g, ""))
            .filter(Boolean)
        : value.replace(/^["']|["']$/g, "");
  }
  return { body: raw.slice(m[0].length), data };
}

function firstHeading(text: string): string | null {
  return /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? null;
}

function csvToMarkdown(csv: string): string {
  const rows = csv
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split(",").map((c) => c.trim().replace(/^"|"$/g, "")));
  if (rows.length === 0) return "";
  const [head, ...body] = rows;
  return [
    `| ${head!.join(" | ")} |`,
    `| ${head!.map(() => "---").join(" | ")} |`,
    ...body.map((r) => `| ${r.join(" | ")} |`),
  ].join("\n");
}

export async function extractDocument(bytes: Uint8Array, mime: SupportedMimeType): Promise<ExtractedDocument> {
  switch (mime) {
    case "text/markdown":
    case "text/plain": {
      const raw = normalizeText(new TextDecoder().decode(bytes));
      const { body, data } = parseFrontMatter(raw);
      const text = normalizeText(body);
      return { text, title: (typeof data.title === "string" ? data.title : null) ?? firstHeading(text), metadata: data };
    }
    case "text/csv": {
      const text = csvToMarkdown(normalizeText(new TextDecoder().decode(bytes)));
      return { text, title: null, metadata: {} };
    }
    case "text/html": {
      const { text, title } = htmlToMarkdown(new TextDecoder().decode(bytes));
      return { text: normalizeText(text), title, metadata: {} };
    }
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document": {
      const { value: html } = await mammoth.convertToHtml({ buffer: Buffer.from(bytes) });
      const { text } = htmlToMarkdown(html);
      const normalized = normalizeText(text);
      return { text: normalized, title: firstHeading(normalized), metadata: {} };
    }
    case "application/pdf": {
      const pdf = await getDocumentProxy(new Uint8Array(bytes));
      const { text: rawPages } = await extractText(pdf, { mergePages: false });
      const cleaned = removeRepeatedHeadersFooters(rawPages.map((p) => normalizeText(p))).map((p) =>
        normalizeText(dehyphenate(p)),
      );
      const pages = cleaned.map((text, i) => ({ pageNumber: i + 1, text })).filter((p) => p.text.length > 0);
      if (pages.length === 0) {
        throw new PermanentError("PDF has no text layer (scanned?). OCR is not enabled in this deployment.");
      }
      const info = (await pdf.getMetadata().catch(() => null))?.info as { Title?: string } | undefined;
      return {
        text: pages.map((p) => p.text).join("\n\n"),
        pages,
        title: info?.Title?.trim() || null,
        metadata: { pageCount: rawPages.length },
      };
    }
  }
}
