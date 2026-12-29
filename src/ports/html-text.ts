export type HtmlTextPort = (html: string) => {
  text: string;
  omitted: number;
  stylesIgnored?: boolean;
};
