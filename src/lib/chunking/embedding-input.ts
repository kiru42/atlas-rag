/**
 * The text that is actually sent to the embedding model.
 *
 * A chunk such as "A laptop is provided." is ambiguous on its own. Prefixing
 * the document title and heading trail is a cheap form of *contextual
 * retrieval*: the vector now encodes "Remote Work Policy › Equipment" too.
 * The stored chunk content stays unchanged (citations quote the original).
 */
export interface EmbeddingInputParts {
  documentTitle: string;
  headingPath: string[];
  content: string;
}

export function buildEmbeddingInput({ documentTitle, headingPath, content }: EmbeddingInputParts): string {
  const header = [documentTitle.trim(), headingPath.join(" > ")].filter((s) => s.length > 0).join("\n");
  return header.length > 0 ? `${header}\n\n${content}` : content;
}
