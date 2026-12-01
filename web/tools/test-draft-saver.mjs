import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import ts from 'typescript'
const source=await readFile(new URL('../src/draftSaver.ts',import.meta.url),'utf8')
const {outputText}=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}})
const {DraftSaver}=await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
let resolve,requests=[]
const saver=new DraftSaver({id:'a',name:'start'},job=>{requests.push(job);return new Promise(r=>resolve=r)},()=>{})
saver.edit({...saver.value,name:'first'})
const pending=saver.flush();assert.equal(saver.flush(),pending)
assert.throws(()=>saver.load({id:'b'}))
saver.edit({...saver.value,name:'second'})
resolve({...requests[0].value,draft_version:1});await new Promise(r=>setTimeout(r,0))
assert.equal(saver.value.name,'second');assert.equal(requests[1].base_version,1)
resolve({...requests[1].value,draft_version:2});await pending
assert.equal(saver.dirty,false);assert.equal(saver.value.name,'second')
let fail=true,jobs=[]
const retry=new DraftSaver({id:'r',name:'draft'},async job=>{jobs.push(job);if(fail)throw new Error('network');return {...job.value,draft_version:jobs.length}},()=>{})
retry.edit({...retry.value,name:'one'});await assert.rejects(retry.flush());assert.equal(retry.dirty,true)
retry.edit({...retry.value,name:'two'});fail=false;await retry.flush()
assert.equal(jobs[0].request_id,jobs[1].request_id);assert.equal(jobs[2].value.name,'two');assert.equal(retry.dirty,false)
const original={id:'shared',name:'original',draft_version:1,questions:[{id:'q1',points:2,answer:[]}]}
const shared=new DraftSaver(original,async job=>({...job.value,draft_version:job.base_version+1}),()=>{})
shared.edit({...original,questions:[{...original.questions[0],points:3}]})
assert.equal(shared.receive({...original,draft_version:2,questions:[{...original.questions[0],answer:['A']}]}),'updated')
assert.deepEqual(shared.value.questions,[{id:'q1',points:3,answer:['A']}]);assert.equal(shared.dirty,true)
await shared.flush();assert.equal(shared.value.draft_version,3)
const version3=shared.value
shared.edit({...version3,name:'my title'})
const remote={...version3,name:'remote title',draft_version:4,questions:[{id:'q1',points:3,answer:['B']}]}
assert.equal(shared.receive(remote),'conflict');assert.equal(shared.value.name,'my title')
assert.equal(shared.receive(remote,'local'),'updated');assert.equal(shared.value.draft_version,4)
assert.deepEqual(shared.value.questions,[{id:'q1',points:3,answer:['B']}]);assert.equal(shared.value.name,'my title')
await shared.flush();assert.equal(shared.value.draft_version,5)

const compare = new DraftSaver(original,async job=>({...job.value,draft_version:job.base_version+1}),()=>{})
compare.edit({...original,name:'本地',questions:[{...original.questions[0],number:7,points:3,answer:['A']}]})
const changed={...original,draft_version:2,name:'服务器',questions:[{...original.questions[0],points:5,answer:['B']}]}
const differences=compare.conflicts(changed)
const set=field=>differences.find(item=>item.path.at(-1)===field)
assert.deepEqual(differences.map(item=>item.path),[['name'],['questions','q1','points'],['questions','q1','answer']])
assert.deepEqual([set('points').local,set('points').server,set('points').questionNumber],[3,5,'7'])
assert.equal(compare.receive(changed,{[set('name').key]:'local'}),'conflict')
assert.equal(compare.value.draft_version,1)
assert.equal(compare.receive(changed,{
  [set('name').key]:'local',[set('points').key]:'server',[set('answer').key]:'local',
}),'updated')
assert.equal(compare.value.name,'本地')
assert.deepEqual(compare.value.questions,[{id:'q1',number:7,points:5,answer:['A']}])

const withOrder={id:'order',draft_version:1,questions:['a','b','c'].map((id,index)=>({id,number:index+1,points:2}))}
const [a,b,c]=withOrder.questions
const order=new DraftSaver(withOrder,async job=>job.value,()=>{})
order.edit({...withOrder,questions:[b,a,c]})
assert.equal(order.receive({...withOrder,draft_version:2,questions:[{...a,points:6},b,{id:'d',number:4,points:2},c]}),'updated')
assert.deepEqual(order.value.questions.map(item=>item.id),['b','a','d','c'])
assert.equal(order.value.questions[1].points,6)

order.load(withOrder);order.edit({...withOrder,questions:[b,a,c]})
const otherOrder={...withOrder,draft_version:2,questions:[a,c,b]}
const [sequence]=order.conflicts(otherOrder)
assert.equal(sequence.kind,'order')
assert.deepEqual([sequence.local,sequence.server],[['2','1','3'],['1','3','2']])
assert.equal(order.receive(otherOrder,{[sequence.key]:'local'}),'updated')
assert.deepEqual(order.value.questions.map(item=>item.id),['b','a','c'])

const fields={id:'fields',draft_version:1,config:{old:true,enabled:true}}
const normalization=new DraftSaver(fields,async job=>job.value,()=>{})
normalization.edit({...fields,background_boxes:{'1':{x:2}}})
assert.equal(normalization.receive({...fields,draft_version:2,config:{enabled:true,old:true},background_boxes:{'2':{x:7}}}),'updated')
assert.deepEqual(normalization.value.background_boxes,{'1':{x:2},'2':{x:7}})
console.log('Draft writer: concurrent edits, serialization, retry identity, conflict review and question order passed')
