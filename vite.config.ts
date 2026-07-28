import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * `base` is read from the environment so the same config works everywhere.
 *
 * Locally it stays `/`, which keeps `npm run dev` and `npm run preview` at the
 * server root. GitHub Pages serves a project repo under `/<repo-name>/`, so CI
 * sets BASE_PATH from the repository name — deriving it rather than hard-coding
 * means renaming the repo can't silently break every asset URL.
 */
export default defineConfig({
  base: process.env.BASE_PATH ?? '/',
  plugins: [react()],
  server: { port: 5173 },
});
