/**
 * HTML → Markdown-flavoured text.
 *
 * Structure (headings, lists, tables, code) is preserved because the chunker
 * relies on it. Navigation chrome and scripts are dropped. DOCX goes through
 * the same converter after mammoth turns it into semantic HTML.
 */
import * as cheerio from "cheerio";
import type { AnyNode, Element } from "domhandler";

const BLOCK_DROP = "script, style, noscript, nav, footer, header, aside, form, iframe, svg";

function inlineText($: cheerio.CheerioAPI, el: AnyNode): string {
  return $(el).text().replace(/\s+/g, " ").trim();
}

function tableToMarkdown($: cheerio.CheerioAPI, table: Element): string {
  const rows = $(table)
    .find("tr")
    .toArray()
    .map((tr) =>
      $(tr)
        .children("th, td")
        .toArray()
        .map((c) => inlineText($, c).replace(/\|/g, "\\|")),
    )
    .filter((r) => r.length > 0);
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r: string[]) => [...r, ...Array(width - r.length).fill("")];
  const [head, ...body] = rows.map(pad);
  return [
    `| ${head!.join(" | ")} |`,
    `| ${head!.map(() => "---").join(" | ")} |`,
    ...body.map((r) => `| ${r.join(" | ")} |`),
  ].join("\n");
}

function walk($: cheerio.CheerioAPI, nodes: AnyNode[], out: string[], listDepth = 0): void {
  for (const node of nodes) {
    if (node.type === "text") {
      const t = (node as unknown as { data: string }).data.replace(/\s+/g, " ").trim();
      if (t) out.push(t);
      continue;
    }
    if (node.type !== "tag") continue;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (/^h[1-6]$/.test(tag)) {
      out.push(`\n\n${"#".repeat(Number(tag[1]))} ${inlineText($, el)}\n\n`);
    } else if (tag === "p" || tag === "blockquote") {
      const t = inlineText($, el);
      if (t) out.push(`\n\n${tag === "blockquote" ? "> " : ""}${t}\n\n`);
    } else if (tag === "ul" || tag === "ol") {
      out.push("\n");
      $(el)
        .children("li")
        .each((i, li) => {
          const marker = tag === "ol" ? `${i + 1}.` : "-";
          const own = $(li).clone().children("ul, ol").remove().end();
          out.push(`\n${"  ".repeat(listDepth)}${marker} ${inlineText($, own[0]!)}`);
          walk($, $(li).children("ul, ol").toArray(), out, listDepth + 1);
        });
      out.push("\n\n");
    } else if (tag === "pre") {
      out.push(`\n\n\`\`\`\n${$(el).text().replace(/\n+$/, "")}\n\`\`\`\n\n`);
    } else if (tag === "table") {
      out.push(`\n\n${tableToMarkdown($, el)}\n\n`);
    } else if (tag === "br") {
      out.push("\n");
    } else {
      walk($, el.children, out, listDepth);
    }
  }
}

export interface HtmlExtraction {
  text: string;
  title: string | null;
}

export function htmlToMarkdown(html: string): HtmlExtraction {
  const $ = cheerio.load(html);
  const title = $("title").first().text().trim() || $("h1").first().text().trim() || null;
  $(BLOCK_DROP).remove();
  const rootNodes = $("main").length
    ? $("main").contents().toArray()
    : $("body").length
      ? $("body").contents().toArray()
      : $.root().contents().toArray();
  const out: string[] = [];
  walk($, rootNodes, out);
  const text = out
    .join(" ")
    .replace(/[ ]*\n[ ]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text, title };
}
