/// <reference types="vite/client" />

// The reference above is what declares `*.css`, `*.svg` and the `import.meta.env`
// types. It is also listed in `compilerOptions.types`, because nothing pulls it in
// automatically: `types` otherwise means "@types/*" packages only, and a
// side-effect import of a stylesheet is then an error under TypeScript 7.
//
// Kept as a file rather than only in the config so an editor that loads this
// project without the tsserver setting still resolves the same declarations.
