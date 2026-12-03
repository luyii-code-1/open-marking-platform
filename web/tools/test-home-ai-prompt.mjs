import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

async function moduleUrl(file, dependencies = {}) {
  const source = await readFile(new URL('../src/' + file, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  })
  const linked = Object.entries(dependencies).reduce((text, [name, url]) => text.replace(`'${name}'`, JSON.stringify(url)), outputText)
  return `data:text/javascript;base64,${Buffer.from(linked).toString('base64')}`
}

const oauth = await moduleUrl('externalAiOAuth.ts')
const dependencies = { './externalAiOAuth': oauth }
const { buildHomeAiPrompt } = await import(await moduleUrl('homeAiPrompt.ts', dependencies))
const { buildCompatibleAiSessionPrompt, buildPaperAiSessionPrompt, buildDraftEditAiSessionPrompt } =
  await import(await moduleUrl('externalTemplateAiPrompt.ts', dependencies))
const { buildOAuthInstructions, externalOAuthScopes } = await import(oauth)
const task = '查看“期中测试”\n并创建一个新科目'

function assertOAuthPrompt(prompt, scope, resourceId) {
  const urls = prompt.match(/https:\/\/[^，\s]+/g)
  assert.deepEqual(urls, ['https://school.example/api/waf-pow/challenge', 'https://school.example/api/v1/assistant-oauth/device-authorization', 'https://school.example/api/v1/assistant-oauth/token'])
  const form = new URLSearchParams(prompt.split('\n').find(line => line.includes('client_id=openmarking-assistant&scope='))
    .match(/client_id=openmarking-assistant&[^。]+/)[0])
  assert.equal(form.get('scope'), scope)
  assert.equal(form.get('resource_id'), resourceId ?? null)
  assert.ok(prompt.includes('verification_uri_complete') && prompt.includes('urn:ietf:params:oauth:grant-type:device_code'))
  assert.ok(prompt.includes('Authorization: Bearer') && prompt.includes('operations_url'))
  assert.match(prompt, /Argon2id.*大端/)
  assert.match(prompt, /redeem 提交 handoff_id 和 poll_token/)
  assert.match(prompt, /X-OMP-PoW: <pass_token>/)
  assert.doesNotMatch(prompt, /\/assistant-api\/|\/auth\/login|\/compatible-ai\/|fixture-bearer/)
}

for (const portal of ['management', 'teaching']) {
  const prompt = buildHomeAiPrompt('https://school.example/', portal, `  ${task}  `)
  assertOAuthPrompt(prompt, 'assistant:' + portal)
  assert.equal(JSON.parse(prompt.split('\n').at(-1).slice('用户请求（JSON 字符串）：'.length)), task)
}

const origin = 'https://school.example/'
const work = { id: '51d54ae1-683e-46bf-9b66-b89ecb22a0d4', token: 'fixture-bearer' }
const cardPrompts = {
  compatible: value => buildCompatibleAiSessionPrompt(origin, value, 'A3'),
  paper: value => buildPaperAiSessionPrompt(origin, value),
  edit: value => buildDraftEditAiSessionPrompt(origin, value),
}
for (const [mode, build] of Object.entries(cardPrompts)) {
  const scope = 'answer-sheet:' + mode
  assert.ok(externalOAuthScopes[scope].title)
  const prompt = build(work)
  assertOAuthPrompt(prompt, scope, work.id)
  assert.match(prompt, /客观题|主观/)
  const statistical = build({ ...work, statistics: true, candidate_enabled: false })
  assertOAuthPrompt(statistical, scope, work.id)
  assert.doesNotMatch(statistical, /逐空印刷编号|已有答案前/)
}
assert.match(cardPrompts.paper(work), /浙江高考/)
assert.match(cardPrompts.paper(work), /语法填空 56–65/)
assert.match(cardPrompts.compatible(work), /校正后文字应朝上/)
assert.match(cardPrompts.edit(work), /先读取最新草稿和版本/)
assertOAuthPrompt(buildOAuthInstructions(origin, 'school:administration').join('\n'), 'school:administration')
console.log('External AI prompts passed: exact tasks, per-work OAuth scopes, private operation discovery and authoring requirements')
