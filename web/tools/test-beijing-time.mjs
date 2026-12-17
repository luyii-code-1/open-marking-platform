import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import ts from 'typescript'

const source = await readFile(new URL('../src/beijingTime.ts', import.meta.url), 'utf8')
const output = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText
const url = 'data:text/javascript;base64,' + Buffer.from(output).toString('base64')
const check = `
import assert from 'node:assert/strict';
const {asInstant,bjtDateTime,bjtDate,bjtTime,bjtIso,bjtFormatter}=await import(${JSON.stringify(url)});
const ms=Date.parse('2026-12-17T16:00:00Z');
const expected='2026/12/18 00:00:00';
for (const input of [ms/1000, String(ms/1000), ms, new Date(ms), '2026-12-17 16:00:00','2026-12-17T16:00:00','2026-12-17T16:00:00Z','2026-12-18T00:00:00+08:00']) assert.equal(bjtDateTime(input),expected);
assert.equal(bjtDateTime(ms,{},'milliseconds'),expected);
assert.equal(bjtDate(ms),'2026/12/18');
assert.equal(bjtTime(ms),'00:00:00');
assert.equal(bjtTime(ms,{hour:'2-digit',minute:'2-digit'}),'00:00');
assert.equal(bjtIso(ms),'2026-12-18T00:00:00.000+08:00');
assert.equal(Date.parse(bjtIso(ms)),ms);
assert.equal(bjtIso(0),'1970-01-01T08:00:00.000+08:00');
assert.equal(bjtDateTime(null),'—');assert.equal(asInstant('bad'),null);
assert.equal(bjtDate('2024-02-29T20:00:00Z'),'2024/03/01');
assert.equal(bjtDateTime(ms,{dateStyle:'short'}),'2026/12/18');
assert.equal(bjtFormatter({timeZone:'UTC'}).resolvedOptions().timeZone,'Asia/Shanghai');
`
for (const zone of ['UTC','America/Los_Angeles','Asia/Tokyo']) {
  const result=spawnSync(process.execPath,['--input-type=module','-e',check],{env:{...process.env,TZ:zone},encoding:'utf8'})
  assert.equal(result.status,0,zone+': '+result.stderr)
}
// Guard display sites against silently reverting to the operating-system timezone.
async function inspect(dir) {
  for (const entry of await readdir(dir,{withFileTypes:true})) {
    const file=new URL(entry.name+(entry.isDirectory()?'/':''),dir)
    if (entry.isDirectory()) {await inspect(file);continue}
    if (!/\.tsx?$/.test(entry.name)||entry.name==='beijingTime.ts')continue
    const text=await readFile(file,'utf8')
    const ast=ts.createSourceFile(entry.name,text,ts.ScriptTarget.Latest,true,entry.name.endsWith('.tsx')?ts.ScriptKind.TSX:ts.ScriptKind.TS)
    function visit(node) {
      if (ts.isNewExpression(node)&&node.expression.getText(ast)==='Intl.DateTimeFormat') assert.fail(entry.name+': use bjtFormatter')
      if (ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)&&ts.isNewExpression(node.expression.expression)&&node.expression.expression.expression.getText(ast)==='Date') {
        assert.ok(!['toLocaleString','toLocaleDateString','toLocaleTimeString'].includes(node.expression.name.text),entry.name+': use a BJT display helper')
      }
      ts.forEachChild(node,visit)
    }
    visit(ast)
  }
}
await inspect(new URL('../src/',import.meta.url))
console.log('BJT time passed: UTC/Los Angeles/Tokyo, midnight, offsets, legacy UTC, seconds/milliseconds, leap day and display-site guard')
