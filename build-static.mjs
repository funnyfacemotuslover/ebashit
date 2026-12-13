/* Собирает статичную версию сайта в docs/ для GitHub Pages.
 * Отличия от серверной: относительные пути к файлам и прямой адрес потока.
 */
import fs from 'node:fs';
import path from 'node:path';

const SRC = 'public';
const OUT = 'docs';
const STREAM = process.env.STREAM_URL || 'https://stream.zeno.fm/ptkysbgcu3ktv';

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

let html = fs.readFileSync(path.join(SRC, 'index.html'), 'utf8');

const before = html;
html = html
  .replace('href="/styles.css"', 'href="./styles.css"')
  .replace('src="/app.js"', 'src="./app.js"');
if (html === before) throw new Error('не нашёл ссылки на styles.css / app.js в index.html');

const cfg =
  '<script>window.__EBASHIT_STATIC = true; window.__EBASHIT_STREAM = ' +
  JSON.stringify(STREAM) +
  ';</script>';
html = html.replace(
  '<script type="module" src="./app.js"></script>',
  cfg + '\n    <script type="module" src="./app.js"></script>',
);
if (!html.includes('__EBASHIT_STATIC')) throw new Error('не вставил конфиг статики');

fs.writeFileSync(path.join(OUT, 'index.html'), html, 'utf8');
for (const f of ['styles.css', 'app.js']) {
  fs.copyFileSync(path.join(SRC, f), path.join(OUT, f));
}
fs.writeFileSync(path.join(OUT, '.nojekyll'), '', 'utf8');

const size = fs
  .readdirSync(OUT)
  .map((f) => `${f}: ${(fs.statSync(path.join(OUT, f)).size / 1024).toFixed(1)} KB`)
  .join('\n');
console.log(`готово: ${OUT}/\n${size}\nпоток: ${STREAM}`);
