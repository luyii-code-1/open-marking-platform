import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const source = await readFile(new URL('../src/examNavigation.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } })
const { matchesProjectArchive, projectArchiveFilters, apiDocsLoginPath, examProgressPath, examPath, examResultsPath, exceptionsPath, markingPath, objectiveReviewPath, paperWorkbenchPath, scannerPath, readLocation, resolveExam, defaultGroup, defaultTemplateVersion, scopedRecord, groupOptions, cardScopeLabel, rememberExamContext, readExamContext, setExamContextOwner } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
assert.deepEqual(readLocation(paperWorkbenchPath()), { page: 'paper-workbench', workbench: { view: 'pending' } })
assert.deepEqual(
  readLocation(paperWorkbenchPath({ projectId: 'p1', groupId: 'g1', submissionId: 's-1', view: 'admitted', returnHash: '#/exceptions' })),
  { page: 'paper-workbench', projectId: 'p1', groupId: 'g1', submissionId: 's-1', workbench: { view: 'admitted', returnHash: '#/exceptions' } },
)
assert.equal(readLocation('#/paper-workbench?return=https://evil.example').workbench?.returnHash, undefined)
assert.deepEqual(readLocation(paperWorkbenchPath({ projectId: 'p1', groupId: 'g1', pageId: 'page-1', batchId: 'batch-1', view: 'all' })),
  { page: 'paper-workbench', projectId: 'p1', groupId: 'g1', workbench: { pageId: 'page-1', batchId: 'batch-1', view: 'all' } })
assert.deepEqual(readLocation(examResultsPath('exam-1')), { page: 'results', resultProjectId: 'exam-1' })
assert.deepEqual(readLocation(examResultsPath()), { page: 'results' })
assert.deepEqual(readLocation('#/teacher-templates/card-1'), { page: 'teacher-templates', templateId: 'card-1' })
assert.deepEqual(readLocation('#/teacher-templates?open=card-1'), readLocation('#/teacher-templates/card-1'))
assert.deepEqual(readLocation('#/account/password'), { page: 'account', section: 'password' })
assert.deepEqual(readLocation('#/account/passkeys'), { page: 'account', section: 'passkeys' })
const projects = [{ id: 'p1', name: '期中' }, { id: 'p2', name: '期末' }]
const subjects = [{ id: 's1', name: '数学', project_id: 'p1', group_mode: 'custom' }, { id: 's2', name: '数学', project_id: 'p2', group_mode: 'default' }]
const groups = [{ id: 'g1', name: '一中', subject_id: 's1' }, { id: 'g2', name: 'Default', is_default: true, subject_id: 's2' }]

const currentDraft = { id: 'recent-draft', status: 'draft' }
const priorDraft = { id: 'older-draft', status: 'draft' }
const publishedVersion = { id: 'published', status: 'published' }
const supersededVersion = { id: 'historical', status: 'superseded' }
const versions = [currentDraft, priorDraft, supersededVersion, publishedVersion]
assert.equal(defaultTemplateVersion(versions, 'published'), publishedVersion)
assert.equal(defaultTemplateVersion(versions, 'deleted'), currentDraft)
assert.equal(defaultTemplateVersion([supersededVersion]), undefined)

assert.equal(cardScopeLabel(groups[0], subjects, projects), '期中 / 数学 / 待设置年级 / 一中')
assert.equal(cardScopeLabel(groups[1], subjects, projects), '期末 / 数学 / 待设置年级 / 数学题卡')
assert.equal(cardScopeLabel(undefined, subjects, projects), '—')
const memoryStore = () => {
  const map = new Map()
  return { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k) }
}
globalThis.sessionStorage = memoryStore()
globalThis.localStorage = memoryStore()
setExamContextOwner('u1')
rememberExamContext({ projectId: 'p1', groupId: 'g1' })
setExamContextOwner('u1')
assert.deepEqual(readExamContext(), { projectId: 'p1', groupId: 'g1' })
rememberExamContext({ projectId: 'p2' })
assert.deepEqual(readExamContext(), { projectId: 'p2', groupId: '' })
rememberExamContext({ groupId: 'g2' })
assert.deepEqual(readExamContext(), { projectId: 'p2', groupId: 'g2' })
setExamContextOwner('u2')
assert.deepEqual(readExamContext(), { projectId: '', groupId: '' })
const correctionScope={projectId:'p1',subjectId:'s1',groupId:'g1',section:'scans',scanTab:'correct'}
const targetA={pageId:'page / 1',batchId:'b1'},targetB={submissionId:'other'}
const linkA=examPath({...correctionScope,correction:targetA})
const linkB=examPath({...correctionScope,correction:targetB})
assert.deepEqual(readLocation(linkB).correction,targetB)
assert.deepEqual(readLocation(linkA).correction,targetA)
assert.deepEqual(readLocation(linkA).correction,targetA,'Reload and two tabs must identify the same record')
assert.equal(readLocation(examPath({...correctionScope,section:'results',correction:targetA})).correction,undefined)

// A copied deep link retains context and the active task after a reload/back navigation.
for (const section of ['overview', 'template', 'roster', 'scans', 'marking', 'exceptions', 'results']) {
  const value = { projectId: 'p1', subjectId: 's1', groupId: 'g1', section }
  assert.deepEqual(readLocation(examPath(value)), { page: 'exams', ...value })
}
assert.deepEqual(readLocation(examPath({ projectId: 'p2', section: 'archives' })), { page: 'exams', projectId: 'p2', section: 'archives' })
assert.deepEqual(readLocation(examPath({ projectId: 'p2', section: 'summary' })), { page: 'exams', projectId: 'p2', section: 'summary' })
assert.deepEqual(readLocation('#/conversions'), { page: 'conversions' })
for (const scope of [
  { projectId: '期中 / A' },
  { projectId: '期中 / A', subjectId: '数学' },
  { projectId: '期中 / A', subjectId: '数学', gradeId: '高一 #1' },
  { projectId: '期中 / A', subjectId: '数学', gradeId: '高一 #1', groupId: 'A / B 卷' },
]) {
  const binding = { ...scope, section: 'conversions' }
  assert.deepEqual(readLocation(examPath(binding)), { page: 'exams', ...binding })
}
assert.equal(resolveExam({ projectId: 'p1', subjectId: 's2', groupId: 'g2' }, projects, subjects, groups).invalid, true)
assert.equal(resolveExam({ projectId: 'p1', subjectId: 's1', groupId: 'g2' }, projects, subjects, groups).invalid, true)
assert.equal(resolveExam({ projectId: 'p2', subjectId: 's2', groupId: 'g2' }, projects, subjects, groups).invalid, false)
const statisticsCard = { id: 'g-stats', name: '跨年级调查', subject_id: 's1', grade_id: 'grade-a', grade_ids: ['grade-a', 'grade-b'] }
const sharedUnit = { projectId: 'p1', subjectId: 's1', groupId: statisticsCard.id, section: 'template' }
assert.deepEqual(readLocation(examPath(sharedUnit)), { page: 'exams', ...sharedUnit })
assert.equal(resolveExam(readLocation(examPath(sharedUnit)), projects, subjects, [...groups, statisticsCard]).group, statisticsCard)
for (const gradeId of statisticsCard.grade_ids) {
  const scope = { projectId: 'p1', subjectId: 's1', groupId: statisticsCard.id, gradeId, section: 'template' }
  assert.equal(resolveExam(readLocation(examPath(scope)), projects, subjects, [...groups, statisticsCard]).invalid, false)
}
assert.equal(resolveExam({ projectId: 'p1', subjectId: 's1', groupId: statisticsCard.id, gradeId: 'grade-c' },
  projects, subjects, [...groups, statisticsCard]).invalid, true)
const scanProjects = [{ ...projects[0], category: 'statistics' }, projects[1]]
const scanOptions = groupOptions(scanProjects, subjects, [...groups, statisticsCard], [
  { id: 'grade-a', name: '高一' }, { id: 'grade-b', name: '高二' },
], true)
assert.deepEqual(scanOptions[0].children[0].children.filter(card => card.value === statisticsCard.id), [
  { value: statisticsCard.id, label: '跨年级调查 · 高一、高二' },
])
assert.equal(scanOptions[1].children[0].children[0].children[0].value, 'g2')
assert.equal(defaultGroup(subjects[0], groups), undefined)
assert.equal(defaultGroup(subjects[1], groups)?.id, 'g2')
assert.equal(defaultGroup(subjects[1], [...groups, { id: 'g3', name: '备用', subject_id: 's2' }]), undefined)
assert.equal(readLocation('#/exams/%').page, 'dashboard')
const encoded = { projectId: '考试 / A', subjectId: '数学', groupId: '组#1', section: 'template' }
assert.deepEqual(readLocation(examPath(encoded)), { page: 'exams', ...encoded })
for (const grade of [{gradeId:'高一 / A'},{}]) {
  const version = {...encoded,...grade,versionId:'草稿 / #3'}
  const versionPath = examPath(version)
  assert.ok(versionPath.endsWith('/template/' + encodeURIComponent(version.versionId)))
  assert.deepEqual(readLocation(versionPath), {page:'exams',...version})
  assert.equal(readLocation(examPath({...version,versionId:undefined})).versionId,undefined)
  assert.equal(readLocation(versionPath + '/extra').versionId,undefined)
  assert.equal(readLocation(examPath({...version,section:'scans'})).versionId,undefined)
  const correction = {...encoded,...grade,section:'scans',scanTab:'correct'}
  assert.deepEqual(readLocation(examPath(correction)), {page:'exams',...correction})
  const normal = {...encoded,...grade,section:'results'}
  assert.deepEqual(readLocation(examPath({...normal,scanTab:'correct'})), {page:'exams',...normal})
}
assert.deepEqual(readLocation('#/people/grades'), {page:'people',section:'grades'})
assert.deepEqual(readLocation('#/people/users'), {page:'people',section:'users'})
assert.deepEqual(readLocation('#/people/teaching'), {page:'people',section:'teaching'})
assert.deepEqual(readLocation('#/people'), {page:'people'})
assert.deepEqual(readLocation('#/people/unknown'), {page:'people'})
assert.deepEqual(readLocation('#/settings/devices'), {page:'settings',section:'devices'})
assert.deepEqual(readLocation('#/settings/template-versions'), {page:'settings',section:'template-versions'})
assert.deepEqual(readLocation(scannerPath()), { page: 'scanner' })
assert.deepEqual(readLocation(scannerPath('设备 #1')), { page: 'scanner', scannerLogDeviceId: '设备 #1' })
assert.deepEqual(readLocation('#/scanner/devices/logs'), { page: 'scanner' })
assert.deepEqual(readLocation('#/scanner/devices/device-1/logs/extra'), { page: 'scanner' })
assert.deepEqual(readLocation('#/settings/backups'), {page:'settings',section:'backups'})
assert.deepEqual(readLocation('#/settings/site-traffic'), {page:'site-traffic',section:'overview'})
for (const section of ['overview', 'traffic', 'accounts', 'events', 'performance'])
  assert.deepEqual(readLocation('#/site-traffic/' + section), {page:'site-traffic',section})
assert.deepEqual(readLocation('#/site-traffic/policies'), {page:'site-traffic',section:'overview'})
assert.deepEqual(readLocation('#/site-traffic'), {page:'site-traffic',section:'overview'})
assert.deepEqual(readLocation('#/site-traffic/unknown'), {page:'site-traffic',section:'overview'})
assert.deepEqual(readLocation('#/site-traffic/traffic?start=1800000000&end=1800003600&interval=hour'), {page:'site-traffic',section:'traffic'})
assert.deepEqual(readLocation('#/site-traffic/events?start=1800000000&end=1800003600'), {page:'site-traffic',section:'events'})
assert.deepEqual(readLocation('#/settings/logging'), {page:'settings',section:'logging'})
assert.deepEqual(readLocation('#/settings/messages'), {page:'settings',section:'messages'})
assert.deepEqual(readLocation('#/settings/audit?object_id=10203040-5060-4070-8070-102030405060'),
  {page:'settings',section:'audit',auditObjectId:'10203040-5060-4070-8070-102030405060'})
assert.deepEqual(readLocation('#/settings/audit?object_id=bad'), {page:'settings',section:'audit'})
assert.deepEqual(readLocation('#/settings'), {page:'settings'})
assert.deepEqual(readLocation('#/settings/unknown'), {page:'settings'})

// Creating/importing a child always uses the current parent, even if the input carries another ID.
const input = { name: '数学', project_id: 'p2' }
assert.deepEqual(scopedRecord(input, { project_id: 'p1' }), { name: '数学', project_id: 'p1' })
assert.equal(input.project_id, 'p2')
assert.deepEqual(scopedRecord({ name: '一中', subject_id: 's2' }, { subject_id: 's1' }), { name: '一中', subject_id: 's1' })
const options = groupOptions(projects, subjects, groups)
for (const entry of ['#/login', '#/login/admin', '#/login/marking', '#/login/unknown']) {
  assert.deepEqual(readLocation(entry), { page: 'login' })
}
for (const apiDocs of ['/docs', '/redoc', '/openapi.json', '/api/card/docs', '/api/card/redoc', '/api/card/openapi.json']) {
  const target = apiDocsLoginPath(apiDocs)
  assert.deepEqual(readLocation(target), { page: 'login', apiDocs })
  for (const entry of ['#/login/admin', '#/login/marking']) {
    assert.deepEqual(readLocation(target.replace('#/login', entry)), { page: 'login', apiDocs })
  }
}
for (const invalid of ['https://example.com/docs', '//external.test/docs', '/docs/', '/docs#x', '/docs?next=x', '/docs/../redoc', '/\\external.test', '%2Fdocs']) {
  assert.equal(readLocation('#/login?apiDocs=' + encodeURIComponent(invalid)).apiDocs, undefined)
}
assert.equal(readLocation('#/login?apiDocs=%2Fdocs&apiDocs=%2Fredoc').apiDocs, undefined)
assert.equal(readLocation('#/login/unknown?apiDocs=%2Fdocs').apiDocs, undefined)
assert.equal(readLocation('#/dashboard?apiDocs=%2Fdocs').apiDocs, undefined)
assert.deepEqual(readLocation('#/marking/review/template-a/question-b'), {page:'marking',templateId:'template-a',questionId:'question-b'})
assert.deepEqual(readLocation('#/marking'), {page:'marking'})
assert.deepEqual(readLocation(markingPath('期中 / A')), {page:'marking',projectId:'期中 / A'})
assert.deepEqual(readLocation(markingPath('期中 / A','卷 #1','作文')), {page:'marking',projectId:'期中 / A',templateId:'卷 #1',questionId:'作文'})
assert.deepEqual(readLocation(markingPath(undefined,'卷 #1','作文')), {page:'marking',templateId:'卷 #1',questionId:'作文'})
assert.deepEqual(readLocation('#/marking/review/template-a'), {page:'marking'})
assert.equal(options[0].children[0].children[0].value, 'unassigned')
assert.equal(options[0].children[0].children[0].children[0].value, 'g1')
assert.equal(options[1].children[0].children[0].children[0].value, 'g2')
assert.equal(options[1].children[0].children[0].children[0].label, '数学题卡')
assert.deepEqual(groupOptions(projects, subjects, []), [])
const graded=[{id:'card-a',name:'物理卷',subject_id:'s1',grade_id:'year-a',grade_name:'高一'},{id:'card-b',name:'物理卷',subject_id:'s1',grade_id:'year-b',grade_name:'高二'}]
for(const section of ['overview','template','roster','scans','marking','exceptions','results']){
  const value={projectId:'p1',subjectId:'s1',gradeId:'year-a',groupId:'card-a',section}
  assert.deepEqual(readLocation(examPath(value)),{page:'exams',...value})
  assert.equal(resolveExam(value,projects,subjects,graded).invalid,false)
}
assert.equal(resolveExam({projectId:'p1',subjectId:'s1',gradeId:'year-a',groupId:'card-b'},projects,subjects,graded).invalid,true)
assert.equal(resolveExam({projectId:'p1',subjectId:'s1',gradeId:'missing'},projects,subjects,graded).invalid,true)
const emptyGradeSubjects=[{...subjects[0],grade_ids:['new-year']}]
assert.equal(resolveExam({projectId:'p1',subjectId:'s1',gradeId:'new-year'},projects,emptyGradeSubjects,[]).invalid,false)
const subjectsWithLegacyBinding = [{ ...subjects[0], grade_conversions: { 'legacy-grade': 'scheme' } }]
assert.equal(resolveExam({ projectId: 'p1', subjectId: 's1', gradeId: 'legacy-grade', section: 'conversions' }, projects, subjectsWithLegacyBinding, []).invalid, false)
const fourLevels=groupOptions(projects,subjects,graded)
assert.equal(fourLevels[0].children[0].children[0].label,'高一')
assert.equal(fourLevels[0].children[0].children[1].children[0].value,'card-b')
const rowSource=ts.transpileModule(await readFile(new URL('../src/rowNavigation.ts',import.meta.url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}}).outputText
const {rowNavigation}=await import(`data:text/javascript;base64,${Buffer.from(rowSource).toString('base64')}`)
globalThis.window={getSelection:()=>({toString:()=>''})}
let entered=0;const row=rowNavigation(()=>entered++,'高一物理题卡')
row.onClick({currentTarget:{contains:()=>true},target:{closest:()=>null}});assert.equal(entered,1)
row.onClick({currentTarget:{contains:()=>true},target:{closest:()=>({tagName:'BUTTON'})}});assert.equal(entered,1,'Row actions must not trigger navigation')
row.onClick({currentTarget:{contains:()=>false},target:{closest:()=>null}});assert.equal(entered,1,'Portal menu and dialog clicks must not open the row')
row.onClick({defaultPrevented:true,currentTarget:{contains:()=>true},target:{closest:()=>null}});assert.equal(entered,1,'Cancelled actions must not open the row')
let prevented=false;const element={}
row.onKeyDown({target:element,currentTarget:element,key:'Enter',preventDefault:()=>prevented=true})
assert.equal(entered,2);assert.equal(prevented,true)
row.onKeyDown({target:{},currentTarget:element,key:'Enter',preventDefault(){}});assert.equal(entered,2,'Nested controls retain their own keyboard behavior')
window.getSelection=()=>({toString:()=> 'copied text'})
row.onClick({currentTarget:{contains:()=>true},target:{closest:()=>null}});assert.equal(entered,2,'Copying a field must not open the row')
assert.deepEqual(readLocation('#/exceptions'), { page: 'exceptions' })
assert.deepEqual(readLocation('#/exceptions?tab=objective&group=g1'), { page: 'exceptions', exceptionTab: 'objective', groupId: 'g1' })
assert.deepEqual(readLocation('#/exceptions?tab=objective&group=g1&submission=s1'), { page: 'exceptions', exceptionTab: 'objective', groupId: 'g1', submissionId: 's1' })
assert.deepEqual(readLocation('#/objective-review'), { page: 'exceptions', exceptionTab: 'objective' })
assert.deepEqual(
  readLocation(objectiveReviewPath('g-2', 'sub-9', { projectId: 'p-1', returnHash: '#/exams/p-1' })),
  { page: 'exceptions', exceptionTab: 'objective', projectId: 'p-1', groupId: 'g-2', submissionId: 'sub-9', returnHash: '#/exams/p-1' },
)
assert.deepEqual(
  readLocation(exceptionsPath({ tab: 'anomalies', projectId: 'p-1', groupId: 'g-2', submissionId: 'sub-9', returnHash: '#/exams/p-1' })),
  { page: 'exceptions', projectId: 'p-1', groupId: 'g-2', submissionId: 'sub-9', returnHash: '#/exams/p-1' },
)
assert.equal(readLocation('#/exceptions?return=https://evil.example').returnHash, undefined)
assert.equal(readLocation('#/exceptions?return=%23%2Fexceptions').returnHash, undefined)
assert.deepEqual(readLocation(objectiveReviewPath()), { page: 'exceptions', exceptionTab: 'objective' })
assert.deepEqual(readLocation(objectiveReviewPath('g1')), { page: 'exceptions', exceptionTab: 'objective', groupId: 'g1' })
assert.deepEqual(readLocation(objectiveReviewPath('g1', 's1')), { page: 'exceptions', exceptionTab: 'objective', groupId: 'g1', submissionId: 's1' })
assert.equal(objectiveReviewPath('g1'), '#/exceptions?tab=objective&group=g1')
assert.equal(objectiveReviewPath('g1', 's1'), '#/exceptions?tab=objective&group=g1&submission=s1')
assert.deepEqual(readLocation('#/subject-catalog'), { page: 'people', section: 'tags' })
assert.deepEqual(readLocation('#/exams/p1/subjects/s1/grades/g1/cards/c1/scans?batch=b-1'), { page: 'exams', projectId: 'p1', subjectId: 's1', gradeId: 'g1', groupId: 'c1', section: 'scans', correction: { batchId: 'b-1' } })
const objException = { projectId: 'p1', subjectId: 's1', gradeId: 'grade-a', groupId: 'card-a', section: 'exceptions', exceptionTab: 'objective' }
assert.deepEqual(readLocation(examPath(objException)), { page: 'exams', ...objException })
console.log('Exam navigation passed: four-level paths and choices, grade ownership, legacy links, empty grades and scoped creation')

// The same event contract is shared by exam, grade, card and scanner lists.
window.getSelection=()=>({toString:()=>''})
for(const selector of ['a','button','input','select','textarea','label','[role="button"]','[role="menuitem"]','.ant-dropdown-trigger','.row-actions']){
  let opened=0
  const props=rowNavigation(()=>opened++,'record')
  const target={closest:query=>query.split(',').includes(selector)?{}:null}
  props.onClick({target,currentTarget:{contains:()=>true}})
  assert.equal(opened,0,`${selector}: control, nested icon or action cell must keep its own action`)
}
for(const kind of ['delete menu','edit modal','confirmation content','confirmation cancel','confirmation mask']){
  let opened=0
  rowNavigation(()=>opened++,'record').onClick({target:{closest:()=>null},currentTarget:{contains:()=>false}})
  assert.equal(opened,0,`${kind}: portal events must not navigate`)
}
for(const key of ['Enter',' ']){
  let opened=0,prevented=0;const element={},props=rowNavigation(()=>opened++,'record')
  props.onKeyDown({key,target:{},currentTarget:element,preventDefault:()=>prevented++})
  props.onKeyDown({key,defaultPrevented:true,target:element,currentTarget:element,preventDefault:()=>prevented++})
  assert.equal(opened,0);assert.equal(prevented,0)
  props.onKeyDown({key,target:element,currentTarget:element,preventDefault:()=>prevented++})
  assert.equal(opened,1);assert.equal(prevented,1)
}
console.log('Row actions passed: controls, action-cell gaps, portal dialogs and keyboard isolation')

assert.equal(examProgressPath('exam-1'), '#/exam-progress/exam-1')
assert.deepEqual(readLocation(examProgressPath('exam-1')), {page:'exam-progress',projectId:'exam-1'})
assert.deepEqual(readLocation(examProgressPath()), {page:'exam-progress',projectId:undefined})
assert.deepEqual(readLocation('#/exams/exam-1/progress'), {page:'exams',projectId:'exam-1',section:'progress'})
assert.deepEqual(readLocation('#/site-traffic/review'), {page:'site-traffic',section:'review'})

for (const id of ['exam-1', '期中考试']) {
  const base = '#/results/exams/' + encodeURIComponent(id)
  assert.deepEqual(readLocation(base + '/details'), { page: 'results', resultProjectId: id, resultView: 'details' })
  assert.deepEqual(readLocation(base + '/cards/card-1'), { page: 'results', resultProjectId: id, resultGroupId: 'card-1' })
}
for (const view of ['class', 'compare', 'export']) assert.equal(readLocation('#/results/' + view).resultView, view)
console.log('Results routes passed: overview, card, details and standalone views')


assert.deepEqual(projectArchiveFilters.map(option => option.value), ['current', 'archived', 'all'])
assert.deepEqual(['current', 'archived', 'all'].map(filter =>
  [false, true].filter(archived => matchesProjectArchive(filter, archived))),
  [[false], [true], [false, true]])
assert.deepEqual(readLocation('#/settings/maintenance'), { page: 'settings', section: 'maintenance' })
