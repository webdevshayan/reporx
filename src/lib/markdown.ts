/**
 * Minimal markdown renderer (docs/pdf.md §4.1): no dependencies, no eval,
 * no HTML, no links. Supported: `# ## ###` headings, `- ` / `* ` / `1. `
 * lists, `**bold**`, `` `code` ``, blank-line paragraphs. Everything else
 * renders as literal text. Every string node passes control-char stripping
 * before entering the tree. LLM output is untrusted — this parser is the
 * boundary that makes it safe to render.
 */

export type InlineSpan = {
  kind: "text" | "bold" | "code";
  value: string;
};

export type MarkdownNode =
  | { type: "heading"; level: 1 | 2 | 3; spans: InlineSpan[] }
  | { type: "paragraph"; spans: InlineSpan[] }
  | { type: "bullet"; spans: InlineSpan[] }
  | { type: "ordered"; index: number; spans: InlineSpan[] };

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/g;
const MAX_NODES = 200;
const MAX_SPANS_PER_NODE = 60;
const MAX_TEXT_LENGTH = 4000;

function sanitize(value: string): string {
  return value.replace(CONTROL_CHARS, "");
}

/**
 * Parse one line's inline spans. Bold spans cannot nest code and vice versa;
 * unterminated markers render literally. No link syntax is recognized at
 * all — `[x](javascript:…)` stays literal text.
 */
export function parseInline(line: string): InlineSpan[] {
  const spans: InlineSpan[] = [];
  let buffer = "";
  let i = 0;
  let emitted = 0;
  const push = (kind: InlineSpan["kind"]) => {
    if (buffer.length === 0) return;
    if (emitted >= MAX_SPANS_PER_NODE) {
      return;
    }
    spans.push({ kind, value: buffer.slice(0, MAX_TEXT_LENGTH) });
    emitted += 1;
    buffer = "";
  };
  while (i < line.length) {
    if (line.startsWith("**", i)) {
      const end = line.indexOf("**", i + 2);
      if (end !== -1) {
        push("text");
        buffer = sanitize(line.slice(i + 2, end));
        push("bold");
        i = end + 2;
        continue;
      }
    }
    if (line[i] === "`") {
      const end = line.indexOf("`", i + 1);
      if (end !== -1) {
        push("text");
        buffer = sanitize(line.slice(i + 1, end));
        push("code");
        i = end + 1;
        continue;
      }
    }
    buffer += line[i];
    i += 1;
  }
  push("text");
  return spans;
}

export function parseMarkdown(source: string): MarkdownNode[] {
  const nodes: MarkdownNode[] = [];
  const lines = sanitize(source).split("\n");
  let paragraph: string[] = [];
  let orderedIndex = 0;

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    if (nodes.length < MAX_NODES) {
      nodes.push({ type: "paragraph", spans: parseInline(paragraph.join(" ")) });
    }
    paragraph = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();

    if (trimmed === "") {
      flushParagraph();
      orderedIndex = 0;
      continue;
    }

    const heading = /^(#{1,3})\s+(.*)$/.exec(trimmed);
    if (heading) {
      flushParagraph();
      if (nodes.length < MAX_NODES) {
        const level = heading[1]?.length ?? 1;
        nodes.push({
          type: "heading",
          level: (level === 1 ? 1 : level === 2 ? 2 : 3) as 1 | 2 | 3,
          spans: parseInline(heading[2] ?? ""),
        });
      }
      orderedIndex = 0;
      continue;
    }

    const bullet = /^[-*]\s+(.*)$/.exec(trimmed);
    if (bullet) {
      flushParagraph();
      if (nodes.length < MAX_NODES) {
        nodes.push({ type: "bullet", spans: parseInline(bullet[1] ?? "") });
      }
      orderedIndex = 0;
      continue;
    }

    const ordered = /^(\d{1,3})\.\s+(.*)$/.exec(trimmed);
    if (ordered) {
      flushParagraph();
      orderedIndex += 1;
      if (nodes.length < MAX_NODES) {
        nodes.push({ type: "ordered", index: orderedIndex, spans: parseInline(ordered[2] ?? "") });
      }
      continue;
    }

    paragraph.push(trimmed);
  }
  flushParagraph();
  return nodes.slice(0, MAX_NODES);
}

/** Plain-text projection (email preview, tests). Spans concatenated. */
export function markdownToPlainText(nodes: MarkdownNode[]): string {
  const lines: string[] = [];
  for (const node of nodes) {
    const text = node.spans.map((s) => s.value).join("");
    switch (node.type) {
      case "heading":
        lines.push(`${"#".repeat(node.level)} ${text}`);
        break;
      case "bullet":
        lines.push(`- ${text}`);
        break;
      case "ordered":
        lines.push(`${node.index}. ${text}`);
        break;
      case "paragraph":
        lines.push(text);
        break;
    }
  }
  return lines.join("\n").slice(0, MAX_TEXT_LENGTH * 2);
}
