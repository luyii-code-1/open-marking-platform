import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const source = await readFile(new URL('../src/homeAiPrompt.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } })
const { buildHomeAiPrompt } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
const credential = { id: 'sample-session', token: 'fixture-token', expires_at: 1800000000, portal: 'management' }
const task = '查看“期中测试”\n并创建一个新科目'
const prompt = buildHomeAiPrompt('https://school.example/', credential, `  ${task}  `)
const endpointLabel = '会话 API：'
const endpointLine = prompt.split('\n').find((line) => line.startsWith(endpointLabel))
assert.ok(endpointLine)
assert.equal(new URL(endpointLine.slice(endpointLabel.length)).href, 'https://school.example/api/v1/assistant-api/sample-session')
assert.ok(prompt.includes('Authorization: Bearer') && prompt.includes('fixture-token'))
assert.ok(prompt.includes('pending_approval') && prompt.includes('approved'))
assert.equal(JSON.parse(prompt.split('\n').at(-1).slice('用户请求（JSON 字符串）：'.length)), task)
assert.ok(!prompt.includes('/auth/login'))
console.log('Homepage AI prompt passed: scoped URL, temporary header, approval, and exact multiline task')
