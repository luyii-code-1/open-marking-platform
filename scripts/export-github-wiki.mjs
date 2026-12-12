import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { teacherSections } from '../docs/.vitepress/navigation.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const docs = resolve(root, 'docs');
const output = resolve(root, process.argv[2] || 'wiki-dist');
assert(output !== root && !root.startsWith(output + '/'));
const config = await readFile(resolve(docs, '.vitepress/config.mjs'), 'utf8');
assert(!config.includes("text: '打开系统'"), 'Export GitHub Wiki from the sanitized public source');
const pages = new Map([
  ['index.md', 'Home'], ['teacher/login.md', '登录与账号'],
  ['teacher/card-making.md', '教师制卡流程'], ['teacher/card-layout.md', '纸张与版面'],
  ['teacher/card-questions.md', '题目答案与分值'], ['teacher/card-review.md', '检查审核与修订'],
  ['teacher/card-faq.md', '制卡常见问题'], ['teacher/marking.md', '阅卷操作'],
  ['teacher/scores.md', '成绩与讲评']
]);
const base = 'https://github.com/luyii-code-1/open-marking-platform/wiki/';
const raw = 'https://raw.githubusercontent.com/wiki/luyii-code-1/open-marking-platform/assets';
await mkdir(output, { recursive: true });
for (const [source, page] of pages) {
  let text = (await readFile(resolve(docs, source), 'utf8')).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  if (page === 'Home') text = '# 阅卷系统教师使用手册\n\n从制作答题卡开始，完成制卡、阅卷与课堂讲评。实际使用请打开学校提供的阅卷网址。\n' + text;
  text = text.replace(/\]\(([^\s)]+)\)/g, (whole, target) => {
    if (/^\/(?:screenshots|img)\//.test(target)) return `](${raw}${target})`;
    if (/^(?:https?:|mailto:|#)/.test(target)) return whole;
    const [path, anchor] = target.split('#');
    const key = relative(docs, resolve(dirname(resolve(docs, source)), path)).replaceAll('\\', '/');
    assert(pages.has(key), `${source}: unknown destination ${target}`);
    return `](${base}${encodeURIComponent(pages.get(key))}${anchor ? '#' + anchor : ''})`;
  });
  await writeFile(resolve(output, page + '.md'), text.trim() + '\n');
}
let sidebar = `- [使用说明首页](${base}Home)\n`;
for (const section of teacherSections) {
  sidebar += `\n**${section.text}**\n\n`;
  for (const item of section.items) sidebar += `- [${item.text}](${base}${encodeURIComponent(pages.get(item.link.slice(1) + '.md'))})\n`;
}
await writeFile(resolve(output, '_Sidebar.md'), sidebar);
await writeFile(resolve(output, '登录、阅卷与成绩.md'), '# 登录、阅卷与成绩\n\n' + ['登录与账号', '阅卷操作', '成绩与讲评'].map(page => `- [${page}](${base}${encodeURIComponent(page)})`).join('\n') + '\n');
await writeFile(resolve(output, '登录与设备.md'), `# 登录与设备\n\n[阅读登录与设备说明](${base}${encodeURIComponent('登录与账号')})\n`);
await cp(resolve(docs, 'public'), resolve(output, 'assets'), { recursive: true });
console.log('Exported 9 chapters, sidebar, 2 legacy entries and sanitized assets for GitHub Wiki');
