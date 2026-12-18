import { describe, expect, it } from "vitest";
import { extractCitationMarkers, stripInvalidCitations, validateCitations, type CitableSource } from "@/lib/generation/citations";

const sources: CitableSource[] = [
  {
    ordinal: 1,
    id: "chunk-remote",
    content: "Employees may work remotely up to three days per week. A monthly allowance of EUR 40 covers internet costs.",
  },
  { ordinal: 2, id: "chunk-vpn", content: "Use the VPN on every network that is not the office network." },
];

describe("extractCitationMarkers", () => {
  it("finds [n], [n][m] and [n, m] forms in order of appearance", () => {
    expect(extractCitationMarkers("A [2]. B [1][3]. C [4, 5].")).toEqual([2, 1, 3, 4, 5]);
  });

  it("ignores things that are not citation markers", () => {
    expect(extractCitationMarkers("array[0] and [x] and [ ] and release [2.4]")).toEqual([]);
  });
});

describe("validateCitations", () => {
  it("accepts a grounded, cited answer", () => {
    const r = validateCitations(
      "You can work remotely up to three days per week [1]. Always use the VPN outside the office [2].",
      sources,
    );
    expect(r.valid).toBe(true);
    expect(r.cited).toEqual([1, 2]);
    expect(r.invalid).toEqual([]);
    expect(r.unsupportedSentences).toEqual([]);
  });

  it("flags citations to sources that were never provided (invented sources)", () => {
    const r = validateCitations("Remote work is allowed three days per week [1][7].", sources);
    expect(r.invalid).toEqual([7]);
    expect(r.valid).toBe(false);
  });

  it("flags sentences without any citation", () => {
    const r = validateCitations("Remote work is allowed three days per week [1]. Contractors also get a car.", sources);
    expect(r.uncitedSentences).toEqual(["Contractors also get a car."]);
    expect(r.valid).toBe(false);
  });

  it("flags numbers that do not appear in the cited evidence", () => {
    const r = validateCitations("The internet allowance is EUR 45 per month [1].", sources);
    expect(r.unsupportedSentences).toHaveLength(1);
    expect(r.unsupportedSentences[0]!.missingNumbers).toEqual(["45"]);
    expect(r.valid).toBe(false);
  });

  it("flags a sentence whose words are not supported by the cited chunk", () => {
    const r = validateCitations("Quarterly bonuses are paid in December to every engineer [2].", sources);
    expect(r.unsupportedSentences[0]!.ordinals).toEqual([2]);
  });

  it("treats an explicit abstention as valid without citations", () => {
    for (const text of [
      "I don't have enough information in the authorized sources to answer this question.",
      "Je ne dispose pas d'informations suffisantes dans les sources autorisées pour répondre.",
    ]) {
      const r = validateCitations(text, sources);
      expect(r.isAbstention).toBe(true);
      expect(r.valid).toBe(true);
    }
  });

  it("ignores markdown headings and list bullets when looking for uncited sentences", () => {
    const r = validateCitations("**Summary**\n\n- Remote work: up to three days per week [1].", sources);
    expect(r.uncitedSentences).toEqual([]);
  });
});

describe("stripInvalidCitations", () => {
  it("removes markers that point to unknown sources and keeps valid ones", () => {
    expect(stripInvalidCitations("Allowed [1][9]. Also [9, 2].", [1, 2])).toBe("Allowed [1]. Also [2].");
  });
});
