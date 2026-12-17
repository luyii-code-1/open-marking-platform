import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import ts from 'typescript'
const source=await readFile(new URL('../src/reviewInteraction.ts',import.meta.url),'utf8')
const {outputText}=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}})
const {focusScoreInput,scorePresets,previousReview,scoreInputError,isExceptionScoreInput,validateSplitScores}=await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
const calls=[]
const input={disabled:false,focus(options){calls.push(['focus',options])},select(){calls.push(['select'])}}
focusScoreInput({querySelector(){return input}})
assert.deepEqual(calls,[['focus',{preventScroll:true}],['select']],'Keyboard returns to the score and selects its old value without scrolling')
input.disabled=true;focusScoreInput({querySelector(){return input}});focusScoreInput(null)
assert.equal(calls.length,2)
assert.deepEqual(scorePresets(2,.5),[0,.5,1,1.5,2])
assert.deepEqual(scorePresets(1,.3),[0,.3,.6,.9,1])
assert.equal(scorePresets(20,.5).length,41,'All 41 score points in 0..20 step 0.5 are rendered without truncation')
assert.deepEqual(scorePresets(20,1,{min:12,max:16}),[12,13,14,15,16])
assert.equal(scorePresets(60,.5,{min:35,max:55}).length,41)
assert.equal(scorePresets(30,.01).length,3001,'The complete range is retained beyond 2000 score cards')
const rows=[{id:'recent'},{id:'middle'},{id:'first'}]
assert.equal(previousReview(rows,'new')?.id,'recent')
assert.equal(previousReview(rows,'recent')?.id,'middle')
assert.equal(previousReview(rows,'middle')?.id,'first')
assert.equal(previousReview(rows,'first'),undefined)
assert.equal(previousReview([],undefined),undefined)
for(const value of ['20','-1','','+','9.999','2e0','3字','.3'])assert.ok(scoreInputError(value,10,.5),value)
for(const value of ['0','0.5','.5','9.50','10'])assert.equal(scoreInputError(value,10,.5),'',value)
assert.equal(scoreInputError('0.29',10,.01),'')
assert.equal(isExceptionScoreInput('-1'), true)
assert.equal(isExceptionScoreInput(' -1 '), true)
assert.equal(isExceptionScoreInput('1'), false)
const spItems = [
  { id: 'sp1', label: '(1)', max_points: 2, step: 0.5 },
  { id: 'sp2', label: '(2)', max_points: 4, step: 0.5 },
  { id: 'sp34', label: '(3)(4)', max_points: 6, step: 1 },
]
const missingOne = validateSplitScores(spItems, { sp1: '2', sp2: '3', sp34: '' })
assert.equal(missingOne.valid, false)
assert.equal(missingOne.exceptionTriggered, false)
const allGood = validateSplitScores(spItems, { sp1: '2', sp2: '3.5', sp34: '5' })
assert.equal(allGood.valid, true)
assert.equal(allGood.total, 10.5)
assert.deepEqual(allGood.numeric, { sp1: 2, sp2: 3.5, sp34: 5 })
const exMiddle = validateSplitScores(spItems, { sp1: '2', sp2: '-1', sp34: '' })
assert.equal(exMiddle.valid, false)
assert.equal(exMiddle.exceptionTriggered, true)
assert.equal(exMiddle.exceptionItemId, 'sp2')
console.log('Review interaction passed: focus/select without scroll, fractional presets, previous review ordering, split scoring points and -1 exception trigger')
