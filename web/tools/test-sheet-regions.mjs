import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'
const sanitizeSource=await readFile(new URL('../src/sanitizeRichHtml.ts',import.meta.url),'utf8')
const sanitizeOut=ts.transpileModule(sanitizeSource,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}}).outputText
const sanitizeUrl=`data:text/javascript;base64,${Buffer.from(sanitizeOut).toString('base64')}`
const source=await readFile(new URL('../src/sheetRegions.ts',import.meta.url),'utf8')
const {outputText}=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}})
const patched=outputText.replace("'./sanitizeRichHtml'",JSON.stringify(sanitizeUrl))
const {forbiddenRegion,forbiddenConflict,noteRegion,columnBounds,trimNoteHtml,subjectiveRequiredHeightMm,subjectiveInsetXMm,subjectiveRichTopPadMm,computeAutoForbiddenRegions,syncAutoForbiddenRegions,moveLinkedSplitRegions,createFreshSubjectiveRegion,resolveRegionConfig,syncSubjectiveQuestionHeights}=await import(`data:text/javascript;base64,${Buffer.from(patched).toString('base64')}`)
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

// Auto forbidden regions (> 4 lines / > 34mm) toggle preserves manual regions
const a4Tpl = {
  paper: 'A4',
  sides: 2,
  layout_version: 3,
  auto_forbidden_regions: true,
  questions: [{ id: 'q1', number: 17, type: 'subjective', regions: [{ page: 1, x: 12, y: 100, width: 186, height: 100 }] }],
  forbidden_regions: [{ page: 2, x: 12, y: 35, width: 186, height: 15 }],
}
const autoRegs = computeAutoForbiddenRegions(a4Tpl)
assert.ok(autoRegs.some(r => r.page === 1 && r.auto && r.y > 200), 'Gap > 34mm on page 1 gets auto forbidden region')
assert.ok(autoRegs.some(r => r.page === 2 && r.auto && r.y > 50), 'Gap > 34mm on page 2 gets auto forbidden region')
const syncedOn = syncAutoForbiddenRegions(a4Tpl)
assert.ok(syncedOn.some(r => !r.auto && r.page === 2 && r.height === 15), 'Manual forbidden region is kept')
assert.ok(syncedOn.some(r => r.auto), 'Auto forbidden regions added when enabled')
const syncedOff = syncAutoForbiddenRegions({ ...a4Tpl, auto_forbidden_regions: false, forbidden_regions: syncedOn })
assert.equal(syncedOff.length, 1)
assert.equal(syncedOff[0].auto, undefined)

// Auto-split linked drag preserves total height across segments when dragging either side
const splitTpl = {
  paper: 'A4',
  sides: 2,
  layout_version: 3,
  auto_split_across_pages: true,
  questions: [{
    id: 'q17',
    number: 17,
    type: 'subjective',
    style: 'line',
    line_fill: true,
    line_spacing: 8.5,
    regions: [
      { page: 1, x: 12, y: 200, width: 186, height: 82, auto_split: true, total_height: 120 },
      { page: 2, x: 12, y: 35, width: 186, height: 38, auto_split: true, total_height: 120 },
    ],
  }],
  forbidden_regions: [],
}
const q17 = splitTpl.questions[0]
// Dragging continuation down by 10mm moves first segment down by 10mm (shrinking seg0 to 72, growing seg1 to 48, total still 120)
const draggedCont = moveLinkedSplitRegions(splitTpl, q17, 1, { ...q17.regions[1], y: 45 }, false)
assert.equal(draggedCont.length, 2)
assert.equal(Math.round((draggedCont[0].height + draggedCont[1].height) * 100) / 100, 120)
assert.equal(draggedCont[0].y, 210)
assert.equal(draggedCont[1].height, 48)
// Dragging first segment high enough merges back into single region seamlessly
const mergedBack = moveLinkedSplitRegions(splitTpl, q17, 0, { ...q17.regions[0], y: 120 }, false)
assert.equal(mergedBack.length, 1)
assert.equal(mergedBack[0].height, 120)
assert.equal(mergedBack[0].auto_split, undefined)

// Independent subjective region config & fresh creation (never copies previous region format/content)
const fresh = createFreshSubjectiveRegion({ page: 1, x: 12, y: 120, width: 186, height: 30, style: 'grid', content_html: '<p>old</p>', note: 'old note', show_number: true, image_asset_id: 'img-1' })
assert.equal(fresh.style, 'line')
assert.equal(fresh.line_fill, true)
assert.equal(fresh.line_spacing, 8.5)
assert.equal(fresh.show_number, false)
assert.equal(fresh.note, '')
assert.equal(fresh.content_html, '')
assert.equal(fresh.image_asset_id, undefined)

const multiRegionQ = {
  id: 'q18',
  number: 18,
  type: 'subjective',
  style: 'rich',
  show_number: true,
  note: '满分14分',
  content_html: '<p>第一区题干</p>',
  image_asset_id: 'asset-1',
  regions: [
    { page: 1, x: 12, y: 100, width: 186, height: 40, style: 'rich', line_fill: false, show_number: true, note: '满分14分', content_html: '<p>第一区题干</p>', image_asset_id: 'asset-1' },
    createFreshSubjectiveRegion({ page: 1, x: 12, y: 145, width: 186, height: 30 }),
  ],
}
const cfg0 = resolveRegionConfig(multiRegionQ, multiRegionQ.regions[0], 0)
const cfg1 = resolveRegionConfig(multiRegionQ, multiRegionQ.regions[1], 1)
assert.equal(cfg0.style, 'rich')
assert.equal(cfg0.content_html, '<p>第一区题干</p>')
assert.equal(cfg0.image_asset_id, 'asset-1')
assert.equal(cfg1.style, 'line')
assert.equal(cfg1.line_fill, true)
assert.equal(cfg1.content_html, '')
assert.equal(cfg1.note, '')
assert.equal(cfg1.show_number, false)
assert.equal(cfg1.image_asset_id, undefined)

const syncedMulti = syncSubjectiveQuestionHeights({ paper: 'A4', sides: 1, font_size: 8, leading: 24, questions: [multiRegionQ] }, new Set(['q18']))
assert.notEqual(syncedMulti.questions[0].regions[0].height, syncedMulti.questions[0].regions[1].height)

console.log('Full-width forbidden regions, independent subjective regions, and linked split drag passed')
