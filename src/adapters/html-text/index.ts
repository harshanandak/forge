import { Parser } from "htmlparser2";
import type { HtmlTextPort } from "../../ports/html-text.ts";

const allowed =
  /^(h[1-6]|p|strong|em|i|b|ul|ol|li|pre|code|html|body|main|article|section|div|span|a|header|footer|blockquote|br|table|caption|thead|tbody|tfoot|tr|th|td)$/;
const block =
  /^(h[1-6]|p|li|pre|ul|ol|main|article|section|div|header|footer|blockquote|br|table|caption|tr)$/;

export const htmlText: HtmlTextPort = (html) => {
  const chunks: string[] = [];
  const stack: { skip: boolean; literal: boolean }[] = [];
  let line = false;
  let space = false;
  let omitted = 0;
  const notices: { stylesIgnored?: boolean } = {};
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
  const parser = new Parser({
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
      const skip =
        !!parent?.skip ||
        !allowed.test(name) ||
        Object.hasOwn(attrs, "hidden") ||
        /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!\s*important\s*)?(?:;|$)/i.test(
          attrs.style ?? "",
        ) ||
        attrs["aria-hidden"]?.trim().toLowerCase() === "true" ||
        Object.hasOwn(attrs, "inert");
      stack.push({
        skip,
        literal: name === "pre" || name === "code" || !!parent?.literal,
      });
      if (skip && !parent?.skip) omitted++;
      if (!skip && (name === "td" || name === "th")) space = true;
      if (!skip && block.test(name)) {
        newline();
        if (name === "li") append("- ");
      }
    },
    onclosetag(name) {
      if (!stack.pop()?.skip && block.test(name)) newline();
    },
    ontext(text) {
      count();
      const frame = stack.at(-1) ?? { skip: false, literal: false };
      if (frame.skip) return;
      const value = frame.literal ? text : text.replace(/[ \t\r\n\f]+/g, " ");
      if (!frame.literal && value.startsWith(" ")) space = true;
      const content = frame.literal ? value : value.replace(/^ | $/g, "");
      if (!content) return;
      append(content);
      space = !frame.literal && value.endsWith(" ");
    },
    oncomment: count,
    onprocessinginstruction: count,
  });
  parser.end(html);
  return {
    text: chunks.join(""),
    omitted,
    ...notices,
  };
};
