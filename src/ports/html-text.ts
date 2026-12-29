export type HtmlTextPort = (html: string) => {
  text: string;
  scanTexts: Set<string>;
  merged?: boolean;
  omitted: number;
  stylesIgnored?: boolean;
};
