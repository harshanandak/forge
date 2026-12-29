import { Parser } from "htmlparser2";
import type { HtmlTextPort } from "../../ports/html-text.ts";

const silent =
  /^(head|title|base|meta|link|script|noscript|style|template|colgroup|col)$/;
const replaced =
  /^(form|input|select|option|optgroup|textarea|button|fieldset|legend|datalist|img|picture|source|audio|video|track|iframe|frame|frameset|object|embed|canvas|svg|math|map|area|param|portal|noembed|noframes)$/;
const struck = /^(del|s|strike)$/;
const block =
  /^(h[1-6]|p|li|pre|ul|ol|main|article|section|div|header|footer|blockquote|br|table|caption|tr|details|summary|dl|dt|dd|figure|figcaption|aside|nav|address|hgroup|search|menu|center|hr)$/;

export const htmlText: HtmlTextPort = (html) => {
  const decoded: string[] = [];
  const retained: string[] = [];
  const chunks: string[] = [];
  const stack: {
    skip: boolean;
    deleted: boolean;
    literal: boolean;
    start: number;
  }[] = [];
  let line = false;
  let space = false;
  let omitted = 0;
  const notices: { stylesIgnored?: boolean; merged?: boolean } = {};
  let nodes = 0;
  function count() {
    if (++nodes > 8192) throw new RangeError("HTML node limit");
  }
  function newline() {
    space = false;
    line = true;
  }
  function append(content: string) {
    const last = chunks.at(-1);
    if (last && line && !last.endsWith("\n")) chunks.push("\n");
    else if (last && !line && space && !/[ \n]$/.test(last)) chunks.push(" ");
    chunks.push(content);
    line = false;
    space = false;
  }
  new Parser({
    onattribute: count,
    onopentag(name, attrs) {
      count();
      if (stack.length >= 64) throw new RangeError("HTML depth limit");
      if (
        Object.hasOwn(attrs, "style") ||
        name === "style" ||
        (name === "link" &&
          attrs.rel?.toLowerCase().split(/\s+/).includes("stylesheet"))
      )
        notices.stylesIgnored = true;
      const parent = stack.at(-1);
      const cell = name === "td" || name === "th";
      if (cell && (Number(attrs.colspan) > 1 || Number(attrs.rowspan) > 1))
        notices.merged = true;
      const hiding =
        /(?:^|;)\s*(display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!\s*important\s*)?(?:;|$)/i.exec(
          attrs.style ?? "",
        );
      const hidden = Object.hasOwn(attrs, "hidden") || !!hiding;
      const hiddenCell = cell && /^visibility/i.test(hiding?.[1] ?? "");
      const marker =
        replaced.test(name) || (name === "bdo" && Object.hasOwn(attrs, "dir"));
      const skip = !!parent?.skip || hidden || marker || silent.test(name);
      if (!parent?.skip && cell) space = true;
      if (skip && !parent?.skip) {
        omitted++;
        if ((!hidden && marker) || hiddenCell) append("[left out]");
      }
      stack.push({
        deleted: !!parent?.deleted || struck.test(name),
        start: chunks.length,
        skip,
        literal: name === "pre" || name === "code" || !!parent?.literal,
      });
      if (!skip && struck.test(name)) append("[deleted: ");
      if (!skip && block.test(name)) {
        newline();
        if (name === "li") append("- ");
      }
    },
    onclosetag(name) {
      const frame = stack.pop();
      if (!frame || frame.skip) return;
      if (struck.test(name)) append("]");
      if ((name === "td" || name === "th") && chunks.length === frame.start)
        append("[empty]");
      if (block.test(name)) newline();
    },
    ontext(text) {
      count();
      const { deleted, skip, literal } = stack.at(-1) ?? {};
      decoded.push(text);
      if (!deleted) retained.push(text);
      if (skip) return;
      const value = literal ? text : text.replace(/[ \t\r\n\f]+/g, " ");
      if (!literal && value.startsWith(" ")) space = true;
      const content = literal ? value : value.replace(/^ | $/g, "");
      if (!content) return;
      append(content);
      space = !literal && value.endsWith(" ");
    },
    oncomment: count,
    onprocessinginstruction: count,
  }).end(html);
  const text = chunks.join("");
  return {
    text,
    omitted,
    ...notices,
    scanTexts: new Set([html, decoded.join(""), retained.join(""), text]),
  };
};
