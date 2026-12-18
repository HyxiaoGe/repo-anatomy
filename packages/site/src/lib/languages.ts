// Language dot colors, based on GitHub's linguist colors; the darkest ones are lightened so they
// stay visible on the dark theme.
const LANGUAGE_COLORS: Record<string, string> = {
  Go: "#00add8",
  Rust: "#dea584",
  TypeScript: "#3178c6",
  JavaScript: "#f1e05a",
  Python: "#3572a5",
  C: "#8b9bb4",
  "C++": "#f34b7d",
  "C#": "#3fb950",
  Java: "#b07219",
  Kotlin: "#a97bff",
  Swift: "#f05138",
  Zig: "#ec915c",
  Ruby: "#e0524a",
  PHP: "#7a86b8",
  Shell: "#89e051",
  Lua: "#6c7bd1",
  Elixir: "#a07cc0",
  Dart: "#00b4ab",
  Haskell: "#8f7fd4",
  Scala: "#c22d40",
  OCaml: "#ef7a08",
  Vue: "#41b883",
  Svelte: "#ff3e00",
};

export function languageColor(language: string): string {
  return LANGUAGE_COLORS[language] ?? "#94a3b8";
}
