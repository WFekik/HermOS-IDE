declare module 'react-syntax-highlighter' {
  import * as React from 'react';
  export const Prism: React.ComponentType<any> & { registerLanguage(name: string, lang: unknown): void };
  export const PrismLight: React.ComponentType<any> & { registerLanguage(name: string, lang: unknown): void };
  export const Light: React.ComponentType<any>;
  export default class SyntaxHighlighter extends React.Component<any> {}
}

declare module 'react-syntax-highlighter/dist/esm/styles/prism' {
  export const oneDark: any;
  export const oneLight: any;
  export const vscDarkPlus: any;
  export const vs: any;
}

declare module 'react-syntax-highlighter/dist/esm/languages/prism/*' {
  const lang: unknown;
  export default lang;
}

declare module 'refractor/core' {
  import type { Root } from 'hast';
  export const refractor: {
    highlight(value: string, language: string): Root;
    register(syntax: unknown): void;
  };
}
