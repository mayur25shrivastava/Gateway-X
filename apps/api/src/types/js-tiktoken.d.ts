// js-tiktoken ships types for its rank files, but they sit behind package.json "exports" subpaths,
// which TypeScript's "node" module resolution (used by this repo's CommonJS build) cannot see.
declare module 'js-tiktoken/ranks/o200k_base' {
  import type { TiktokenBPE } from 'js-tiktoken/lite';
  const ranks: TiktokenBPE;
  export default ranks;
}
