export type HtmlTextPort = (html: string) => {
  text: string;
  merged?: boolean;
  omitted: number;
  stylesIgnored?: boolean;
};
