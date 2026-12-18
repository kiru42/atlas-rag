import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractDocument, mimeTypeForFilename, parseFrontMatter, sniffMatches } from "@/lib/ingestion/extract";
import { normalizeText, removeRepeatedHeadersFooters } from "@/lib/ingestion/normalize";
import { PermanentError } from "@/lib/queue/retry";

const seed = (p: string) => readFile(path.resolve(__dirname, "../../seed/documents/contoso", p));

describe("normalization", () => {
  it("normalizes unicode, whitespace and line endings deterministically", () => {
    expect(normalizeText("Caf\u0065\u0301\r\n\r\n\r\n\r\n40\u202F€\u200B  \n")).toBe("Café\n\n40 €");
  });

  it("removes running headers and footers from paginated text", () => {
    const pages = [
      "ACME Confidential\nIntro text\nPage 1 of 3",
      "ACME Confidential\nMiddle text\nPage 2 of 3",
      "ACME Confidential\nEnd text\nPage 3 of 3",
    ];
    expect(removeRepeatedHeadersFooters(pages)).toEqual(["Intro text", "Middle text", "End text"]);
  });
});

describe("extraction", () => {
  it("reads Markdown front matter as metadata, not as content", async () => {
    const doc = await extractDocument(await seed("policies/remote-work-policy.md"), "text/markdown");
    expect(doc.title).toBe("Remote Work Policy");
    expect(doc.metadata).toMatchObject({ lang: "en", acl: ["org:all"], status: "current" });
    expect(doc.text.startsWith("# Remote Work Policy")).toBe(true);
  });

  it("converts HTML to structured Markdown and drops navigation and scripts", async () => {
    const doc = await extractDocument(await seed("engineering/engineering-handbook.html"), "text/html");
    expect(doc.title).toBe("Engineering Handbook");
    expect(doc.text).toContain("## Incident severity");
    expect(doc.text).toContain("| SEV1 | Production unavailable for all customers | Every 30 minutes |");
    expect(doc.text).toContain("- Keep pull requests under 400 changed lines.");
    expect(doc.text).not.toContain("tracking");
    expect(doc.text).not.toContain("Teams");
  });

  it("extracts PDF text per page and strips the running header/footer", async () => {
    const doc = await extractDocument(await seed("finance/q3-2026-business-review.pdf"), "application/pdf");
    expect(doc.pages).toHaveLength(2);
    expect(doc.title).toBe("Q3 2026 Business Review");
    expect(doc.text).toContain("European revenue reached EUR 21,889,100");
    expect(doc.text).not.toContain("Confidential - Finance");
    expect(doc.text).not.toMatch(/Page \d of 2/);
    expect(doc.text).toBe(doc.pages!.map((p) => p.text).join("\n\n"));
  });

  it("extracts DOCX headings as Markdown headings", async () => {
    const doc = await extractDocument(
      await seed("onboarding/onboarding-guide.docx"),
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(doc.title).toBe("Onboarding Guide");
    expect(doc.text).toContain("## First week");
    expect(doc.text).toContain("FIDO2 security key");
  });

  it("rejects a PDF without a text layer with a permanent (non-retried) error", async () => {
    const bytes = await readFile(path.resolve(__dirname, "../fixtures/extraction/scanned-no-text.pdf"));
    await expect(extractDocument(bytes, "application/pdf")).rejects.toBeInstanceOf(PermanentError);
  });
});

describe("upload validation helpers", () => {
  it("maps extensions to supported MIME types", () => {
    expect(mimeTypeForFilename("Policy.MD")).toBe("text/markdown");
    expect(mimeTypeForFilename("deck.pptx")).toBeNull();
  });

  it("checks magic bytes against the declared type", async () => {
    const pdf = await seed("finance/q3-2026-business-review.pdf");
    expect(sniffMatches("application/pdf", pdf)).toBe(true);
    expect(sniffMatches("text/markdown", pdf)).toBe(false);
    expect(sniffMatches("application/pdf", new TextEncoder().encode("# not a pdf"))).toBe(false);
  });

  it("parses simple front matter", () => {
    expect(parseFrontMatter("---\ntitle: A\nacl: [group:hr, org:all]\n---\nBody").data).toEqual({
      title: "A",
      acl: ["group:hr", "org:all"],
    });
  });
});
