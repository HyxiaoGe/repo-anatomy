declare module "prismjs" {
  export type Grammar = Record<string, unknown>;

  export interface PrismNamespace {
    manual: boolean;
    languages: Record<string, Grammar | undefined>;
    highlight(text: string, grammar: Grammar, language: string): string;
  }

  const Prism: PrismNamespace;
  export default Prism;
}

declare module "prismjs/components/*" {}
