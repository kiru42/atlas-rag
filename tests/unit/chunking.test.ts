import { describe, expect, it } from "vitest";
import { chunkDocument } from "@/lib/chunking";
import { countTokens } from "@/lib/chunking/tokens";
import { buildEmbeddingInput } from "@/lib/chunking/embedding-input";

const policy = `# Remote Work Policy

Contoso employees may work remotely up to three days per week.

## Eligibility

Employees who completed their probation period are eligible. Managers approve schedules in the HR portal.

## Equipment

The company provides a laptop and a monitor. A monthly allowance of EUR 40 covers internet costs.

\`\`\`text
Allowance code: RW-ALLOW-40

Do not split this fenced block.
\`\`\`

## Security

Use the VPN on every network that is not the office network.
`;

describe("markdown-aware chunking", () => {
  const chunks = chunkDocument({ text: policy }, { strategy: "markdown", maxTokens: 200, overlapTokens: 0 });

  it("produces one chunk per section and keeps the heading path", () => {
    const paths = chunks.map((c) => c.headingPath.join(" > "));
    expect(paths).toEqual([
      "Remote Work Policy",
      "Remote Work Policy > Eligibility",
      "Remote Work Policy > Equipment",
      "Remote Work Policy > Security",
    ]);
  });

  it("never splits inside a fenced code block", () => {
    const withFence = chunks.find((c) => c.content.includes("RW-ALLOW-40"));
    expect(withFence?.content).toContain("Do not split this fenced block.");
    // The "## Security" heading inside the fence would be a false heading:
    expect(chunks.every((c) => (c.content.match(/```/g) ?? []).length % 2 === 0)).toBe(true);
  });

  it("records offsets that map back to the source text", () => {
    for (const c of chunks) {
      expect(policy.slice(c.startOffset, c.endOffset)).toBe(c.content);
    }
  });

  it("splits an oversized section while preserving its heading path", () => {
    const long = `# Handbook\n\n## Travel\n\n${"Travel must be booked through the portal. ".repeat(120)}`;
    const out = chunkDocument({ text: long }, { strategy: "markdown", maxTokens: 120, overlapTokens: 20 });
    const travel = out.filter((c) => c.headingPath.at(-1) === "Travel");
    expect(travel.length).toBeGreaterThan(3);
    for (const c of travel) expect(c.tokenCount).toBeLessThanOrEqual(120);
  });

  it("indexes chunks sequentially from zero", () => {
    expect(chunks.map((c) => c.index)).toEqual([0, 1, 2, 3]);
  });
});

describe("recursive chunking", () => {
  const text = Array.from(
    { length: 30 },
    (_, i) => `Paragraph ${i} explains step ${i} of the deployment runbook in detail.`,
  ).join("\n\n");

  it("respects the token limit", () => {
    const chunks = chunkDocument({ text }, { strategy: "recursive", maxTokens: 60, overlapTokens: 0 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(countTokens(c.content)).toBeLessThanOrEqual(60);
  });

  it("prefers paragraph boundaries", () => {
    const chunks = chunkDocument({ text }, { strategy: "recursive", maxTokens: 60, overlapTokens: 0 });
    for (const c of chunks) expect(c.content.startsWith("Paragraph")).toBe(true);
  });

  it("overlaps consecutive chunks when asked to", () => {
    const chunks = chunkDocument({ text }, { strategy: "recursive", maxTokens: 60, overlapTokens: 20 });
    const first = chunks[0]!;
    const second = chunks[1]!;
    expect(second.startOffset).toBeLessThan(first.endOffset);
  });

  it("hard-splits a single word sequence without separators", () => {
    const blob = "x".repeat(5000);
    const chunks = chunkDocument({ text: blob }, { strategy: "recursive", maxTokens: 100, overlapTokens: 0 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((c) => c.content).join("")).toBe(blob);
  });
});

describe("fixed-token chunking", () => {
  it("creates windows of exactly maxTokens except the last", () => {
    const text = "alpha beta gamma delta ".repeat(200);
    const chunks = chunkDocument({ text }, { strategy: "fixed-token", maxTokens: 50, overlapTokens: 10 });
    for (const c of chunks.slice(0, -1)) expect(c.tokenCount).toBe(50);
    expect(chunks.at(-1)!.tokenCount).toBeLessThanOrEqual(50);
  });

  it("rejects an overlap that is not smaller than the window", () => {
    expect(() => chunkDocument({ text: "a b c" }, { strategy: "fixed-token", maxTokens: 10, overlapTokens: 10 })).toThrow(
      /overlap/i,
    );
  });
});

describe("parent-child chunking", () => {
  const chunks = chunkDocument(
    { text: policy },
    { strategy: "parent-child", maxTokens: 25, overlapTokens: 0, parentMaxTokens: 400 },
  );
  const parents = chunks.filter((c) => c.kind === "parent");
  const children = chunks.filter((c) => c.kind === "child");

  it("emits parents (context) and children (retrieval units)", () => {
    expect(parents.length).toBeGreaterThan(0);
    expect(children.length).toBeGreaterThan(parents.length);
  });

  it("links every child to a parent that contains it", () => {
    for (const child of children) {
      const parent = chunks.find((c) => c.index === child.parentIndex)!;
      expect(parent.kind).toBe("parent");
      expect(child.startOffset).toBeGreaterThanOrEqual(parent.startOffset);
      expect(child.endOffset).toBeLessThanOrEqual(parent.endOffset);
    }
  });
});

describe("page-aware chunking (PDF)", () => {
  it("keeps page numbers on every chunk", () => {
    const pages = [
      { pageNumber: 1, text: "Quarterly summary. Revenue grew in every region." },
      { pageNumber: 2, text: "Risks. Currency exposure increased in Q3." },
    ];
    const text = pages.map((p) => p.text).join("\n\n");
    const chunks = chunkDocument({ text, pages }, { strategy: "recursive", maxTokens: 200, overlapTokens: 0 });
    expect(chunks.map((c) => c.pageNumber)).toEqual([1, 2]);
    expect(text.slice(chunks[1]!.startOffset, chunks[1]!.endOffset)).toBe(pages[1]!.text);
  });
});

describe("embedding input", () => {
  it("prefixes the chunk with title and heading path (cheap contextual retrieval)", () => {
    const input = buildEmbeddingInput({
      documentTitle: "Remote Work Policy",
      headingPath: ["Remote Work Policy", "Equipment"],
      content: "A laptop is provided.",
    });
    expect(input).toBe("Remote Work Policy\nRemote Work Policy > Equipment\n\nA laptop is provided.");
  });
});
