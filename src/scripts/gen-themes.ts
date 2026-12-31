// Writes src/styles/tokens.css from the typed theme data source.
// Usage: node scripts/gen-themes.ts (Node 24 native TS type stripping)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateTokensCss } from '../src/themes/gen-tokens.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const productRoot = path.resolve(here, '..');
const outFile = path.join(productRoot, 'src/styles/tokens.css');
fs.mkdirSync(path.dirname(outFile), { recursive: true });
const css = generateTokensCss();
fs.writeFileSync(outFile, css, 'utf8');
const blocks = (css.match(/^\[data-theme=/gm) || []).length;
console.log(`tokens.css written (${css.length} bytes, ${blocks} theme/tone blocks): ${outFile}`);
