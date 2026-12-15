import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'
const source=await readFile(new URL('../src/sheetRegions.ts',import.meta.url),'utf8')
const {outputText}=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}})
const {forbiddenRegion,forbiddenConflict,noteRegion,columnBounds,trimNoteHtml,subjectiveRequiredHeightMm,subjectiveInsetXMm,subjectiveRichTopPadMm}=await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
const template={paper:'A3',sheet_columns:3,questions:[],forbidden_regions:[]}
const col1=columnBounds(template,1,20)
const area=forbiddenRegion(template,1,{x:20,y:120},{x:500,y:500})
// Full-width forbidden regions snap horizontally to the column width
assert.deepEqual(area,{page:1,x:col1.left,y:120,width:col1.width,height:162})
const moved=forbiddenRegion(template,1,{x:20,y:120},{x:30,y:10},area)
assert.equal(moved.y,100);assert.equal(moved.x,col1.left);assert.equal(moved.width,col1.width)
const resized=forbiddenRegion(template,1,{x:0,y:0},{x:200,y:300},area,true)
assert.equal(resized.x,col1.left);assert.equal(resized.width,col1.width);assert.equal(resized.y+resized.height,282)
assert.equal(forbiddenConflict(template,area),'')
assert.ok(forbiddenConflict({...template,forbidden_regions:[area]},area))
assert.equal(forbiddenConflict({...template,forbidden_regions:[area]},area,0),'')
assert.ok(forbiddenConflict({...template,questions:[{regions:[area]}]},area))
assert.ok(forbiddenConflict(template,{...area,width:1}))

// Full-width print notes snap horizontally to the column width and keep auto height (default overlay)
const note=noteRegion(template,1,{x:40,y:130},{x:40,y:130})
assert.equal(note.x,col1.left);assert.equal(note.width,col1.width);assert.equal(note.height,5.5)
const movedNote=noteRegion(template,1,{x:40,y:130},{x:200,y:150},note)
const col2=columnBounds(template,1,200)
assert.equal(movedNote.x,col2.left);assert.equal(movedNote.width,col2.width);assert.equal(movedNote.y,150)

// Default/overlay print notes can cover header/footer and do not block forbidden regions
const overlayNote={...note,y:12}
const movedOverlay=noteRegion(template,1,{x:40,y:12},{x:40,y:8},overlayNote)
assert.equal(movedOverlay.y,8)
assert.equal(forbiddenConflict({...template,print_notes:[{...area,id:'n-ov',html:'<p>置顶</p>'}]},area),'')
assert.ok(forbiddenConflict({...template,print_notes:[{...area,id:'n-blk',html:'<p>占位</p>',overlay:false}]},area))

// Trailing empty paragraphs in subjective content_html are trimmed before height calculation
const trailingBlankHtml='<p data-line-leading="26" style="line-height: 26pt; margin-left: 15.5pt; text-indent: -15.5pt; margin-bottom: 0pt;">1.(1)<span data-answer-line="26" style="width: 26mm;">&nbsp;</span>  (2)<span data-answer-line="26" style="width: 26mm;">&nbsp;</span></p>' + '<p data-line-leading="26" style="line-height: 26pt; margin-bottom: 0pt;"><br></p>'.repeat(5)
assert.equal(trimNoteHtml(trailingBlankHtml).includes('<br>'),false)
assert.equal(trimNoteHtml('<br>'),'')
const richSingleHeight=subjectiveRequiredHeightMm({paper:'A4',sides:1,font_size:9,leading:13}, {number:11,style:'rich',content_html:trailingBlankHtml}, 186)
assert.ok(richSingleHeight>8.5 && richSingleHeight<25, `Expected compact height, got ${richSingleHeight}`)
const blankNoneHeight=subjectiveRequiredHeightMm({paper:'A4',sides:1,font_size:9,leading:13}, {number:56,style:'none',content_html:'<br>'}, 186)
assert.equal(blankNoneHeight,8.5)
assert.equal(subjectiveInsetXMm({}), 3.5)
assert.equal(subjectiveInsetXMm({typography:{subjective_padding_x:5}}), 5)
const topPadBlank=subjectiveRichTopPadMm('<p data-line-leading="30">1.<span data-answer-line="26">&nbsp;</span></p>', 9, 30)
assert.ok(topPadBlank >= 2.8 && topPadBlank <= 7.5, `Expected top pad in [2.8,7.5], got ${topPadBlank}`)
console.log('Full-width forbidden regions and print notes passed: panel bounds, move, resize and overlap handling')
