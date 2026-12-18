// Must run before any `prismjs/components/prism-*` UMD grammar is imported:
// 1. Exposes Prism on globalThis so Prism language components attach cleanly in ESM bundles.
// 2. Sets `Prism.manual = true` so importing Prism never triggers an automatic whole-page highlight pass.
(globalThis as { Prism?: { manual?: boolean } }).Prism = { manual: true };

import Prism from "prismjs";

Prism.manual = true;
(globalThis as { Prism?: typeof Prism }).Prism = Prism;

export default Prism;
