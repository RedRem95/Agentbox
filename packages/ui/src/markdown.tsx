import type { ReactNode } from "react";

// ---------------------------------------------------------------- Markdown

export type MarkdownOptions = {
  /** Resolves a [[wiki link]] to a note path; without it wiki links and #tags stay plain text. */
  onLink?: (target: string) => string | null;
  onOpen?: (path: string) => void;
  /** Keep single line breaks inside a paragraph (chat); notes join them like Obsidian does. */
  breaks?: boolean;
};

const LIST = /^\s*([-*+]|\d+[.)])\s+/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const BLOCK_START = /^(#{1,6}\s|```|>|\s*([-*+]|\d+[.)])\s)/;

/**
 * Markdown rendered without any HTML from the text: headings, lists, quotes, code, rules, tables,
 * emphasis, links (http(s) only, bare URLs too) and, for notes, [[wiki links]] and #tags.
 * Frontmatter is hidden.
 */
export function Markdown({
  text,
  onLink,
  onOpen,
  breaks = false,
}: { text: string } & MarkdownOptions) {
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const lines = body.split(/\r?\n/);
  const out: ReactNode[] = [];
  let i = 0;
  const inline = (t: string) => renderInline(t, { onLink, onOpen });
  while (i < lines.length) {
    const line = lines[i] as string;
    if (/^\s*```/.test(line)) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i] as string))
        code.push(lines[i++] as string);
      i++;
      out.push(
        <pre key={out.length} className="pre">
          {code.join("\n")}
        </pre>,
      );
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const level = Math.min((h[1] as string).length + 1, 6);
      const Tag = `h${level}` as "h2";
      out.push(
        <Tag key={out.length} className="note-h">
          {inline(h[2] as string)}
        </Tag>,
      );
      i++;
      continue;
    }
    if (/^(\s*[-*_]){3,}\s*$/.test(line)) {
      out.push(<hr key={out.length} />);
      i++;
      continue;
    }
    if (TABLE_ROW.test(line) && TABLE_RULE.test((lines[i + 1] as string | undefined) ?? "")) {
      const head = cells(line);
      const align = cells(lines[i + 1] as string).map((c) =>
        c.endsWith(":") ? (c.startsWith(":") ? "center" : "right") : undefined,
      );
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && TABLE_ROW.test(lines[i] as string))
        rows.push(cells(lines[i++] as string));
      out.push(
        <div key={out.length} className="md-table">
          <table>
            <thead>
              <tr>
                {head.map((c, k) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: static text
                  <th key={k} style={{ textAlign: align[k] }}>
                    {inline(c)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, j) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: static text
                <tr key={j}>
                  {head.map((_, k) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: static text
                    <td key={k} style={{ textAlign: align[k] }}>
                      {inline(r[k] ?? "")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    if (/^>\s?/.test(line)) {
      const q: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i] as string))
        q.push((lines[i++] as string).replace(/^>\s?/, ""));
      out.push(<blockquote key={out.length}>{inline(q.join(breaks ? "\n" : " "))}</blockquote>);
      continue;
    }
    const list = LIST.exec(line);
    if (list) {
      const ordered = /\d/.test(list[1] as string);
      const start = ordered ? Number.parseInt(list[1] as string, 10) : undefined;
      const items: string[] = [];
      while (i < lines.length && LIST.test(lines[i] as string)) {
        items.push((lines[i++] as string).replace(LIST, ""));
      }
      const L = ordered ? "ol" : "ul";
      out.push(
        <L key={out.length} start={start !== 1 ? start : undefined}>
          {items.map((it, k) => {
            const task = /^\[( |x)\]\s+(.*)$/i.exec(it);
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: static text
              <li key={k}>
                {task ? (
                  <>
                    <span aria-hidden="true">{task[1] === " " ? "☐ " : "☑ "}</span>
                    {inline(task[2] as string)}
                  </>
                ) : (
                  inline(it)
                )}
              </li>
            );
          })}
        </L>,
      );
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      (lines[i] as string).trim() &&
      !BLOCK_START.test(lines[i] as string) &&
      !(
        TABLE_ROW.test(lines[i] as string) &&
        TABLE_RULE.test((lines[i + 1] as string | undefined) ?? "")
      )
    ) {
      para.push(lines[i++] as string);
    }
    out.push(<p key={out.length}>{inline(para.join(breaks ? "\n" : " "))}</p>);
  }
  return <>{out}</>;
}

function cells(row: string): string[] {
  return row
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, "|"));
}

const INLINE =
  /(`[^`]+`)|(\[\[[^\]\n]+\]\])|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*|(?<![\p{L}\p{N}_])_[^_\n]+_(?![\p{L}\p{N}_]))|(!?\[[^\]\n]+\]\(https?:\/\/[^)\s]+\))|((?:^|(?<=\s))#[\p{L}\p{N}_/-]+)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/gu;

function renderInline(text: string, { onLink, onOpen }: MarkdownOptions): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    const at = m.index ?? 0;
    const t = m[0];
    const key = `${at}`;
    const notes = onLink !== undefined;
    // Wiki links and tags only mean something in a vault; elsewhere they stay text.
    if ((m[2] || m[6]) && !notes) continue;
    if (at > last) out.push(text.slice(last, at));
    if (m[1]) out.push(<code key={key}>{t.slice(1, -1)}</code>);
    else if (m[2]) {
      const inner = t.slice(2, -2);
      const [target = "", alias] = inner.split("|");
      const name = target.split("#")[0]?.trim() ?? "";
      const path = onLink?.(name) ?? null;
      out.push(
        path ? (
          <button key={key} type="button" className="link wikilink" onClick={() => onOpen?.(path)}>
            {alias ?? target}
          </button>
        ) : (
          <span key={key} className="wikilink wikilink-missing" title="No such note yet">
            {alias ?? target}
          </span>
        ),
      );
    } else if (m[3]) out.push(<strong key={key}>{t.slice(2, -2)}</strong>);
    else if (m[4]) out.push(<em key={key}>{t.slice(1, -1)}</em>);
    else if (m[5]) {
      // Images are shown as links: the page only loads its own images, and a remote image would
      // tell its host who is reading.
      const mm = /^(!?)\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(t);
      out.push(
        <a key={key} href={mm?.[3]} target="_blank" rel="noreferrer noopener" className="link">
          {mm?.[1] ? `🖼 ${mm?.[2]}` : mm?.[2]}
        </a>,
      );
    } else if (m[6])
      out.push(
        <span key={key} className="chip chip-sm">
          {t}
        </span>,
      );
    else if (m[7])
      out.push(
        <a key={key} href={t} target="_blank" rel="noreferrer noopener" className="link">
          {t}
        </a>,
      );
    last = at + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
