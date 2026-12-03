import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const source = await readFile(new URL('../src/homeAiPrompt.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } })
const { buildHomeAiPrompt } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
const task = '查看“期中测试”\n并创建一个新科目'
for (const portal of ['management', 'teaching']) {
  const prompt = buildHomeAiPrompt('https://school.example/', portal, `  ${task}  `)
  const urls = prompt.match(/https:\/\/[^，\s]+/g)
  assert.deepEqual(urls, ['https://school.example/api/v1/assistant-oauth/device-authorization', 'https://school.example/api/v1/assistant-oauth/token'])
  assert.ok(prompt.includes(`client_id=openmarking-assistant&scope=assistant%3A${portal}`))
  assert.ok(prompt.includes('verification_uri_complete') && prompt.includes('urn:ietf:params:oauth:grant-type:device_code'))
  assert.ok(prompt.includes('Authorization: Bearer') && prompt.includes('operations_url'))
  assert.equal(JSON.parse(prompt.split('\n').at(-1).slice('用户请求（JSON 字符串）：'.length)), task)
  assert.ok(!prompt.includes('/assistant-api/') && !prompt.includes('/auth/login'))
}
console.log('Homepage AI prompt passed: scoped OAuth requests, manifest discovery, and exact multiline task')
