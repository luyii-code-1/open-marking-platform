import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { text } from 'node:stream/consumers'
import { createElement as h, Fragment } from 'react'
import { prerenderToNodeStream } from 'react-dom/static'
import ts from 'typescript'

// Render the real mobile shell, its lazy lesson route, and shared statistics offline.
// Inline drawer children during SSR so their controls can be inspected without DOM portals.
const require = createRequire(import.meta.url)
let offline = false
let notificationDrawer
const user = { id: 'teacher', name: '教师', role: 'teacher' }
const requests = []
const catalog = { projects: [{
  id: 'exam', name: '期中', classes: [
    { id: 'own', name: '一班', grade: '高二', grade_id: 'g2' },
    { id: 'other', name: '三班', grade: '高一', grade_id: 'g1' },
  ],
  cards: [
    { id: 'unpublished', name: '随堂练习', subject: '数学', published: false, class_ids: ['own'] },
    { id: 'published', name: '期中卷', subject: '数学', published: true, class_ids: ['own', 'other'] },
  ],
}] }
const question = {
  id: 'q1', number: '1', points: 4, type: 'multiple', difficulty: 'hard', answer: ['A', 'C'],
  count: 2, average: 2, score_rate: 50, correct_rate: 50, correct: 1, graded: 2,
  options: { A: ['本班示例甲'], C: ['本班示例甲'], blank: ['本班示例乙'] },
}
const comparison = { grade_wide: false, classes: [{ name: '一班', averages: { total: 2, q1: 2 } }], averages: { total: 2, q1: 2 } }
const lesson = { group_id: 'published', class_id: 'own', full_score: 4, questions: [question], comparison }
const lessonUrl = '/analysis/paper-lesson?group_id=published&class_id=own'
const liveLessonUrl = '/analysis/paper-lesson?group_id=unpublished&class_id=own'
let response = lesson
let customUseResource = null
function useResource(url, initial) {
  if (customUseResource) return customUseResource(url, initial)
  requests.push(url)
  if (url === liveLessonUrl) return { loaded: true, data: { ...lesson, group_id: 'unpublished' } }
  assert.ok(url == null || url === '/analysis/class-catalog' || url === lessonUrl, 'Unexpected API path: ' + url)
  return { loaded: true, data: url === '/analysis/class-catalog' ? catalog : url === lessonUrl ? response : initial }
}
const AdmList = Object.assign(({ children, header }) => h('div', null, header, children), {
  Item: ({ title, description, extra, children }) => h('div', null, title, description, extra, children),
})
const AdmTabBar = Object.assign(({ children }) => h('nav', null, children), {
  Item: ({ title }) => h('span', null, title),
})
const AdmCapsuleTabs = Object.assign(({ children }) => h('div', null, children), {
  Tab: ({ title, children }) => h('div', null, title, children),
})
const AdmCollapse = Object.assign(({ children }) => h('div', null, children), {
  Panel: ({ title, children }) => h('div', null, title, children),
})
const antdMobileStub = {
  ActionSheet: () => null,
  Button: ({ children }) => h('button', { type: 'button' }, children),
  CapsuleTabs: AdmCapsuleTabs,
  Collapse: AdmCollapse,
  ConfigProvider: ({ children }) => h(Fragment, null, children),
  Dialog: { confirm: async () => true },
  Empty: ({ description }) => h('div', null, description),
  ErrorBlock: ({ title, description, children }) => h('div', null, title, description, children),
  Input: ({ value, placeholder }) => h('input', { value, placeholder, readOnly: true }),
  List: AdmList,
  NavBar: ({ back, right, children }) => h('header', null, back, children, right),
  NoticeBar: ({ content, extra }) => h('div', null, content, extra),
  Popup: ({ children }) => h(Fragment, null, children),
  ProgressBar: ({ percent }) => h('div', { 'data-percent': percent }),
  PullToRefresh: ({ children }) => h(Fragment, null, children),
  SafeArea: () => null,
  SearchBar: ({ placeholder }) => h('input', { placeholder, readOnly: true }),
  Selector: ({ options = [], 'aria-label': label }) => h('div', { 'aria-label': label }, options.map(o => h('span', { key: o.value }, o.label))),
  Space: ({ children }) => h('div', null, children),
  SpinLoading: () => h('div', null, 'loading'),
  Stepper: () => h('div', null),
  Switch: () => h('input', { type: 'checkbox', readOnly: true }),
  TabBar: AdmTabBar,
  Tag: ({ children }) => h('span', null, children),
  TextArea: () => h('textarea', { readOnly: true }),
}
const modules = new Map(Object.entries({
  './api': { useResource, watchChanges: () => () => {} },
  './Brand': { useSiteTitle: () => '开放阅卷平台' },
  './SessionActivity': { SessionActivity: () => null },
  './RealtimeStatus': { RealtimeStatus: () => null },
  './ReviewWorkspace': { ReviewWorkspace: ({children}) => children, useReviewWorkspace: () => ({ user, offline, records: [], pendingCount: 0, openQueueModal: () => {} }) },
  './WorkspaceNotifications': {
    noticeLabel: () => '制卡任务',
    WorkspaceNotificationsProvider: ({children, userId, renderDrawer}) => {
      assert.equal(userId, user.id)
      notificationDrawer = renderDrawer
      return children
    },
    WorkspaceNotificationButton: () => null,
    useWorkspaceNotifications: () => ({ templateNotices: [], siteMessages: [], slow: false, setOpen: () => {} }),
  },
  './MobileMarking': {},
  './ResultExport': { ResultExport: () => h('button', { type: 'button' }, '导出') },
  './MobileResultExport': { MobileResultExport: () => h('button', { type: 'button' }, '导出') },
  'antd-mobile': antdMobileStub,
  'antd-mobile/es/locales/zh-CN': { default: {} },
  antd: { ...require('antd'), Drawer: ({children}) => h(Fragment, null, children) },
}))
function load(name) {
  if (modules.has(name)) return modules.get(name)
  if (name.endsWith('.css')) return {}
  if (!name.startsWith('./')) return require(name)
  const src = new URL('../src/' + name.slice(2), import.meta.url)
  const file = ['.ts', '.tsx'].map(ext => new URL(src.href + ext)).find(existsSync)
  assert.ok(file, 'Source not found: ' + name)
  const source = readFileSync(file, 'utf8')
  const { outputText } = ts.transpileModule(source, {compilerOptions: {
    jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
  }})
  const module = { exports: {} }
  modules.set(name, module.exports)
  new Function('require', 'exports', 'module', outputText)(load, module.exports, module)
  return module.exports
}
async function render(component, props) {
  const { prelude } = await prerenderToNodeStream(h(component, props))
  return (await text(prelude)).replaceAll('<!-- -->', '')
}

const { readLocation, classResultsPath } = load('./examNavigation')
const MobileTeacherApp = load('./MobileTeacherApp').default
const deepLink = '#/lesson?project=exam&cls=own&card=published'
const location = readLocation(deepLink)
const props = { user, authToken: 'fixture', location, page: location.page }
const page = await render(MobileTeacherApp, props)
const notices = await render(notificationDrawer, {
  open: true, slow: true, count: 2,
  siteMessages: [],
  templateNotices: [{ id: 'card', title: '制卡任务', kind: 'assigned_template' }],
})
assert.match(notices, /重要通知（2）/)
assert.match(notices, /清空全部/)
assert.equal(notices.match(/>清理<\/button>/g)?.length, 2)
const empty = await render(notificationDrawer, { open: true, slow: false, count: 0, siteMessages: [], templateNotices: [] })
assert.match(empty, /暂无通知/)
assert.doesNotMatch(empty, /清空全部|服务连接正常/)
assert.deepEqual(requests.filter(Boolean), ['/analysis/class-catalog', lessonUrl])
assert.match(page, /随堂练习（未发布）/)
requests.length = 0
const liveLocation = readLocation('#/lesson?project=exam&cls=own&card=unpublished')
const livePage = await render(MobileTeacherApp, { ...props, location: liveLocation })
assert.match(livePage, /本班示例甲/)
assert.deepEqual(requests.filter(Boolean), ['/analysis/class-catalog', liveLessonUrl])
requests.length = 0
const wizard = await render(MobileTeacherApp, { ...props, location: readLocation('#/lesson') })
assert.match(wizard, /开始讲评/)
assert.doesNotMatch(wizard, /本班示例甲/)
assert.deepEqual(requests.filter(Boolean), ['/analysis/class-catalog'])
for (const label of [
  '讲评考试', '讲评年级标签', '讲评班级', '讲评题卡', '题单', '按题号定位', '低得分率优先', '原卷顺序',
  '课堂讲解', '本班作答', '跨班均分', '下一题', '上一题', '本班示例甲', '可见班级均分', '较难',
]) assert.ok(page.includes(label), 'Mobile lesson control or statistic missing: ' + label)

for (const scope of ['cls=unassigned', 'cls=other&card=unpublished', 'cls=own&card=unknown', 'grade=id:g1&cls=own', 'grade=id:unknown']) {
  requests.length = 0
  const invalidLocation = readLocation('#/lesson?project=exam&' + scope)
  const restricted = await render(MobileTeacherApp, { ...props, location: invalidLocation })
  assert.doesNotMatch(restricted, /本班示例甲/)
  assert.deepEqual(requests.filter(Boolean), ['/analysis/class-catalog'])
}

// A late response for the previous class must never paint that class's answer details.
response = { ...lesson, class_id: 'previous' }
assert.doesNotMatch(await render(MobileTeacherApp, props), /本班示例甲/)
offline = true
requests.length = 0
assert.doesNotMatch(await render(MobileTeacherApp, props), /本班示例甲|按题号定位/)
assert.ok(requests.every(url => url == null), 'Offline marking must not load class data')

const { QuestionResult, ClassChart } = load('./LessonStatistics')
const classroom = await render(QuestionResult, { q: question, hideAnswer: true, showDistribution: false })
assert.match(classroom, /标准答案已隐藏/)
assert.doesNotMatch(classroom, /本班示例甲|完全正确率|正解/)
const bands = await render(QuestionResult, {
  q: { ...question, type: 'subjective', bands: [{ lower: 0, upper: 4, inclusive: true, count: 2 }] },
})
assert.match(bands, /得分区间/)
for (const metric of ['total', 'q1']) {
  const chart = await render(ClassChart, { comparison, metric, maximum: 4, activeClassName: '一班' })
  assert.match(chart, /可见班级均分/)
  assert.match(chart, /一班，2 分/)
}

// Verify MobileClassResults renders total/card/lesson routes cleanly without hook order errors
offline = false
const MobileClassResults = load('./MobileClassResults').default
customUseResource = (url, initial) => {
  if (url === '/analysis/class-catalog') return { loaded: true, data: catalog }
  if (url === lessonUrl) return { loaded: true, data: lesson }
  if (url && url.startsWith('/analysis/project/class-summary')) return { loaded: true, data: { columns: [{ id: 'published', subject: '数学' }], students: [{ student_id: 's1', name: '学生甲', candidate_number: '001', class_rank: 1, total: 92, status: 'completed', scores: { published: { status: 'completed', raw: 92 } } }] } }
  if (url && url.startsWith('/analysis/reports')) return { loaded: true, data: { summary: { records: 1, completed: 1, pending: 0, absent: 0, unscanned: 0 }, reports: { items: { columns: [{ key: 'name', title: '姓名' }, { key: 'q1', title: '第1题' }], rows: [{ student_id: 's1', name: '学生甲', q1: 4 }] } } } }
  return { loaded: true, data: initial }
}
const classSummaryHtml = await render(MobileClassResults, { location: readLocation('#/results?project=exam&cls=own'), navigate: () => {}, onSwitchDesktop: () => {} })
assert.match(classSummaryHtml, /班级成绩总表/)
assert.match(classSummaryHtml, /学生甲/)
assert.match(classSummaryHtml, /导出/)
const cardReportHtml = await render(MobileClassResults, { location: readLocation('#/results?project=exam&cls=own&card=published'), navigate: () => {}, onSwitchDesktop: () => {} })
assert.match(cardReportHtml, /小题分/)
assert.match(cardReportHtml, /成绩与名次/)
assert.match(cardReportHtml, /导出/)
const liveReportHtml = await render(MobileClassResults, { location: readLocation('#/results?project=exam&cls=own&card=unpublished'), navigate: () => {}, onSwitchDesktop: () => {} })
assert.match(liveReportHtml, /讲评/)
assert.match(liveReportHtml, /导出/)
const fromResultsLessonHtml = await render(MobileClassResults, { location: readLocation(classResultsPath({ project: 'exam', cls: 'own' }, 'published')), navigate: () => {}, onSwitchDesktop: () => {} })
assert.match(fromResultsLessonHtml, /返回班级成绩/)
assert.match(fromResultsLessonHtml, /本班示例甲/)

// Invalid explicit card or mismatched grade+cls must not load student details or silently fall back
const invalidDetailCalls = []
customUseResource = (url, initial) => {
  if (url === '/analysis/class-catalog') return { loaded: true, data: catalog }
  if (url) invalidDetailCalls.push(url)
  return { loaded: true, data: initial }
}
const badCardHtml = await render(MobileClassResults, { location: readLocation('#/results?project=exam&cls=own&card=nonexistent'), navigate: () => {}, onSwitchDesktop: () => {} })
assert.doesNotMatch(badCardHtml, /学生甲|班级成绩总表/)
assert.match(badCardHtml, /重新选择班级|查看本班总表/)
assert.deepEqual(invalidDetailCalls, [], 'Invalid explicit card must not fetch student details')

const badGradeHtml = await render(MobileClassResults, { location: readLocation('#/results?project=exam&grade=id:g1&cls=own'), navigate: () => {}, onSwitchDesktop: () => {} })
assert.doesNotMatch(badGradeHtml, /学生甲|班级成绩总表/)
assert.match(badGradeHtml, /重新选择班级/)
assert.deepEqual(invalidDetailCalls, [], 'Mismatched grade+cls must not fetch student details')
customUseResource = null
console.log('Mobile lesson passed: native route, scoped catalog and statistics, drawer controls, classroom privacy, class comparison, class results/reports/export, and offline guard')

const originalResource = modules.get('./api').useResource
let extraCards = []
let visibleClasses = [{id:'c',name:'10班',grade:'高三'}, {id:'b',name:'2班',grade:'高三'}, {id:'d',name:'3班',grade:'高三'}]
modules.get('./api').useResource = (path, initial) => {
  const counts = { records: 10, papers: 10, completed: 8, pending: 2, partial_count: 0, analyzed: 8, unscanned: 0, absent: 0, duplicate: 0 }
  let data
  if (path === '/analysis/exams') data = [
    { id: 'exam', name: '指定考试', school_tags: [], exam_status: 'in_progress', cards: 1, published: 1 },
    { id: 'archived-exam', name: '历史归档考试', school_tags: [], exam_status: 'archived', cards: 1, published: 1 },
  ]
  else if (path?.startsWith('/analysis/project-cards?')) {
    const baseCards = [{ group_id: 'card', subject_id: 'history-id', group_name: '试卷甲', subject_name: '历史', grade_name: '高三', published: true, class_ids: visibleClasses.map(c => c.id) }, ...extraCards.map(c => ({ published: true, class_ids: visibleClasses.map(cl => cl.id), ...c }))]
    const unpublishedCount = baseCards.filter(c => c.published === false).length
    data = { project_id: 'exam', project_name: '指定考试', all_published: unpublishedCount === 0, unpublished_count: unpublishedCount, cards: baseCards, classes: visibleClasses }
  }
  else if (path?.startsWith('/analysis/project-overview?')) data = { project_id: 'exam', project_name: '指定考试', school_tags: [], card_count: 1, subject_count: 1, unpublished_count: 0, total_summary: counts, filter_options: { schools: [], grades: [], classes: [] }, subjects: [{ ...counts, group_id: 'card', group_name: '试卷甲', subject_name: '历史', full_score: 100, average: 70, published: true }, ...extraCards], schools: [] }
  else if (path?.startsWith('/analysis/filter-options?')) data = { classes: visibleClasses }
  else if (path?.startsWith('/gradebook?')) data = { total: 1, rows: [{student_id:'own',name: path.includes('class_ids=c') ? '十班学生' : '本班学生'}], columns: [{key:'name',title:'姓名'}], options: { classes: [] }, all_published:true }
  else if (path?.startsWith('/analysis/group?')) data = { summary: {...counts, average: 60}, rank_scope: 'assigned_classes', classes: [{id:'b',name:'2班',average:60}], grade_averages: [{grade:'高三',average:76,classes:[{name:'10班',average:80},{name:'2班',average:60},{name:'3班',average:null}]}], schools: [], full_score: 100, subject_name: '历史', group_name: '试卷甲', published: true }
  else return originalResource(path, initial)
  requests.push(path)
  return { data, loaded: true, loading: false, error: '', reload: () => {} }
}
const Results = load('./Results').Results
requests.length = 0
const overviewHtml = await render(Results, { mobile: true, admin: false, navigation: { location: readLocation('#/results/exams/exam'), navigate: () => {} } })
assert.match(overviewHtml, /指定考试/)
assert.match(overviewHtml, /历史/)
assert.match(overviewHtml, /查看成绩明细/)
assert.ok(requests.some(path => path?.includes('project_id=exam')))
assert.ok(!requests.includes('/analysis/class-catalog'), 'Exam deep link must not fall into the class catalog')
const directCard = await render(Results, { mobile: true, admin: false, navigation: { location: readLocation('#/results/exams/exam/cards/card'), navigate: () => {} } })
assert.match(directCard, /返回考试总览/)
assert.match(directCard, /学生总分/)
assert.match(directCard, /本班学生/)
assert.ok(requests.some(path => path?.startsWith('/gradebook?') && new URLSearchParams(path.split('?')[1]).get('group_id') === 'card'))
assert.match(directCard, /小题得分/)
assert.match(directCard, /查看班均分/)
assert.doesNotMatch(directCard, /class-mean|先选科目/)
const averagesRoute = readLocation('#/results/exams/exam/cards/card/averages')
assert.equal(averagesRoute.resultAverages, true)
const averages = await render(Results, { mobile: true, admin: false, navigation: { location: averagesRoute, navigate: () => {} } })
assert.match(averages, /年级平均分.*76/)
assert.match(averages, /class-mean" style="top:24%/)
assert.match(averages, /height:60%.*2班.*3班.*height:80%.*10班/)
const teacherResults = (hash, mobile = true) => render(Results, {
  teacher: true, admin: false, mobile, navigation: { location: readLocation(hash), navigate: () => {} },
})
const teacherList = await teacherResults('#/results')
assert.match(teacherList, /href="#\/results\/exams\/exam"[^>]*>.*查看成绩/)
assert.doesNotMatch(teacherList, /历史归档考试/)
requests.length = 0
const examEntry = await teacherResults('#/results/exams/exam')
assert.match(examEntry, /results-scope-bar.*全部学科总表.*历史/)
assert.match(examEntry, /选择班级/)
assert.ok(!requests.some(path => path?.startsWith('/gradebook?')))
assert.doesNotMatch(examEntry, /本班学生/)
visibleClasses = [{id:'b',name:'2班',grade:'高三'}]
assert.match(await teacherResults('#/results/exams/exam'), /选择班级/)
assert.ok(!requests.some(path => path?.startsWith('/gradebook?')))
visibleClasses = [{id:'c',name:'10班',grade:'高三'}, {id:'b',name:'2班',grade:'高三'}, {id:'d',name:'3班',grade:'高三'}]
extraCards = [{group_id:'chemistry', subject_id:'chemistry-id', subject_name:'化学', group_name:'试卷乙', published: true}]
const multi = await teacherResults('#/results/exams/exam', false)
assert.match(multi, /results-scope-bar.*全部学科总表.*历史.*化学/)
const active = await teacherResults('#/results/exams/exam/cards/chemistry')
assert.match(active, /href="#\/results\/exams\/exam\/cards\/chemistry"[^>]*aria-current="page"/)
assert.match(active, /选择班级 · 化学/)
assert.match(examEntry, /teacher-class-grid.*2班.*3班.*10班/)
assert.match(examEntry, /href="#\/results\/exams\/exam\/combined\?cls=b"/)
assert.match(examEntry, /高三/)
const previousClasses = visibleClasses
visibleClasses = Array.from({ length: 8 }, (_, index) => ({ id: 'class-' + index, name: index + 1 + '班', grade: '高三', schools: ['高风中学'] }))
const searchable = await teacherResults('#/results/exams/exam')
assert.match(searchable, /aria-label="搜索班级"/)
assert.match(searchable, /高风中学/)
visibleClasses = previousClasses
const selectedClass = await teacherResults('#/results/exams/exam/cards/chemistry?cls=c')
assert.match(selectedClass, /value="c" selected="">高三 · 10班/)
assert.match(selectedClass, /cards\/chemistry\/averages\?cls=c/)
assert.match(selectedClass, /十班学生/)
assert.doesNotMatch(selectedClass, /本班学生|全部可见班级/)
assert.ok(requests.some(path => {
  if (!path?.startsWith('/gradebook?')) return false
  const params = new URLSearchParams(path.split('?')[1])
  return params.get('group_id') === 'chemistry' && params.get('class_ids') === 'c'
}))
requests.length = 0
assert.match(await teacherResults('#/results/exams/exam/cards/hidden'), /不在当前可查看范围/)
assert.match(await teacherResults('#/results/exams/exam/cards/chemistry?cls=hidden'), /请选择当前可查看的班级/)
assert.ok(!requests.some(path => path?.startsWith('/gradebook?')))
assert.match(await teacherResults('#/results/exams/exam/combined'), /选择班级/)
assert.ok(!requests.some(path => path?.startsWith('/gradebook?')))
const combined = await teacherResults('#/results/exams/exam/combined?cls=c')
assert.match(combined, /全部学科总表.*十班学生/)
assert.ok(requests.some(path => {
  if (!path?.startsWith('/gradebook?')) return false
  const params = new URLSearchParams(path.split('?')[1])
  return params.get('class_ids') === 'c' && !params.has('group_id') && !params.has('subject_id')
}))
console.log('Responsive results passed: direct teacher entry, subject selection, deep links, and authorized cards')
