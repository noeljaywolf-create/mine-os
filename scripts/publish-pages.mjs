#!/usr/bin/env node
/**
 * Safely publish the GitHub Pages build into docs/.
 *
 *   node scripts/publish-pages.mjs [builtDir]   (default: dist-pages)
 *
 * docs/ contains BOTH the published SPA build and the engineering
 * documentation (docs/deployment, docs/operations, ...). A plain
 * `vite build --outDir docs` would empty the directory and destroy the docs,
 * so this copies only build artefacts (index.html, 404.html, .nojekyll,
 * favicon, assets/) over the existing tree, replacing old assets.
 */
import { cpSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const built = process.argv[2] ?? 'dist-pages';
const target = 'docs';

if (!existsSync(join(built, 'index.html'))) {
  console.error(`${built}/index.html not found - run the Pages build first.`);
  process.exit(1);
}

rmSync(join(target, 'assets'), { recursive: true, force: true });
for (const entry of ['index.html', '404.html', '.nojekyll', 'favicon.svg', 'assets']) {
  if (!existsSync(join(built, entry))) continue;
  cpSync(join(built, entry), join(target, entry), { recursive: true });
}
console.log(`Published ${built} -> ${target} (documentation files preserved).`);
