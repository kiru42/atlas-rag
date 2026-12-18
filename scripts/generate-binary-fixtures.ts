/**
 * Generates the binary seed fixtures (PDF, DOCX) from code so they are
 * reproducible and reviewable. Figures in the business review are computed
 * from seed/data/financials.csv — the same data the governed SQL tool reads —
 * so the document and the structured source agree.
 *
 *   npm run fixtures:binary
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Document, HeadingLevel, Packer, Paragraph, TextRun } from "docx";
import { PDFDocument, rgb, StandardFonts } from "pdf-lib";

const root = path.resolve(__dirname, "..");
const out = (p: string) => path.join(root, p);
const eur = (n: number) => `EUR ${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

async function loadFinancials() {
  const csv = await readFile(out("seed/data/financials.csv"), "utf8");
  return csv
    .trim()
    .split("\n")
    .slice(1)
    .map((l) => {
      const [quarter, region, country, bu, revenue, income] = l.split(",");
      return { quarter: quarter!, region: region!, country: country!, bu: bu!, revenue: Number(revenue), income: Number(income) };
    });
}

async function businessReviewPdf() {
  const rows = await loadFinancials();
  const sum = (f: (r: (typeof rows)[number]) => boolean, k: "revenue" | "income" = "revenue") =>
    rows.filter(f).reduce((s, r) => s + r[k], 0);
  const euQ3 = sum((r) => r.quarter === "2026-Q3" && r.region === "EU");
  const euQ2 = sum((r) => r.quarter === "2026-Q2" && r.region === "EU");
  const growth = ((euQ3 / euQ2 - 1) * 100).toFixed(1);
  const bus = ["Cloud Platform", "Industrial IoT", "Professional Services"].map((bu) => {
    const rev = sum((r) => r.quarter === "2026-Q3" && r.bu === bu);
    const inc = sum((r) => r.quarter === "2026-Q3" && r.bu === bu, "income");
    return `${bu}: revenue ${eur(rev)}, operating margin ${((inc / rev) * 100).toFixed(1)}%.`;
  });

  const pages: string[][] = [
    [
      "Q3 2026 Business Review",
      "",
      "Summary",
      `European revenue reached ${eur(euQ3)} in the third quarter of 2026,`,
      `up ${growth}% compared with the second quarter (${eur(euQ2)}).`,
      "Germany and France remain the two largest European markets.",
      "",
      "Business units",
      ...bus,
    ],
    [
      "Risks and outlook",
      "",
      "Currency exposure increased because a growing share of APAC revenue",
      "is invoiced in Japanese yen. Treasury hedges 50% of the expected exposure.",
      "",
      "The Industrial IoT unit is affected by longer sales cycles in Germany.",
      "Management expects a stable operating margin in the fourth quarter.",
    ],
  ];

  const pdf = await PDFDocument.create();
  pdf.setTitle("Q3 2026 Business Review");
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  pages.forEach((lines, i) => {
    const page = pdf.addPage([595, 842]);
    // Running header and footer: removed by the extractor's boilerplate filter.
    page.drawText("Contoso - Confidential - Finance", { x: 50, y: 805, size: 9, font, color: rgb(0.4, 0.4, 0.4) });
    page.drawText(`Page ${i + 1} of ${pages.length}`, { x: 50, y: 30, size: 9, font, color: rgb(0.4, 0.4, 0.4) });
    lines.forEach((line, j) => {
      const heading = j === 0 || line === "Summary" || line === "Business units";
      page.drawText(line, { x: 50, y: 760 - j * 20, size: heading ? 14 : 11, font: heading ? bold : font });
    });
  });
  await writeFile(out("seed/documents/contoso/finance/q3-2026-business-review.pdf"), await pdf.save({ useObjectStreams: false }));
  await writeFile(
    out("seed/documents/contoso/finance/q3-2026-business-review.pdf.atlas.json"),
    JSON.stringify({ title: "Q3 2026 Business Review", acl: ["group:finance"], lang: "en", status: "current" }, null, 2) + "\n",
  );
}

async function scannedLikePdf() {
  // A PDF without a text layer: extraction must fail with a clear error.
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  page.drawRectangle({ x: 50, y: 50, width: 495, height: 742, color: rgb(0.9, 0.9, 0.9) });
  await writeFile(out("tests/fixtures/extraction/scanned-no-text.pdf"), await pdf.save({ useObjectStreams: false }));
}

async function onboardingDocx() {
  const doc = new Document({
    creator: "Atlas seed",
    title: "Onboarding Guide",
    sections: [
      {
        children: [
          new Paragraph({ text: "Onboarding Guide", heading: HeadingLevel.HEADING_1 }),
          new Paragraph("Welcome to Contoso. This guide lists what happens during your first week."),
          new Paragraph({ text: "Day one", heading: HeadingLevel.HEADING_2 }),
          new Paragraph(
            "Your manager welcomes you at 9:30 at the reception desk. IT hands over your laptop and your FIDO2 security key.",
          ),
          new Paragraph({ text: "First week", heading: HeadingLevel.HEADING_2 }),
          new Paragraph({
            children: [
              new TextRun("Complete the mandatory security training before Friday. "),
              new TextRun("Book a 30-minute meeting with your onboarding buddy every day."),
            ],
          }),
          new Paragraph({ text: "Useful tools", heading: HeadingLevel.HEADING_2 }),
          new Paragraph(
            "Use Atlas to ask questions about policies and procedures. Use the HR portal for leave requests and the expense tool for travel costs.",
          ),
        ],
      },
    ],
  });
  await writeFile(out("seed/documents/contoso/onboarding/onboarding-guide.docx"), await Packer.toBuffer(doc));
  await writeFile(
    out("seed/documents/contoso/onboarding/onboarding-guide.docx.atlas.json"),
    JSON.stringify({ title: "Onboarding Guide", acl: ["org:all"], lang: "en", status: "current" }, null, 2) + "\n",
  );
}

async function main() {
  const { mkdir } = await import("node:fs/promises");
  for (const d of ["seed/documents/contoso/finance", "seed/documents/contoso/onboarding", "tests/fixtures/extraction"])
    await mkdir(out(d), { recursive: true });
  await businessReviewPdf();
  await scannedLikePdf();
  await onboardingDocx();
  console.log("binary fixtures written");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
