import assert from 'node:assert/strict';
import { readFile, stat, readdir } from 'node:fs/promises';
import { resolve, dirname, extname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { teacherPages } from '../docs/.vitepress/navigation.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const docs = resolve(root, 'docs'), dist = resolve(root, 'dist');
const sources = ['index.md', ...teacherPages.map(page => page.link.slice(1) + '.md')];
const html = new Map();
for (const source of sources) {
  const name = source.replace(/\.md$/, '.html');
  html.set(source, await readFile(resolve(dist, name), 'utf8'));
}
let links = 0, images = new Set();
for (const source of sources) {
  const content = await readFile(resolve(docs, source), 'utf8');
  for (const match of content.matchAll(/\]\(([^\s)]+)\)/g)) {
    const target = match[1];
    if (/^(?:https?:|mailto:)/.test(target)) continue;
    const [path, hash] = target.split('#');
    if (/^\/(?:img|screenshots)\//.test(path)) {
      assert((await stat(resolve(docs, 'public', path.slice(1)))).isFile(), `${source}: missing asset ${path}`);
      images.add(path);
    } else {
      const destination = path ? relative(docs, resolve(dirname(resolve(docs, source)), path)).replaceAll('\\', '/') : source;
      assert(html.has(destination), `${source}: unknown page ${target}`);
      if (hash) assert(html.get(destination).includes(`id="${decodeURIComponent(hash)}"`), `${source}: missing anchor ${target}`);
    }
    links++;
  }
}
for (const page of teacherPages) assert(html.has(page.link.slice(1) + '.md'), `Missing navigation page ${page.link}`);
const captures = (await readdir(resolve(docs, 'public/screenshots'))).filter(name => name.endsWith('.png'));
assert.equal(captures.length, 10, 'Expected the 10 approved browser captures');
for (const capture of captures) assert(images.has('/screenshots/' + capture), `Unreferenced capture: ${capture}`);
assert((await stat(resolve(dist, '404.html'))).isFile());
assert((await readdir(resolve(dist, 'assets'))).some(name => name.includes('zh')) || html.get('index.md').includes('搜索文档'));
async function checkOutput(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) await checkOutput(path);
    else assert(!['.md', '.map', '.toml', '.py', '.ps1'].includes(extname(path)), `Unexpected source file in deployment: ${path}`);
  }
}
await checkOutput(dist);
console.log(`Checked ${sources.length} pages, ${links} local links, ${images.size} assets, navigation, 404 and deployment contents`);
