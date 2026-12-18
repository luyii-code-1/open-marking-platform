import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'
import { indexedDB, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb'

globalThis.indexedDB=indexedDB
globalThis.IDBKeyRange=IDBKeyRange
globalThis.sessionStorage={setItem(){}}
async function sourceUrl(name,replacements={}){
  let source=await readFile(new URL('../src/'+name,import.meta.url),'utf8')
  for(const [from,to] of Object.entries(replacements))source=source.replaceAll(from,to)
  const {outputText}=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}})
  return `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
}
const qnUrl=await sourceUrl('questionNumbers.ts')
const interactionUrl=await sourceUrl('reviewInteraction.ts')
const storeUrl=await sourceUrl('reviewStore.ts',{"'./reviewInteraction'":JSON.stringify(interactionUrl)}),store=await import(storeUrl)
const {syncReviewRecords,reviewTransport}=await import(await sourceUrl('reviewSync.ts',{"'./reviewStore'":JSON.stringify(storeUrl)}))
const owner='teacher-1',question={id:'q1',number:1,type:'subjective',points:10,step:.5},template={id:'t1',name:'题卡',group_id:'g1',revision:1}
const task=id=>({id,question_id:'q1',status:'claimed',score_revision:0})
const mergeUrl=await sourceUrl('mergeQuestions.ts',{"'./questionNumbers'":JSON.stringify(qnUrl)})
const projectsModule=await sourceUrl('reviewProjects.ts',{"'./mergeQuestions'":JSON.stringify(mergeUrl),"'./questionNumbers'":JSON.stringify(qnUrl)})
const {withCachedProjects,projectQuestions,localProjectId}=await import(projectsModule)
const legacy={template,question,status:'draft'}
const archived={template:{...template,id:'t2',project_id:'p2',project_name:'期中',exam_status:'completed'},question,status:'draft'}
const catalog=[{id:'p1',name:'期中',exam_status:'in_progress',subjects:['历史'],template_ids:['t1'],question_count:1}]
const grouped=withCachedProjects(catalog,[legacy,legacy,archived,{...legacy,template:{...template,id:'deleted'},status:'confirmed'}])
assert.deepEqual(grouped.projects.map(p=>[p.id,p.exam_status,p.question_count]),[['p1','in_progress',1],['p2','completed',1]])
const oldCache=withCachedProjects([], [legacy,legacy])
assert.equal(oldCache.projects[0].id,localProjectId)
assert.equal(oldCache.projects[0].question_count,1)
const [onlineRow]=grouped.cached.get('p1').values()
const questions=projectQuestions([{...onlineRow,arbitration_pending:1,ordinary_total:2}],grouped.cached.get('p1'))
assert.equal(questions.length,1)
assert.equal(questions[0].cached,true)
assert.equal(questions[0].ordinary_total,2)
assert.equal(projectQuestions([],grouped.cached.get('p2'))[0].template_id,'t2')
const image=new Blob(['answer-image'],{type:'image/png'})
let offline=false,login=false,mismatch=false,protocol=true,responseLost=false,conflict='',calls=0
const receipts=new Map()
async function transport(path,body){
  if(offline)throw new TypeError('Server unavailable')
  if(login)return {status:401,body:{}}
  if(path==='/auth/me')return {status:200,body:{id:mismatch?'other-teacher':owner}}
  if(path==='/review/offline-capabilities')return {status:protocol?200:404,body:{protocols:protocol?[1]:[]}}
  calls++
  if(conflict)return {status:409,body:{detail:conflict}}
  const row=receipts.get(body.idempotency_key)||{id:path.split('/')[2],status:'completed',score:body.score,score_revision:1,accepted_operation:{id:body.idempotency_key,score:body.score}}
  receipts.set(body.idempotency_key,row)
  if(responseLost){responseLost=false;throw new TypeError('Response lost after server commit')}
  return {status:200,body:row}
}
assert.equal(store.hasUnsentReview(await store.cacheReview(owner,task('one'),template,question,image)),false)
await store.saveReviewDraft(owner,'one',20,'20')
assert.equal((await store.getReview(owner,'one')).draftText,'20')
assert.ok(store.hasUnsentReview(await store.getReview(owner,'one')))
await assert.rejects(store.enqueueReview(owner,'one',20),/满分 10/)
await store.saveReviewDraft(owner,'one',4.5)
await store.settleReviewWrites()
// A new module connection represents reopening after refresh, sharing IndexedDB.
const reopened=await import(storeUrl+'#reopen')
assert.equal((await reopened.getReview(owner,'one')).draft,4.5)
assert.equal(await (await reopened.getReview(owner,'one')).image.text(),'answer-image')
assert.equal((await store.listReviews('other-teacher')).length,0)
const [first,second]=await Promise.all([store.enqueueReview(owner,'one',4.5),reopened.enqueueReview(owner,'one',4.5)])
assert.equal(first.operation.id,second.operation.id,'Two tabs must share one queued operation')
await assert.rejects(store.saveReviewDraft(owner,'one',6))
await store.enqueueReview(owner,'one',4.5)
let uploadClock=1000
const sync=()=>syncReviewRecords(owner,transport,()=>uploadClock)
offline=true;assert.equal((await sync()).state,'offline');assert.equal((await reopened.getReview(owner,'one')).status,'queued')
uploadClock+=store.REVIEW_RETRY_DELAYS[0]
offline=false;responseLost=true
assert.equal((await sync()).sent,0)
assert.equal(receipts.size,1);assert.equal((await store.getReview(owner,'one')).operation.id,first.operation.id)
uploadClock+=store.REVIEW_RETRY_DELAYS[1]
assert.equal((await sync()).sent,1)
assert.equal(receipts.size,1);assert.equal((await store.getReview(owner,'one')).status,'confirmed')
assert.equal(store.hasUnsentReview(await store.getReview(owner,'one')),false)
await store.cacheReview(owner,task('two'),template,question,image);await store.enqueueReview(owner,'two',3)
const before=calls
mismatch=true;assert.equal((await syncReviewRecords(owner,transport)).state,'login');assert.equal(calls,before)
mismatch=false;login=true;assert.equal((await syncReviewRecords(owner,transport)).state,'login');assert.equal(calls,before)
login=false;protocol=false;assert.equal((await syncReviewRecords(owner,transport)).state,'upgrade');assert.equal(calls,before)
protocol=true;conflict='任务已失效，请重新领取'
await syncReviewRecords(owner,transport)
assert.equal((await store.getReview(owner,'two')).status,'conflict')
assert.equal((await store.getReview(owner,'two')).operation.score,3)
const conflictCalls=calls;await syncReviewRecords(owner,transport);assert.equal(calls,conflictCalls,'Conflicts must not retry forever')
conflict=''
await store.cacheReview(owner,task('retry-limit'),template,question,image)
const queued=await store.enqueueReview(owner,'retry-limit',8.5)
await store.cacheReview(owner,task('parallel'),template,question,image)
await store.enqueueReview(owner,'parallel',9)
let attempts=0
const temporary=async(path,body)=>path.includes('/retry-limit/')?(attempts++,{status:503,body:{}}):transport(path,body)
const retryPass=()=>syncReviewRecords(owner,temporary,()=>uploadClock)
assert.equal((await retryPass()).sent,1,'One failing score must not block other papers')
for(const delay of store.REVIEW_RETRY_DELAYS){
  assert.equal((await reopened.getReview(owner,'retry-limit')).status,'queued')
  const prior=attempts;await retryPass();assert.equal(attempts,prior,'No early retry')
  uploadClock+=delay;await retryPass()
}
const exhausted=await reopened.getReview(owner,'retry-limit')
assert.equal(attempts,4);assert.equal(exhausted.status,'failed');assert.equal(exhausted.operation.id,queued.operation.id)
uploadClock+=60000;await retryPass();assert.equal(attempts,4)
await store.retryFailedReview(exhausted);assert.equal((await sync()).sent,1)
assert.equal(await reopened.getReview(owner,'retry-limit').then(r=>r.status),'confirmed')
store.lockReviewUpdate(true);await assert.rejects(store.cacheReview(owner,task('three'),template,question,image));store.lockReviewUpdate(false)
await store.cacheReview(owner,task('three'),template,question,image)
const saving=store.saveReviewDraft(owner,'three',2.5);await store.settleReviewWrites();await saving
assert.equal((await store.getReview(owner,'three')).draft,2.5)

// An open confirmation dialog and a delayed skip both refer to their original view.
const staleConflict=await store.getReview(owner,'two')
assert.equal(await reopened.forgetReview(staleConflict),true)
await reopened.cacheReview(owner,task('two'),template,question,image)
const replacement=await reopened.enqueueReview(owner,'two',8)
assert.equal(await store.forgetReview(staleConflict),false)
assert.equal((await store.getReview(owner,'two')).operation.id,replacement.operation.id)
const beforeReplacement=calls
assert.equal((await sync()).sent,1)
assert.equal((await sync()).sent,0)
assert.equal(calls,beforeReplacement+1)
assert.equal(receipts.get(replacement.operation.id).score,8)
const initialDraft=await store.cacheReview(owner,task('skip'),template,question,image)
const freshDraft=await reopened.saveReviewDraft(owner,'skip',6,'6')
// A timestamp alone cannot distinguish two edits made in the same millisecond.
assert.equal(await store.forgetReview({...initialDraft,updatedAt:freshDraft.updatedAt}),false)
assert.equal((await reopened.getReview(owner,'skip')).draft,6)
assert.equal(await store.forgetReview(freshDraft),true)
assert.equal(await reopened.getReview(owner,'skip'),undefined)

// A business conflict in this tab must not block logout after another tab confirms.
const staleDraft=await store.cacheReview(owner,task('parallel-write'),template,question,image)
const pendingWrite=await reopened.enqueueReview(owner,'parallel-write',5)
await assert.rejects(store.saveReviewDraft(owner,'parallel-write',6),store.ReviewStateError)
assert.equal(await store.forgetReview(staleDraft),false)
await reopened.confirmReview(owner,'parallel-write',pendingWrite.operation.id,{...task('parallel-write'),status:'completed',score:5,score_revision:1})
await store.saveReviewDraft(owner,'three',3)
await store.settleReviewWrites(owner)
await store.settleReviewWrites()

// A real IndexedDB failure still protects an unsaved score until it can be persisted.
const originalPut=IDBObjectStore.prototype.put
try{
  IDBObjectStore.prototype.put=function(){throw new DOMException('Disk full','QuotaExceededError')}
  await assert.rejects(store.saveReviewDraft(owner,'three',4),{name:'QuotaExceededError'})
}finally{IDBObjectStore.prototype.put=originalPut}
assert.equal((await store.getReview(owner,'three')).draft,3)
await store.cacheReview(owner,task('three'),template,question,image)
await assert.rejects(store.settleReviewWrites(owner),{name:'QuotaExceededError'})
await store.settleReviewWrites('other-teacher')
await store.saveReviewDraft(owner,'three',4)
await store.settleReviewWrites(owner)

// A regrade claim refreshes pristine drafts. Edits made against an older score
// retain their original revision so that the server can ask for reconciliation.
const completedTask={...task('regrade'),status:'completed',score_revision:1,score:3}
await store.cacheReview(owner,completedTask,template,question,image)
const newClaim=await reopened.cacheReview(owner,{...completedTask,regrading:true,score_revision:2},template,question,image)
assert.equal(newClaim.task.score_revision,2)
await assert.rejects(store.saveReviewDraft(owner,'regrade',6,'6',1),store.ReviewStateError)
await assert.rejects(store.enqueueReview(owner,'regrade',6,1),store.ReviewStateError)
await reopened.saveReviewDraft(owner,'regrade',8,'8',2)
const edited=await store.cacheReview(owner,{...completedTask,regrading:true,score_revision:3},template,question,image)
assert.equal(edited.draft,8)
assert.equal(edited.task.score_revision,2)
await store.settleReviewWrites(owner)

// The server can commit a score before its HTTP 200 body is interrupted.
// Force tied receipt timestamps so the last confirmed operation survives pruning.
const originalNow=Date.now,receiptTime=originalNow()
Date.now=()=>receiptTime
for(const [stage,mode] of [['me','truncated'],['me','missing'],['offline-capabilities','truncated'],['offline-capabilities','missing'],['score','truncated'],['score','missing'],['score','missing-task']]){
  const id='partial-'+stage+'-'+mode
  await store.cacheReview(owner,task(id),template,question,image)
  const saved=await store.enqueueReview(owner,id,7)
  const beforeReceipts=receipts.size
  let interrupted=true
  const send=reviewTransport('test',()=>true,async(path,init)=>{
    const response=await transport(path,init.body?JSON.parse(init.body):undefined)
    let body=JSON.stringify(response.body)
    if(interrupted&&path.endsWith('/'+stage)){
      interrupted=false
      body=mode==='truncated'?body.slice(0,-1):mode==='missing-task'?JSON.stringify({accepted_operation:response.body.accepted_operation}):'{}'
    }
    return new Response(body,{status:response.status,headers:{'Content-Type':'application/json'}})
  })
  const attempt=()=>syncReviewRecords(owner,send,()=>uploadClock)
  const firstAttempt=await attempt()
  assert.ok(['offline','ready'].includes(firstAttempt.state))
  assert.equal(firstAttempt.sent,0)
  const partial=await reopened.getReview(owner,id)
  assert.equal(partial.status,'queued')
  assert.equal(partial.operation.id,saved.operation.id)
  uploadClock=partial.retryAt
  assert.equal((await attempt()).sent,1)
  assert.equal(receipts.size,beforeReceipts+1)
  assert.equal((await store.getReview(owner,id)).status,'confirmed')
}
Date.now=originalNow
await store.cacheReview(owner,task('different-receipt'),template,question,image)
await store.enqueueReview(owner,'different-receipt',4)
const wrongReceipt=async(path,body)=>path.endsWith('/score')
  ? {status:200,body:{...task('different-receipt'),status:'completed',score:4,score_revision:1,accepted_operation:{id:'other',score:4}}}
  : transport(path,body)
await syncReviewRecords(owner,wrongReceipt)
assert.equal((await store.getReview(owner,'different-receipt')).status,'conflict')

// Check the page-side update handshake without browser/UI automation.
const workerEvents=new EventTarget(),windowEvents=new EventTarget(),replies=[]
let reloaded=0,dirty=false
workerEvents.controller={postMessage(value){replies.push(value)}}
Object.defineProperty(globalThis,'navigator',{configurable:true,value:{serviceWorker:workerEvents}})
globalThis.window=windowEvents
globalThis.document={activeElement:null,querySelector(){return {getAttribute(){return 'test-build'}}}}
windowEvents.location=globalThis.location={hash:'#/dashboard',reload(){reloaded++}}
const navigationUrl='data:text/javascript,export const hasUnsavedChanges=()=>globalThis.testDirty()'
globalThis.testDirty=()=>dirty
const policyUrl=await sourceUrl('updatePolicy.ts'),policy=await import(policyUrl)
let clock=Date.now();const realNow=Date.now;Date.now=()=>clock
await import(await sourceUrl('pwaCoordinator.ts',{
  "'./buildVersion'":JSON.stringify(await sourceUrl('buildVersion.ts')),
  "'./reviewStore'":JSON.stringify(storeUrl),
  "'./useNavigation'":JSON.stringify(navigationUrl),
  "'./updatePolicy'":JSON.stringify(policyUrl),
}))
clock+=16000
const source={postMessage(value){replies.push(value)}}
function message(data){const event=new Event('message');event.data=data;event.source=source;workerEvents.dispatchEvent(event)}
message({type:'CHECK_UPDATE',requestId:'entering'})
windowEvents.location.hash='#/marking/review/t/q'
windowEvents.dispatchEvent(new Event('hashchange'))
assert.ok(replies.some(r=>r.type==='UPDATE_CANCEL'&&r.requestId==='entering'))
for (const hash of ['#/marking/review/t/q','#/exams/p/subjects/s/grades/g/cards/c/answers']) {
  windowEvents.location.hash=hash
  clock+=60000
  message({type:'CHECK_UPDATE',requestId:hash})
  assert.ok(replies.some(r=>r.requestId===hash&&r.ready===false))
  message({type:'UPDATE_COMMIT'})
  workerEvents.dispatchEvent(new Event('controllerchange'))
  assert.equal(reloaded,0)
  assert.equal(store.isReviewUpdateLocked(),false)
}
windowEvents.location.hash='#/dashboard'
dirty=true;message({type:'CHECK_UPDATE',requestId:'dirty'})
await new Promise(resolve=>setTimeout(resolve,10))
assert.equal(store.isReviewUpdateLocked(),false);assert.ok(replies.some(r=>r.requestId==='dirty'&&!r.ready))
message({type:'UPDATE_ABORTED'});assert.equal(store.isReviewUpdateLocked(),false)
dirty=false
document.activeElement={matches(){return true}}
message({type:'CHECK_UPDATE',requestId:'input'});assert.ok(replies.some(r=>r.requestId==='input'&&!r.ready))
document.activeElement=null
const finish=policy.beginMutation('POST')
message({type:'CHECK_UPDATE',requestId:'posting'});assert.ok(replies.some(r=>r.requestId==='posting'&&!r.ready));finish()
message({type:'CHECK_UPDATE',requestId:'resumed'})
await new Promise(resolve=>setTimeout(resolve,10))
windowEvents.dispatchEvent(new Event('pointerdown'))
assert.ok(replies.some(r=>r.type==='UPDATE_CANCEL'&&r.requestId==='resumed'));assert.equal(store.isReviewUpdateLocked(),false)
clock+=16000
const form={isConnected:true},inputEvent=new Event('input')
Object.defineProperty(inputEvent,'target',{value:{closest(){return form}}})
windowEvents.dispatchEvent(inputEvent);clock+=16000
message({type:'CHECK_UPDATE',requestId:'form'});assert.ok(replies.some(r=>r.requestId==='form'&&!r.ready),'Blurred form changes must still defer updates')
form.isConnected=false
const write=store.saveReviewDraft(owner,'three',3.5)
message({type:'CHECK_UPDATE',requestId:'safe'})
await write;await new Promise(resolve=>setTimeout(resolve,10))
assert.ok(replies.some(r=>r.requestId==='safe'&&r.ready));assert.equal((await store.getReview(owner,'three')).draft,3.5)
message({type:'UPDATE_COMMIT'});workerEvents.dispatchEvent(new Event('controllerchange'));assert.equal(reloaded,1)
store.lockReviewUpdate(false)
Date.now=realNow
const sheet={pages:[{blob:new Blob(['full-sheet']),width:840,height:1188,key:'page:hash'}],regions:[{page:0,rect:[40,440,400,120],masks:[[72,456,32,24]]}]}
await store.cacheReview(owner,task('full-sheet'),template,question,new Blob([]),sheet)
const restoredSheet=(await reopened.getReview(owner,'full-sheet')).sheet
assert.equal(await restoredSheet.pages[0].blob.text(),'full-sheet');assert.deepEqual(restoredSheet.regions,sheet.regions)
console.log('Offline grading passed: drafts, stale removals, two-tab writes, storage failure, regrade versions, incomplete responses, idempotency, account isolation, protocol gating, conflicts and page update handshake')
