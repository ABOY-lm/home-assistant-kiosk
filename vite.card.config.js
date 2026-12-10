import { defineConfig } from 'vite';

// Library build for the Lovelace custom element. The stage styles are inlined
// in the shadow root by src/lyrics/card-stage.js (tokens.css + lyrics.css,
// scoped to :host), so no CSS asset is emitted.
// Keep the default `vite build` (index.html and lyrics.html) untouched.
export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    cssCodeSplit: false,
    sourcemap: false,
    lib: {
      entry: 'src/lyrics/card.js',
      name: 'LyricsStageCard',
      formats: ['iife'],
      fileName: () => 'lyrics-stage-card.js',
    },
  },
});
