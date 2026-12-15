import { statusMeta, type TeacherTemplateRow } from './teacherTemplate'
import { AnswerKeyPanel, AnswerStatusTag } from './AnswerKeyPanel'
import { copyPreparedAiPrompt } from './aiPromptClipboard'
import { useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { Alert, App, Card, Checkbox, Drawer, Empty, Form, Input, InputNumber, Modal, Popconfirm, Radio, Select, Space, Switch, Tabs, Tag, Typography, Upload } from 'antd'
import { ArrowLeftOutlined, BookOutlined, CheckCircleOutlined, CopyOutlined, DownloadOutlined, FileTextOutlined, PlusOutlined, SaveOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { CompatibleTemplateEditor } from './CompatibleTemplateEditor'
import { Table } from './DataTable'
import { ObjectiveEditor } from './ObjectiveEditor'
import { Paper, type TextTarget } from './PrintPaper'
import { QuestionSettings } from './QuestionSettings'
import { TagPicker } from './TagPicker'
import { ApiError, download, request, send, type Question, type Row, type Template } from './api'
import { TeacherDraft, teacherChanges } from './teacherTemplateSync'
import { DraftConflictReview } from './DraftConflictReview'
import { questionLabel, questionNumbers, splitQuestions } from './mergeQuestions'
import { compareQuestionNumbers, isMajorQuestionNumber, questionNumberStr } from './questionNumbers'
import { AddSubjectiveModal } from './AddSubjectiveModal'
import { SubjectiveGroupBar } from './SubjectiveGroupModal'
import { moveObjectiveGroup } from './objectiveLayout'
import { applyQuestionMeta, editSheetText, planSubjectiveGroupMerge, type QuestionMetaPatch } from './sheetEditing'
import { initialNoteRegion, isOverlayNote, syncAutoForbiddenRegions, syncSubjectiveQuestionHeights, uniformSubjectiveWidths } from './sheetRegions'
import { autoResolveTemplateIssues } from './sheetAutoFix'
import { subjectiveLayoutKey } from './subjectiveLayout'
import { SubjectSpecialSettings } from './SubjectSpecialSettings'
import { TemplateLayoutPanel } from './TemplateLayoutPanel'
import { analyzeSubjectSections, isTechnologySubject } from './subjectSections'
import { useUnsavedChanges } from './useNavigation'

const { Text } = Typography

export function TeacherTemplateWorkbench({
  row: incoming,
  management,
  subjectOptions,
  onBack,
  onUpdated,
  onCopyLink,
  onOpen,
  onReview,
  onAdopt,
  onReject,
}: {
  row: TeacherTemplateRow
  management: boolean
  subjectOptions: { label: string; value: string }[]
  onBack: () => void
  onUpdated: (next: TeacherTemplateRow) => void
  onCopyLink: () => void
  onOpen: (next: TeacherTemplateRow) => void
  onReview: () => void
  onAdopt: (next: TeacherTemplateRow) => void
  onReject: (next: TeacherTemplateRow) => void
}) {
  const [draft] = useState(() => new TeacherDraft(incoming))
  const [, render] = useReducer(n => n + 1, 0)
  const { row, value, dirty, conflicts } = draft
  const [saving, setSaving] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [syncError, setSyncError] = useState('')
  const writing = useRef(false)
  const mounted = useRef(true)
  const collaborative = !!row.collaborator_ids?.length
  const readOnly = !row.can_edit || !!conflicts.length
  const pending = row.status === 'submitted' || row.status === 'reviewing'
  const busy = saving || syncing || !!conflicts.length
  const authors = [row.owner_id, ...(row.collaborator_ids || [])]
  const allConfirmed = authors.every(id => row.confirmed_ids.includes(id))
  const isRevision = collaborative && pending
  const path = '/teacher-templates/' + row.id
  const [pane, setPane] = useState('setup')
  const [page, setPage] = useState(1)
  const [questionId, setQuestionId] = useState('')
  const [selectedGroupId, setSelectedGroupId] = useState('')
  const [draw, setDraw] = useState(false)
  const [forbiddenMode, setForbiddenMode] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [addSubOpen, setAddSubOpen] = useState(false)
  const [subBatchPoints, setSubBatchPoints] = useState<number | null>(10)
  const [mergeIds, setMergeIds] = useState<string[]>([])
  const [editing, setEditing] = useState<TextTarget | null>(null)
  const [noteId, setNoteId] = useState('')
  const [answersDrawerOpen, setAnswersDrawerOpen] = useState(false)
  const [specialDrawerOpen, setSpecialDrawerOpen] = useState(false)
  const [paperOpen, setPaperOpen] = useState(() => incoming.creation_mode === 'paper' && !(incoming.definition?.questions?.length) && incoming.can_edit)
  const [paperJson, setPaperJson] = useState('')
  const [paperBusy, setPaperBusy] = useState(false)
  const [layoutBusy, setLayoutBusy] = useState(false)
  const [layoutError, setLayoutError] = useState('')
  const layoutSeq = useRef(0)
  const lastLayout = useRef('')
  const editingRef = useRef(editing)
  editingRef.current = editing
  const { message, modal } = App.useApp()
  useUnsavedChanges(dirty)

  useEffect(() => {
    mounted.current = true
    const paperPromptText = [
    '请读取我上传的原卷（PDF/Word/图片），输出可直接用于系统自动排版答题卡的 JSON（仅输出一段合法 JSON，不要附加 Markdown 解释）：',
    '```json',
    JSON.stringify({
      title: value.name || '考试答题卡',
      paper: 'A4',
      sides: 2,
      candidate_length: 9,
      questions: [
        { type: 'single', number: 1, options: 4, points: 3 },
        { type: 'multiple', number: 9, options: 4, points: 6 },
        { type: 'subjective', number: 11, points: 12, writing: 'lines', lines: 5 },
        { type: 'subjective', number: 12, points: 14, writing: 'rich', content_html: '<p>12.(1)<span data-answer-line="26" style="width: 26mm">&nbsp;</span></p>' },
      ],
    }, null, 2),
    '```',
    '说明：',
    '1. paper 可选 "A4" 或 "A3"（A3 可设 sheet_columns: 2 或 3），sides 为 1 或 2。',
    '2. 客观题 type 为 "single"（单选）或 "multiple"（多选），填写 number、options（3–7）、points。',
    '3. 主观大题 type 为 "subjective"，按整道大题合并为一个对象，writing 支持 "lines"（配 lines 1–32）、"blank"（空白区）、"blanks"（短横线，配 blank_widths）、"essay"（作文格，配 characters 与可选 cell_size 4–20）或 "rich"（配 content_html）。',
  ].join('\n')

  async function applyPaperJson() {
    if (!paperJson.trim() || paperBusy) return
    let spec: unknown
    try {
      const cleaned = paperJson.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
      spec = JSON.parse(cleaned)
    } catch {
      message.error('JSON 格式无效，请检查后重试')
      return
    }
    setPaperBusy(true)
    try {
      const res = await send<{ teacher_template: TeacherTemplateRow; warnings?: string[] }>(
        `/teacher-templates/${row.id}/paper-layout`,
        { expected_version: draft.row.version, spec },
      )
      draft.receive(res.teacher_template)
      onUpdated(res.teacher_template)
      render()
      setPaperOpen(false)
      setPaperJson('')
      message.success(res.warnings?.length ? `已按原卷生成题卡（${res.warnings[0]}）` : '已按原卷生成题卡草稿，请在画布核对')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setPaperBusy(false)
    }
  }

  return () => { mounted.current = false }
  }, [])

  // WebSocket invalidation refreshes the open row. Delay incoming snapshots during a write.
  useEffect(() => {
    if (writing.current || incoming.version <= draft.row.version) return
    draft.receive(incoming)
    setSyncError('')
    render()
  }, [incoming, saving, syncing, draft])

  useEffect(() => {
    if (page > value.sides) setPage(1)
    if (editing?.kind === 'question' && !value.questions.some(q => q.id === editing.id)) setEditing(null)
    if (editing?.kind === 'note' && !value.print_notes?.some(note => note.id === editing.id)) setEditing(null)
  }, [value, page, editing])

  function change(update: Partial<typeof value>) {
    if (readOnly || saving) return
    let next = { ...draft.value, ...update }
    if (!next.external_sheet) {
      const shouldSyncForbidden =
        'auto_forbidden_regions' in update ||
        (!!next.auto_forbidden_regions && !('forbidden_regions' in update) && (
          'questions' in update || 'objective_groups' in update || 'print_notes' in update || 'paper' in update || 'sides' in update || 'sheet_columns' in update
        ))
      if (shouldSyncForbidden) {
        update = { ...update, forbidden_regions: syncAutoForbiddenRegions(next) }
      }
    }
    draft.edit(update)
    setSyncError('')
    render()
  }

  function editText(target: TextTarget | null) {
    setEditing(target)
    if (!target) return
    setSettingsOpen(false)
    setDraw(false)
    setForbiddenMode(false)
    if (target.kind === 'note') {
      setNoteId(target.id)
      setPane('notes')
    } else {
      setQuestionId(target.id)
      setPane('subjective')
    }
  }

  function updateText(target: TextTarget, html: string) {
    const update = editSheetText(draft.value, target, html)
    if (update) return change(update)
    setEditing(null)
    message.warning('请核对文字对应的题区或版面位置后重新编辑')
  }

  function updateTextMeta(target: TextTarget, meta: QuestionMetaPatch) {
    const update = applyQuestionMeta(draft.value, target, meta)
    if (update) change(update)
  }

  const layoutKey = subjectiveLayoutKey(value)
  async function arrange(source: Template, signal?: AbortSignal) {
    if (source.external_sheet) return draft.value
    const seq = ++layoutSeq.current
    const key = subjectiveLayoutKey(source)
    setLayoutBusy(true)
    try {
      const result = await request<{ value: Template }>('/templates/subjective-layout?strict=false', {
        method: 'POST',
        body: JSON.stringify(source),
        signal,
      })
      if (signal?.aborted || seq !== layoutSeq.current || subjectiveLayoutKey(draft.value) !== key) return draft.value
      const arranged = new Map(result.value.questions.map(q => [q.id, q.regions]))
      let next = uniformSubjectiveWidths({
        ...draft.value,
        questions: draft.value.questions.map(q => ({ ...q, regions: arranged.get(q.id) ?? q.regions })),
      })
      if (next.auto_forbidden_regions || (next.forbidden_regions || []).some(r => r.auto)) {
        next = { ...next, forbidden_regions: syncAutoForbiddenRegions(next) }
      }
      lastLayout.current = subjectiveLayoutKey(next)
      setLayoutError('')
      if (JSON.stringify(next.questions) !== JSON.stringify(draft.value.questions) || JSON.stringify(next.print_notes) !== JSON.stringify(draft.value.print_notes) || JSON.stringify(next.forbidden_regions) !== JSON.stringify(draft.value.forbidden_regions)) {
        draft.edit({ questions: next.questions, print_notes: next.print_notes, forbidden_regions: next.forbidden_regions })
        render()
      }
      const target = editingRef.current
      if (target?.kind === 'question') {
        const region = next.questions.find(q => q.id === target.id)?.regions[target.index]
        if (region) setPage(region.page)
      }
      return next
    } finally {
      if (seq === layoutSeq.current) setLayoutBusy(false)
    }
  }

  useEffect(() => {
    if (readOnly || saving || !dirty || !value.auto_subjective_layout || !value.questions.some(q => q.type === 'subjective') || layoutKey === lastLayout.current) {
      setLayoutBusy(false)
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void arrange(draft.value, controller.signal).catch(error => {
        if (!controller.signal.aborted) setLayoutError((error as Error).message)
      })
    }, 500)
    const paperPromptText = [
    '请读取我上传的原卷（PDF/Word/图片），输出可直接用于系统自动排版答题卡的 JSON（仅输出一段合法 JSON，不要附加 Markdown 解释）：',
    '```json',
    JSON.stringify({
      title: value.name || '考试答题卡',
      paper: 'A4',
      sides: 2,
      candidate_length: 9,
      questions: [
        { type: 'single', number: 1, options: 4, points: 3 },
        { type: 'multiple', number: 9, options: 4, points: 6 },
        { type: 'subjective', number: 11, points: 12, writing: 'lines', lines: 5 },
        { type: 'subjective', number: 12, points: 14, writing: 'rich', content_html: '<p>12.(1)<span data-answer-line="26" style="width: 26mm">&nbsp;</span></p>' },
      ],
    }, null, 2),
    '```',
    '说明：',
    '1. paper 可选 "A4" 或 "A3"（A3 可设 sheet_columns: 2 或 3），sides 为 1 或 2。',
    '2. 客观题 type 为 "single"（单选）或 "multiple"（多选），填写 number、options（3–7）、points。',
    '3. 主观大题 type 为 "subjective"，按整道大题合并为一个对象，writing 支持 "lines"（配 lines 1–32）、"blank"（空白区）、"blanks"（短横线，配 blank_widths）、"essay"（作文格，配 characters 与可选 cell_size 4–20）或 "rich"（配 content_html）。',
  ].join('\n')

  async function applyPaperJson() {
    if (!paperJson.trim() || paperBusy) return
    let spec: unknown
    try {
      const cleaned = paperJson.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
      spec = JSON.parse(cleaned)
    } catch {
      message.error('JSON 格式无效，请检查后重试')
      return
    }
    setPaperBusy(true)
    try {
      const res = await send<{ teacher_template: TeacherTemplateRow; warnings?: string[] }>(
        `/teacher-templates/${row.id}/paper-layout`,
        { expected_version: draft.row.version, spec },
      )
      draft.receive(res.teacher_template)
      onUpdated(res.teacher_template)
      render()
      setPaperOpen(false)
      setPaperJson('')
      message.success(res.warnings?.length ? `已按原卷生成题卡（${res.warnings[0]}）` : '已按原卷生成题卡草稿，请在画布核对')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setPaperBusy(false)
    }
  }

  return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [layoutKey, readOnly, saving, dirty])

  async function perform(action: 'sync' | 'save' | 'submit' | 'confirm' | 'revise' | 'adopt') {
    if (writing.current || draft.conflicts.length || draft.row.version !== row.version) return
    const quiet = action === 'sync'
    writing.current = true
    if (quiet) setSyncing(true)
    else setSaving(true)
    setSyncError('')
    try {
      if (action === 'revise') {
        const revision = await send<TeacherTemplateRow>(path + '/revise', {
          expected_version: row.version,
          ...(draft.dirty ? { pending: teacherChanges(draft.value) } : {}),
        })
        if (mounted.current) {
          draft.discard()
          render()
          onOpen(revision)
        }
        return
      }
      if (draft.dirty) {
        if (!draft.row.can_edit) return
        if (!quiet && draft.value.auto_subjective_layout && draft.value.questions.some(q => q.type === 'subjective')) {
          try { await arrange(draft.value) } catch { /* allow saving drafts with layout conflicts */ }
        }
        const sent = draft.value
        const saved = await send<TeacherTemplateRow>(path, {
          ...teacherChanges(sent), expected_version: draft.row.version,
        }, 'PUT')
        if (!mounted.current) return
        draft.acknowledge(sent, saved)
        onUpdated(saved)
        render()
        if (draft.dirty) return
      }
      if (quiet) return
      if (action === 'save') {
        message.success(row.status === 'submitted' ? '已更新管理员收到的题卡' : '题卡已保存')
      } else if (action === 'adopt') {
        onAdopt(draft.row)
      } else {
        const latest = await send<TeacherTemplateRow>(path + '/' + action, { expected_version: draft.row.version })
        if (!mounted.current) return
        draft.receive(latest)
        onUpdated(latest)
        render()
        message.success(action === 'confirm' ? '已确认当前版本' : '已推送，等待管理员查看')
      }
    } catch (error) {
      if (!mounted.current) return
      if (error instanceof ApiError && error.status === 409) {
        const latest = await request<TeacherTemplateRow>(path).catch(() => null)
        if (!mounted.current) return
        if (latest && latest.version > draft.row.version) {
          draft.receive(latest)
          onUpdated(latest)
          render()
          if (!quiet) message.warning('题卡已更新，请核对后再操作')
          return
        }
      }
      if (quiet) setSyncError((error as Error).message)
      else message.error((error as Error).message)
    } finally {
      writing.current = false
      if (mounted.current) {
        setSaving(false)
        setSyncing(false)
      }
    }
  }

  useEffect(() => {
    if (!collaborative || !dirty || readOnly || busy || layoutBusy || syncError) return
    const timer = setTimeout(() => void perform('sync'), 650)
    const paperPromptText = [
    '请读取我上传的原卷（PDF/Word/图片），输出可直接用于系统自动排版答题卡的 JSON（仅输出一段合法 JSON，不要附加 Markdown 解释）：',
    '```json',
    JSON.stringify({
      title: value.name || '考试答题卡',
      paper: 'A4',
      sides: 2,
      candidate_length: 9,
      questions: [
        { type: 'single', number: 1, options: 4, points: 3 },
        { type: 'multiple', number: 9, options: 4, points: 6 },
        { type: 'subjective', number: 11, points: 12, writing: 'lines', lines: 5 },
        { type: 'subjective', number: 12, points: 14, writing: 'rich', content_html: '<p>12.(1)<span data-answer-line="26" style="width: 26mm">&nbsp;</span></p>' },
      ],
    }, null, 2),
    '```',
    '说明：',
    '1. paper 可选 "A4" 或 "A3"（A3 可设 sheet_columns: 2 或 3），sides 为 1 或 2。',
    '2. 客观题 type 为 "single"（单选）或 "multiple"（多选），填写 number、options（3–7）、points。',
    '3. 主观大题 type 为 "subjective"，按整道大题合并为一个对象，writing 支持 "lines"（配 lines 1–32）、"blank"（空白区）、"blanks"（短横线，配 blank_widths）、"essay"（作文格，配 characters 与可选 cell_size 4–20）或 "rich"（配 content_html）。',
  ].join('\n')

  async function applyPaperJson() {
    if (!paperJson.trim() || paperBusy) return
    let spec: unknown
    try {
      const cleaned = paperJson.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
      spec = JSON.parse(cleaned)
    } catch {
      message.error('JSON 格式无效，请检查后重试')
      return
    }
    setPaperBusy(true)
    try {
      const res = await send<{ teacher_template: TeacherTemplateRow; warnings?: string[] }>(
        `/teacher-templates/${row.id}/paper-layout`,
        { expected_version: draft.row.version, spec },
      )
      draft.receive(res.teacher_template)
      onUpdated(res.teacher_template)
      render()
      setPaperOpen(false)
      setPaperJson('')
      message.success(res.warnings?.length ? `已按原卷生成题卡（${res.warnings[0]}）` : '已按原卷生成题卡草稿，请在画布核对')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setPaperBusy(false)
    }
  }

  return () => clearTimeout(timer)
  }, [value, row.version, collaborative, dirty, readOnly, busy, layoutBusy, syncError])

  function startRevision() {
    modal.confirm({
      title: isRevision ? '发起协作修订？' : '创建副本后修改？',
      content: [
        isRevision ? '全员确认并重新推送后，管理员会收到更新。此前的推送仍可审核。' : '原件保留，修改副本后需重新推送给管理员。',
        dirty ? '将带入本地未保存的修改。' : '',
      ].join(''),
      okText: isRevision ? '发起修订' : '创建副本',
      onOk: () => perform('revise'),
    })
  }

  function select(id: string, edit = false, targetPage?: number) {
    setEditing(null)
    setQuestionId(id)
    setForbiddenMode(false)
    const q = value.questions.find(item => item.id === id)
    if (q) {
      setPane(q.type === 'subjective' ? 'subjective' : 'objective')
      if (q.choice_group) setSelectedGroupId(q.choice_group)
      setDraw(false)
      if (targetPage) setPage(targetPage)
      else if (q.regions[0]) setPage(q.regions[0].page)
    } else if (targetPage) {
      setPage(targetPage)
    }
    if (edit) setSettingsOpen(true)
  }

  function patchQuestion(patch: Partial<Question>) {
    if (!question) return
    if (patch.number && value.questions.some(q => q.id !== question.id && questionNumbers(q).some(n => questionNumberStr(n) === questionNumberStr(patch.number)))) {
      message.warning('题号重复，已在画布高亮标注')
    }
    const updated = value.questions.map(q => (q.id === question.id ? { ...q, ...patch } : q))
    const heightRelevant = 'lines' in patch || 'line_spacing' in patch || 'line_fill' in patch || 'note' in patch || 'style' in patch || 'cell_size' in patch || 'image_asset_id' in patch || 'image_height' in patch || 'content_html' in patch
    const nextTemplate = heightRelevant ? syncSubjectiveQuestionHeights({ ...value, questions: updated }, new Set([question.id])) : { ...value, questions: updated }
    change({ questions: nextTemplate.questions })
    if (patch.type) setPane(patch.type === 'subjective' ? 'subjective' : 'objective')
  }

  function combine() {
    const targets = mergeIds.filter(id => {
      const q = value.questions.find(item => item.id === id)
      return q && q.type === 'subjective' && !q.parts && !q.print_parts && !q.group_items?.length
    })
    try {
      const plan = planSubjectiveGroupMerge(value, targets)
      const q = plan.question
      modal.confirm({
        title: `合并为单框主观题组 ${questionLabel(q)}？`,
        content: `合并后共 ${q.points} 分，可在框内统一编辑内容并整框拖动；阅卷分配池中支持统一给分或灵活拆合给分。`,
        onOk: () => {
          const questions = plan.apply(draft.value)
          if (!questions || !draft.row.can_edit || draft.conflicts.length) {
            message.warning('题卡已更新，请重新核对要合并的题目')
            return
          }
          change({ questions })
          setQuestionId(q.id)
          setMergeIds([])
          setDraw(false)
          if (q.regions[0]) setPage(q.regions[0].page)
        },
      })
    } catch (e) {
      message.warning((e as Error).message)
    }
  }

  function handleCreateSubjective(q: Question) {
    const nextList = [...value.questions, q]
    const synced = syncSubjectiveQuestionHeights({ ...value, questions: nextList }, new Set([q.id]))
    change({ questions: synced.questions })
    setAddSubOpen(false)
    setEditing(null)
    setQuestionId(q.id)
    setDraw(false)
    setForbiddenMode(false)
    const created = synced.questions.find(item => item.id === q.id)
    if (created?.regions[0]) setPage(created.regions[0].page)
  }

  const question = value.questions.find(q => q.id === questionId)
  const subjective = value.questions.filter(q => q.type === 'subjective').sort((a, b) => compareQuestionNumbers(a.number, b.number))
  const validSubIds = mergeIds.filter(id => subjective.some(q => q.id === id))
  const scoreableIds = validSubIds.filter(id => {
    const item = subjective.find(q => q.id === id)
    return item && !item.parts && !item.group_items?.length && !item.scoring_points?.length
  })
  const mergeableIds = scoreableIds.filter(id => {
    const item = subjective.find(q => q.id === id)
    return item && !item.print_parts && isMajorQuestionNumber(item.number)
  })
  const notes = value.print_notes || []
  const note = notes.find(n => n.id === noteId && n.page === page)
  const total = value.questions.reduce((sum, q) => sum + Number(q.points || 0), 0)
  const meta = statusMeta[row.status] || { label: row.status, color: 'default' }
  const isTech = ([value.subject_name, row.subject_name, row.target_subject_name].some(isTechnologySubject) || Boolean(value.subject_sections?.length))
  const techAnalysis = useMemo(() => analyzeSubjectSections(value), [value])

  const setup = (
    <div className="editor-section">
      <Form layout="vertical" disabled={readOnly || saving}>
        <div className="editor-group">
          <div className="editor-group-title">基本信息</div>
          <Form.Item label="题卡标题">
            <Input value={value.name} onChange={e => change({ name: e.target.value })} />
          </Form.Item>
          <Form.Item label="学科">
            <TagPicker
              compact
              allowCustom
              allowClear
              disabled={readOnly || saving}
              value={value.subject_name}
              maxLength={40}
              options={subjectOptions}
              customPlaceholder="点击学科标签快速填充或自定义输入"
              onChange={v => {
                change({ subject_name: v || '' })
              }}
            />
          </Form.Item>
          <Form.Item label="内部链接">
            <Space.Compact style={{ width: '100%' }}>
              <Input readOnly value={row.internal_link} />
              <Button icon={<CopyOutlined />} onClick={onCopyLink}>
                复制
              </Button>
            </Space.Compact>
          </Form.Item>
          <Form.Item label="制卡说明">
            <Input.TextArea
              rows={2}
              maxLength={2000}
              value={value.description}
              onChange={e => {
                change({ description: e.target.value })
              }}
            />
          </Form.Item>
          <Form.Item label="副标题">
            <Input placeholder="选填，显示在主标题下方" value={value.subtitle || ''} onChange={e => change({ subtitle: e.target.value })} />
          </Form.Item>
        </div>
        <div className="editor-group">
          <div className="editor-group-title">纸张与排版</div>
          <div className="editor-form-grid">
            <Form.Item label="纸张">
              <TagPicker
                compact
                disabled={readOnly || saving}
                value={value.paper}
                options={[{ label: 'A4 纵向', value: 'A4' }, { label: 'A3 横向', value: 'A3' }]}
                onChange={paper => paper && change({ paper, sheet_columns: paper === 'A3' ? 2 : 1, layout_version: 3 })}
              />
            </Form.Item>
            <Form.Item label="面数">
              <TagPicker
                compact
                disabled={readOnly || saving}
                value={value.sides}
                options={[{ label: '单面', value: 1 }, { label: '双面', value: 2 }]}
                onChange={sides => {
                  if (!sides) return
                  if (sides === 1 && (value.questions.some(q => q.regions.some(r => r.page === 2)) || notes.some(n => n.page === 2) || (value.forbidden_regions || []).some(r => r.page === 2))) {
                    message.warning('背面已有答题区域，请先调整后再改为单面')
                    return
                  }
                  change({ sides })
                  setPage(1)
                }}
              />
            </Form.Item>
          </div>
          {value.paper === 'A3' && (
            <Form.Item label="题卡分栏模板" extra="内容依次续排到下一栏、下一面；改变模板后请重新排布客观题。">
              <Select
                value={value.sheet_columns || 2}
                options={[{ label: '2×2 · 正反面各2栏', value: 2 }, { label: '3×3 · 正反面各3栏', value: 3 }]}
                onChange={sheet_columns => change({ sheet_columns, layout_version: 3 })}
              />
            </Form.Item>
          )}
          <Form.Item label="分栏底版">
            <Select
              value={value.column_frame ? 'framed' : 'classic'}
              options={[{ label: '整栏圆角框与边缘提示', value: 'framed' }, { label: '逐题圆角框', value: 'classic' }]}
              onChange={v => change({ column_frame: v === 'framed' })}
            />
          </Form.Item>
          <Text type="secondary" style={{ fontSize: 12 }}>标题、版面文字、题号、主观题字体大小与安全留白请在「版面」选项卡统一设置。</Text>
        </div>
        <div className="editor-group">
          <div className="editor-group-title">考号、须知与底图</div>
          <Form.Item label="准考证号位数">
            <InputNumber min={1} max={11} value={value.candidate_length} onChange={length => change({ candidate_length: length || 9 })} />
          </Form.Item>
          <Form.Item label="内置须知" extra="标准模板保留条形码核对及错区扣分说明；扣分文字仅用于印刷说明，不自动扣分。">
            <Select
              value={value.notice_template || 'none'}
              options={[{ label: '标准模板 · 考生禁填、注意事项与填涂样例', value: 'standard-v1' }, { label: '不添加', value: 'none' }]}
              onChange={notice_template => change({ notice_template })}
            />
          </Form.Item>
          <div className="editor-toolbar-row">
            <Upload
              disabled={readOnly}
              accept="image/*"
              showUploadList={false}
              beforeUpload={async file => {
                const data = new FormData()
                data.append('file', file)
                try {
                  const asset = await request<Row>('/assets', { method: 'POST', body: data })
                  const pageW = value.paper === 'A3' ? 420 : 210
                  const defaultBox = { x: 12, y: page === 1 ? 100 : 34, width: pageW - 24, height: page === 1 ? 165 : 225 }
                  change({ background_assets: { ...value.background_assets, [String(page)]: asset.id }, background_boxes: { ...value.background_boxes, [String(page)]: defaultBox } })
                  setForbiddenMode(false)
                  message.success('当前面底图已导入，可在画布上自由拖动和缩放')
                } catch (e) {
                  message.error((e as Error).message)
                }
                return false
              }}
            >
              <Button disabled={readOnly || saving}>导入当前面题卡底图</Button>
            </Upload>
            {value.background_assets?.[String(page)] && !readOnly && (
              <>
                <Button
                  disabled={saving}
                  onClick={() => {
                    const pageW = value.paper === 'A3' ? 420 : 210
                    change({ background_boxes: { ...value.background_boxes, [String(page)]: { x: 0, y: 0, width: pageW, height: 297 } } })
                  }}
                >
                  铺满整页
                </Button>
                <Button
                  danger
                  disabled={saving}
                  onClick={() => {
                    const nextAssets = { ...value.background_assets }
                    delete nextAssets[String(page)]
                    const nextBoxes = { ...value.background_boxes }
                    delete nextBoxes[String(page)]
                    change({ background_assets: nextAssets, background_boxes: nextBoxes })
                  }}
                >
                  移除底图
                </Button>
              </>
            )}
          </div>
        </div>
      </Form>
    </div>
  )

  const paperPromptText = [
    '请读取我上传的原卷（PDF/Word/图片），输出可直接用于系统自动排版答题卡的 JSON（仅输出一段合法 JSON，不要附加 Markdown 解释）：',
    '```json',
    JSON.stringify({
      title: value.name || '考试答题卡',
      paper: 'A4',
      sides: 2,
      candidate_length: 9,
      questions: [
        { type: 'single', number: 1, options: 4, points: 3 },
        { type: 'multiple', number: 9, options: 4, points: 6 },
        { type: 'subjective', number: 11, points: 12, writing: 'lines', lines: 5 },
        { type: 'subjective', number: 12, points: 14, writing: 'rich', content_html: '<p>12.(1)<span data-answer-line="26" style="width: 26mm">&nbsp;</span></p>' },
      ],
    }, null, 2),
    '```',
    '说明：',
    '1. paper 可选 "A4" 或 "A3"（A3 可设 sheet_columns: 2 或 3），sides 为 1 或 2。',
    '2. 客观题 type 为 "single"（单选）或 "multiple"（多选），填写 number、options（3–7）、points。',
    '3. 主观大题 type 为 "subjective"，按整道大题合并为一个对象，writing 支持 "lines"（配 lines 1–32）、"blank"（空白区）、"blanks"（短横线，配 blank_widths）、"essay"（作文格，配 characters 与可选 cell_size 4–20）或 "rich"（配 content_html）。',
  ].join('\n')

  async function applyPaperJson() {
    if (!paperJson.trim() || paperBusy) return
    let spec: unknown
    try {
      const cleaned = paperJson.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
      spec = JSON.parse(cleaned)
    } catch {
      message.error('JSON 格式无效，请检查后重试')
      return
    }
    setPaperBusy(true)
    try {
      const res = await send<{ teacher_template: TeacherTemplateRow; warnings?: string[] }>(
        `/teacher-templates/${row.id}/paper-layout`,
        { expected_version: draft.row.version, spec },
      )
      draft.receive(res.teacher_template)
      onUpdated(res.teacher_template)
      render()
      setPaperOpen(false)
      setPaperJson('')
      message.success(res.warnings?.length ? `已按原卷生成题卡（${res.warnings[0]}）` : '已按原卷生成题卡草稿，请在画布核对')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setPaperBusy(false)
    }
  }

  return (
    <div className="template-workspace teacher-template-design-page">
      <Card className="template-action-bar" size="small">
        <div className="template-actions">
          <Space wrap>
            <Button icon={<ArrowLeftOutlined />} disabled={saving} onClick={onBack}>返回列表</Button>
            <Tag color={meta.color}>{meta.label}</Tag>
            {management && row.status === 'draft' && readOnly && <Tag>只读预览</Tag>}
            {management && !collaborative && <Tag icon={<BookOutlined />}>制作教师：{row.owner_name}</Tag>}
          </Space>
          <Space wrap>
            <Text type="secondary">{value.questions.length} 题 · {total} 分</Text>
            <AnswerStatusTag
              template={value}
              compact
              onClick={() => {
                if (value.external_sheet) setAnswersDrawerOpen(true)
                else setPane('answers')
              }}
            />
            {value.external_sheet && isTech && (
              <Button onClick={() => setSpecialDrawerOpen(true)}>
                技术分科
              </Button>
            )}
            {!readOnly && !value.external_sheet && (
              <Button icon={<FileTextOutlined />} disabled={busy} onClick={() => setPaperOpen(true)}>
                原卷制作
              </Button>
            )}
            {syncing ? <Tag color="processing">同步中</Tag> : dirty ? <Tag color="orange">未保存修改</Tag>
              : collaborative && row.can_edit && <Tag color="green">已同步</Tag>}
            <Button icon={<CopyOutlined />} onClick={onCopyLink}>
              复制内部链接
            </Button>
            <Button
              icon={<DownloadOutlined />}
              disabled={dirty}
              onClick={() => void download(`/teacher-templates/${row.id}/pdf`, `${value.name}.pdf`).catch(e => message.error((e as Error).message))}
            >
              导出 PDF
            </Button>
            {!readOnly && (
              <Button icon={<SaveOutlined />} disabled={syncing} loading={saving} onClick={() => void perform('save')}>
                {row.status === 'submitted' ? '保存并更新推送' : '保存'}
              </Button>
            )}
            {!management && collaborative && row.can_edit && (!row.has_confirmed || dirty) && (
              <Button type="primary" disabled={busy || layoutBusy} onClick={() => void perform('confirm')}>确认完成</Button>
            )}
            {!management && row.can_edit && !pending && (!collaborative || (allConfirmed && !dirty)) && (
              <Button type="primary" disabled={busy || layoutBusy} onClick={() => void perform('submit')}>
                推送给管理员
              </Button>
            )}
            {row.can_revise && (
              <Button type="primary" disabled={busy} onClick={startRevision}>
                {isRevision ? '发起修订' : '创建副本修改'}
              </Button>
            )}
            {management && row.status === 'reviewing' && (
              <Button disabled={busy || dirty} onClick={() => onReject(row)}>退回修改</Button>
            )}
            {management && row.can_adopt && (
              <Button type="primary" icon={<CheckCircleOutlined />} disabled={busy || layoutBusy} onClick={() => void perform('adopt')}>
                采用到考试题卡
              </Button>
            )}
          </Space>
        </div>
      </Card>

      {collaborative && (
        <Card size="small">
          <Space direction="vertical" size={6}>
            <Space wrap size={[4, 6]}>
              <Text strong>协作制卡 · 已确认 {row.confirmed_ids.length}/{authors.length}</Text>
              {authors.map((id, index) => (
                <Tag key={id} color={row.confirmed_ids.includes(id) ? 'green' : 'default'}>
                  {row.confirmed_ids.includes(id) && <CheckCircleOutlined />} {row.author_names[index]}
                </Tag>
              ))}
            </Space>
            {row.can_edit && <Text type="secondary">
              {allConfirmed && !dirty ? '全员已确认，任一人可推送。修改内容后需全员重新确认。'
                : '修改会自动同步并清空已有确认。全员确认后，任一人可推送给管理员。'}
            </Text>}
          </Space>
        </Card>
      )}
      {conflicts.length > 0 && <DraftConflictReview conflicts={conflicts} disabled={saving || syncing} onResolve={choices => {
        draft.resolve(choices)
        setSyncError('')
        render()
      }} />}
      {syncError && <Alert type="error" showIcon message="修改尚未同步" description={syncError}
        action={<Button disabled={readOnly || busy} onClick={() => void perform('sync')}>重试</Button>} />}
      {row.target_project_name && (
        <Alert type="info" showIcon
          message={`管理员 ${row.assigned_by_name || ''} 下发的制卡任务：${[row.target_project_name, row.target_grade_name, row.target_subject_name, row.target_group_name].filter(Boolean).join(' · ')}`}
          description={row.description || undefined}
        />
      )}
      {row.status === 'rejected' && row.review_note && (
        <Alert type="warning" showIcon message={`管理员退回意见：${row.review_note}`} />
      )}
      {row.status === 'superseded' && <Alert type="info" showIcon message="这份题卡已有新版本，请在制卡列表中查看新版。" />}
      {management && row.status === 'submitted' && <Alert type="info" showIcon message="教师已推送题卡，等待管理员查看。"
        action={<Button disabled={busy || dirty} onClick={onReview}>开始审核</Button>} />}
      {!management && row.status === 'submitted' && !collaborative && (
        <Alert type="info" showIcon message="管理员确认查看前，保存会同步更新待审核的题卡。锁定后如需继续修改，可创建副本。" />
      )}
      {!management && row.can_revise && <Alert type={dirty ? 'warning' : 'info'} showIcon
        message={isRevision ? '已推送，当前版本已锁定。发起修订后可继续共同编辑。'
          : `当前题卡${row.status === 'approved' ? '已采用' : '已审核-待采用'}，请创建副本修改后重新推送。`}
        description={dirty ? '本地还有未保存的修改，可带入新草稿。' : undefined}
        action={dirty && <Button disabled={busy} onClick={() => modal.confirm({
          title: '放弃本地修改并查看服务器版本？', onOk: () => { draft.discard(); render() },
        })}>放弃本地修改</Button>} />}
      {layoutError && (
        <div className="template-compact-alert is-warn">
          <span>排版提示：{layoutError}</span>
          <Button size="small" disabled={readOnly || layoutBusy} onClick={() => void arrange(draft.value).catch(error => setLayoutError((error as Error).message))}>
            重新排版
          </Button>
        </div>
      )}

      {value.external_sheet ? (
        <CompatibleTemplateEditor
          key={value.id}
          value={value}
          disabled={saving}
          readOnly={readOnly || saving}
          persistedVersion={true}
          compatibleEndpoint={`/teacher-templates/${row.id}/compatible`}
          trialEndpoint={`/teacher-templates/${row.id}/compatible/trial`}
          enableAiSession={false}
          onTrialSaved={payload => {
            const updated = payload?.teacher_template as TeacherTemplateRow | undefined
            if (updated) {
              draft.receive(updated)
              onUpdated(updated)
              render()
            }
          }}
          change={patch => change(patch)}
          flush={async () => {
            await perform('save')
            return draft.value
          }}
          settings={id => select(id, true)}
        />
      ) : (
      <div className="template-workbench">
        <Card className="template-config">
          <Tabs
            tabBarGutter={12}
            activeKey={pane}
            onChange={key => {
              setEditing(null)
              setPane(key)
              setForbiddenMode(false)
              setDraw(false)
              if (key === 'subjective' && question?.type !== 'subjective') setQuestionId(subjective[0]?.id || '')
            }}
            items={[
              { key: 'setup', label: '底版', children: setup },
              { key: 'layout', label: '版面', children: <TemplateLayoutPanel value={value} disabled={readOnly || saving} onChange={patch => change(patch)} /> },
              {
                key: 'objective',
                label: '选择题',
                children: (
                  <ObjectiveEditor
                    value={value}
                    page={page}
                    readOnly={readOnly || saving}
                    selected={questionId}
                    selectedGroup={selectedGroupId}
                    onChangeTemplate={patch => change(patch)}
                    onSelect={(id, targetPage) => select(id, false, targetPage)}
                    onSelectGroup={(gid, targetPage) => {
                      setSelectedGroupId(gid)
                      if (targetPage) setPage(targetPage)
                    }}
                    onEdit={id => select(id, true)}
                  />
                ),
              },
              {
                key: 'subjective',
                label: '主观题',
                children: (
                  <div className="editor-section">
                    <Space wrap size={6}>
                      <Switch
                        size="small"
                        aria-label="题区随内容自动调整"
                        disabled={readOnly || saving || !!value.external_sheet}
                        checked={!!value.auto_subjective_layout}
                        onChange={auto_subjective_layout => change({ auto_subjective_layout })}
                      />
                      <Text style={{ fontSize: 12 }}>自动排版</Text>
                      <Switch
                        size="small"
                        aria-label="自动截断跨页"
                        disabled={readOnly || saving || !!value.external_sheet}
                        checked={!!value.auto_split_across_pages}
                        onChange={auto_split_across_pages => change({ auto_split_across_pages })}
                      />
                      <Text style={{ fontSize: 12 }}>自动截断跨页</Text>
                      <Button
                        size="small"
                        type={value.auto_forbidden_regions ? 'primary' : 'default'}
                        disabled={readOnly || saving || !!value.external_sheet}
                        onClick={() => change({ auto_forbidden_regions: !value.auto_forbidden_regions })}
                      >
                        {value.auto_forbidden_regions ? '自动禁答区：开' : '自动添加禁答区'}
                      </Button>
                      <Button size="small" disabled={readOnly || saving || layoutBusy || !!value.external_sheet} loading={layoutBusy} onClick={() => void arrange(draft.value).catch(error => setLayoutError((error as Error).message))}>
                        按内容排版
                      </Button>
                      <Button size="small" type="primary" icon={<PlusOutlined />} disabled={readOnly || saving} onClick={() => setAddSubOpen(true)}>
                        {value.sides === 2 ? `添加主观题（${page === 2 ? '背面' : '正面'}）` : '添加主观题'}
                      </Button>
                      <SubjectiveGroupBar
                        template={value}
                        page={page}
                        disabled={readOnly || saving}
                        onApplyQuestions={questions => change({ questions })}
                        onSelectQuestion={(id, targetPage) => select(id, false, targetPage)}
                      />
                    </Space>
                    {question?.type === 'subjective' && !question.parts && !question.print_parts && (
                      <div className="subj-note-quick">
                        <Space wrap style={{ justifyContent: 'space-between', width: '100%' }}>
                          <Text style={{ fontSize: 12 }}>第 {question.print_label || questionLabel(question)} 题说明文字</Text>
                          <Checkbox
                            disabled={readOnly || saving}
                            checked={question.show_number !== false}
                            onChange={e => patchQuestion({ show_number: e.target.checked })}
                          >
                            显示系统题号
                          </Checkbox>
                        </Space>
                        <Input
                          size="small"
                          allowClear
                          maxLength={500}
                          disabled={readOnly || saving}
                          placeholder="渲染在题框顶部（如：本小题满分12分）"
                          value={question.note || ''}
                          onChange={e => patchQuestion({ note: e.target.value })}
                        />
                      </div>
                    )}
                    {!readOnly && validSubIds.length > 0 && (
                      <div className="question-batch-bar">
                        <Space wrap size={6}>
                          <Text style={{ fontSize: 12 }}>已选 {validSubIds.length} 题</Text>
                          <InputNumber
                            size="small"
                            min={0.01}
                            precision={2}
                            value={subBatchPoints}
                            onChange={setSubBatchPoints}
                            style={{ width: 64 }}
                            aria-label="主观题批量分值"
                          />
                          <Button
                            size="small"
                            onClick={() => {
                              if (subBatchPoints == null || subBatchPoints <= 0) return
                              const ids = new Set(scoreableIds)
                              change({ questions: value.questions.map(q => (ids.has(q.id) ? { ...q, points: subBatchPoints } : q)) })
                              message.success('已批量更新分值')
                            }}
                          >
                            设分
                          </Button>
                          <Button size="small" disabled={saving || mergeableIds.length < 2} onClick={combine}>
                            合并为题组
                          </Button>
                          <Popconfirm
                            title={`删除选中的 ${validSubIds.length} 道主观题？`}
                            onConfirm={() => {
                              const ids = new Set(validSubIds)
                              change({ questions: value.questions.filter(q => !ids.has(q.id)) })
                              setMergeIds([])
                              if (ids.has(questionId)) setQuestionId('')
                            }}
                          >
                            <Button size="small" danger>删除</Button>
                          </Popconfirm>
                          <Button size="small" type="text" onClick={() => setMergeIds([])}>取消</Button>
                        </Space>
                      </div>
                    )}
                    <Table<Question>
                      columnChooser={false}
                      exportable={false}
                      rowSelection={readOnly ? undefined : { columnWidth: 32, selectedRowKeys: validSubIds, onChange: keys => setMergeIds(keys.map(String)) }}
                      rowClassName={q => (q.id === questionId ? 'selected-question-row' : '')}
                      onRow={q => ({
                        onClick: () => {
                          setEditing(null)
                          setQuestionId(q.id)
                          setDraw(false)
                          if (q.regions.length) setPage(q.regions[0].page)
                        },
                      })}
                      rowKey="id"
                      size="small"
                      dataSource={subjective}
                      pagination={subjective.length > 50 ? { defaultPageSize: 50, size: 'small' } : false}
                      locale={{ emptyText: <Empty description="点击「添加主观题」在当前面创建答题区" /> }}
                      columns={[
                        {
                          title: '题号',
                          width: 108,
                          render: (_, q) => (
                            <Space size={4}>
                              <span>{questionLabel(q)}</span>
                              {!!q.group_items?.length && (
                                <Tag color="blue" style={{ marginInlineEnd: 0, fontSize: 11, paddingInline: 4, lineHeight: '16px' }}>题组</Tag>
                              )}
                              {!!q.scoring_points?.length && (
                                <Tag color="cyan" style={{ marginInlineEnd: 0, fontSize: 11, paddingInline: 4, lineHeight: '16px' }}>{q.scoring_points.length}分点</Tag>
                              )}
                              {q.regions.length ? (
                                <Tag style={{ marginInlineEnd: 0, fontSize: 11, paddingInline: 4, lineHeight: '16px' }}>
                                  {[...new Set(q.regions.map(r => (r.page === 1 ? '正' : '背')))].join('/')}
                                </Tag>
                              ) : (
                                <Tag color="orange" style={{ marginInlineEnd: 0, fontSize: 11, paddingInline: 4, lineHeight: '16px' }}>待框选</Tag>
                              )}
                            </Space>
                          ),
                        },
                        {
                          title: '分值',
                          width: 76,
                          render: (_, q) => (
                            <InputNumber
                              size="small"
                              aria-label={'第' + q.number + '题分值'}
                              disabled={readOnly || saving || !!q.parts || !!q.group_items?.length || !!q.scoring_points?.length}
                              min={0.01}
                              precision={2}
                              value={q.points}
                              onClick={e => e.stopPropagation()}
                              onChange={points => {
                                if (points !== null) change({ questions: value.questions.map(item => (item.id === q.id ? { ...item, points } : item)) })
                              }}
                            />
                          ),
                        },
                        {
                          title: '',
                          width: 48,
                          render: (_, q) => (
                            <Button
                              size="small"
                              type="link"
                              style={{ paddingInline: 2 }}
                              onClick={e => {
                                e.stopPropagation()
                                select(q.id, true)
                              }}
                            >
                              设置
                            </Button>
                          ),
                        },
                      ]}
                    />
                  </div>
                ),
              },
              ...(isTech ? [{
                key: 'special',
                label: (
                  <Space size={4}>
                    <span>技术分科</span>
                  </Space>
                ),
                children: (
                  <SubjectSpecialSettings
                    template={value}
                    readOnly={readOnly || saving}
                    onChange={subject_sections => change({ subject_sections })}
                  />
                ),
              }] : []),
              {
                key: 'answers',
                label: (
                  <Space size={4}>
                    <span>设答案</span>
                    <AnswerStatusTag template={value} compact />
                  </Space>
                ),
                children: (
                  <AnswerKeyPanel
                    mode="local"
                    compact
                    template={value}
                    readOnly={readOnly || saving}
                    onChangeTemplate={patch => change(patch)}
                  />
                ),
              },
              {
                key: 'notes',
                label: '版面文字',
                children: (
                  <div className="editor-section">
                    <Button
                      size="small"
                      type="primary"
                      icon={<PlusOutlined />}
                      disabled={readOnly || saving}
                      onClick={() => {
                        const added = initialNoteRegion(value, page)
                        change({ print_notes: [...notes, added] })
                        setNoteId(added.id)
                        editText({ kind: 'note', id: added.id, index: 0 })
                      }}
                    >
                      添加版面文字
                    </Button>
                    <Text type="secondary" style={{ fontSize: 12 }}>版面文字横向占满所属栏、高度自动修剪。默认为「叠加态」，位于最顶层且不影响答题区；可按需切回独立占位。</Text>
                    {!!notes.filter(n => n.page === page).length && (
                      <Select
                        aria-label="当前面的文字框"
                        placeholder="选择文字框"
                        value={note?.id}
                        onChange={id => {
                          setEditing(null)
                          setNoteId(id)
                        }}
                        options={notes
                          .filter(n => n.page === page)
                          .map((n, i) => {
                            const preview = new DOMParser().parseFromString(n.html, 'text/html').body.textContent?.trim().slice(0, 30) || ('文字框 ' + (i + 1))
                            return { value: n.id, label: (isOverlayNote(n) ? '[叠加] ' : '[占位] ') + preview }
                          })}
                      />
                    )}
                    {note && (
                      <>
                        <div className="note-overlay-box">
                          <div className="note-overlay-row">
                            <span>叠加态（默认最顶层）</span>
                            <Switch
                              size="small"
                              aria-label="版面文字叠加态"
                              disabled={readOnly || saving}
                              checked={isOverlayNote(note)}
                              onChange={overlay => {
                                const nextNotes = notes.map(n => (n.id === note.id ? { ...n, overlay } : n))
                                const normalized = uniformSubjectiveWidths({ ...value, print_notes: nextNotes })
                                change({ print_notes: normalized.print_notes })
                              }}
                            />
                          </div>
                          <Text type="secondary" style={{ fontSize: 11.5 }}>{isOverlayNote(note) ? '处于最顶层且不影响答题区，可随意拖动覆盖。' : '独立占位：自动排版会避让此文字框。'}</Text>
                        </div>
                        <Button disabled={readOnly || saving} onClick={() => editText({ kind: 'note', id: note.id, index: 0 })}>
                          在题卡上编辑文字
                        </Button>
                        <Button
                          danger
                          disabled={readOnly || saving}
                          onClick={() => {
                            change({ print_notes: notes.filter(n => n.id !== note.id) })
                            setNoteId('')
                          }}
                        >
                          删除文字框
                        </Button>
                      </>
                    )}
                  </div>
                ),
              },
            ]}
          />
        </Card>

        <Card
          className="template-preview"
          title={pane === 'notes' ? '文字排版网格' : '题卡画布'}
          extra={
            <Space wrap>
              <Radio.Group
                size="small"
                value={page}
                onChange={event => {
                  setEditing(null)
                  setPage(event.target.value)
                }}
                options={Array.from({ length: value.sides }, (_, i) => ({ label: i === 0 ? '正面' : '背面', value: i + 1 }))}
              />
              {!readOnly && pane !== 'notes' && pane !== 'objective' && pane !== 'answers' && pane !== 'special' && pane !== 'layout' && (
                <Radio.Group
                  size="small"
                  value={forbiddenMode ? 'forbidden' : draw ? 'draw' : 'move'}
                  onChange={event => {
                    setEditing(null)
                    setForbiddenMode(event.target.value === 'forbidden')
                    setDraw(event.target.value === 'draw')
                  }}
                  options={[
                    { label: '移动位置', value: 'move' },
                    ...(pane === 'subjective' ? [{ label: '框选题区', value: 'draw' }] : []),
                    ...(pane === 'setup' ? [{ label: '禁答区', value: 'forbidden' }] : []),
                  ]}
                />
              )}
            </Space>
          }
        >
          <Paper
            editing={editing}
            onEdit={editText}
            onTextChange={updateText}
            onApplyMeta={updateTextMeta}
            noteMode={pane === 'notes'}
            bgMode={pane === 'setup' && !forbiddenMode}
            selectedNote={noteId}
            onNoteSelect={id => {
              setNoteId(id)
              const n = notes.find(item => item.id === id)
              if (n) setPage(n.page)
            }}
            onNoteRegion={(region, id) => {
              if (id) {
                change({ print_notes: notes.map(n => (n.id === id ? { ...n, ...region } : n)) })
                return
              }
              const added = { ...region, id: crypto.randomUUID(), html: '', overlay: true }
              change({ print_notes: [...notes, added] })
              setNoteId(added.id)
              editText({ kind: 'note', id: added.id, index: 0 })
            }}
            onNoteUpdate={(id, patch) => {
              const nextNotes = notes.map(n => (n.id === id ? { ...n, ...patch } : n))
              const normalized = uniformSubjectiveWidths({ ...value, print_notes: nextNotes })
              change({ print_notes: normalized.print_notes })
            }}
            onAutoFix={() => {
              const res = autoResolveTemplateIssues(draft.value)
              lastLayout.current = subjectiveLayoutKey(res.template)
              change({
                questions: res.template.questions,
                objective_groups: res.template.objective_groups,
                print_notes: res.template.print_notes,
                forbidden_regions: res.template.forbidden_regions,
              })
              setLayoutError('')
              message.success(res.summary.length ? `已自动处理：${res.summary.join('，')}` : '已同步全部题区尺寸与顺序')
            }}
            onBackgroundBox={(p, box) => change({ background_boxes: { ...value.background_boxes, [String(p)]: box } })}
            onQuestionImageBox={(id, box) => change({ questions: value.questions.map(q => (q.id === id ? { ...q, image_box: box } : q)) })}
            value={value}
            page={page}
            selected={questionId}
            selectedGroup={selectedGroupId}
            onSelectGroup={(gid, targetPage) => {
              setEditing(null)
              setSelectedGroupId(gid)
              setPane('objective')
              setForbiddenMode(false)
              setDraw(false)
              if (targetPage) setPage(targetPage)
            }}
            onMoveObjectiveGroup={(gid, target) => {
              const moved = moveObjectiveGroup(draft.value, gid, target)
              change({ objective_groups: moved.objective_groups, questions: moved.questions })
            }}
            draw={draw && !forbiddenMode && !question?.parts}
            forbiddenMode={forbiddenMode}
            onForbidden={forbidden_regions => change({ forbidden_regions })}
            readOnly={readOnly || saving}
            onSelect={(id, targetPage) => {
              setQuestionId(id)
              const q = value.questions.find(item => item.id === id)
              if (q) {
                setPane(q.type === 'subjective' ? 'subjective' : 'objective')
                if (q.choice_group) setSelectedGroupId(q.choice_group)
              }
              if (targetPage) setPage(targetPage)
            }}
            onRegion={(id, region, index) =>
              change({
                questions: value.questions.map(q =>
                  q.id === id ? { ...q, regions: index === undefined ? [...q.regions, region] : q.regions.map((r, i) => (i === index ? region : r)) } : q,
                ),
              })
            }
            onQuestionRegions={(id, regions) =>
              change({
                questions: value.questions.map(q => (q.id === id ? { ...q, regions } : q)),
              })
            }
            onBatchRegions={updates => {
              const byId = new Map<string, Map<number, typeof updates[number]['region']>>()
              for (const u of updates) {
                const m = byId.get(u.id) || new Map()
                m.set(u.index, u.region)
                byId.set(u.id, m)
              }
              change({
                questions: value.questions.map(q => {
                  const m = byId.get(q.id)
                  return m ? { ...q, regions: q.regions.map((r, i) => m.get(i) ?? r) } : q
                }),
              })
            }}
          />
        </Card>
      </div>
      )}

      {value.external_sheet && isTech && (
        <Drawer title="技术分科" width={480} open={specialDrawerOpen} onClose={() => setSpecialDrawerOpen(false)}>
          <SubjectSpecialSettings
            template={value}
            readOnly={readOnly || saving}
            onChange={subject_sections => change({ subject_sections })}
          />
        </Drawer>
      )}
      {value.external_sheet && (
        <Drawer title="设答案" width={640} open={answersDrawerOpen} onClose={() => setAnswersDrawerOpen(false)}>
          <AnswerKeyPanel
            mode="local"
            compact
            template={value}
            readOnly={readOnly || saving}
            onChangeTemplate={patch => change(patch)}
          />
        </Drawer>
      )}

      <Modal
        title="原卷制作（AI 结构化生成答题卡）"
        open={paperOpen}
        width={680}
        onCancel={() => !paperBusy && setPaperOpen(false)}
        onOk={() => void applyPaperJson()}
        confirmLoading={paperBusy}
        okText="一键生成题卡"
        okButtonProps={{ disabled: !paperJson.trim() || readOnly }}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Alert
            type="info"
            showIcon
            message="第 1 步：复制下方提示词连同原卷文件发给外部 AI；第 2 步：将返回的 JSON 粘贴到下方即可自动生成答题卡。"
          />
          <Space>
            <Button
              icon={<CopyOutlined />}
              onClick={() => void copyPreparedAiPrompt(Promise.resolve(paperPromptText)).then(res => {
                if (res?.copied) message.success('已复制原卷解析提示词')
                else message.warning('未能自动写入剪贴板，请手动全选复制提示词')
              })}
            >
              复制原卷解析提示词
            </Button>
          </Space>
          <Input.TextArea
            rows={10}
            value={paperJson}
            disabled={paperBusy}
            onChange={e => setPaperJson(e.target.value)}
            placeholder="将 AI 生成的 JSON 粘贴到这里..."
            className="code-input"
          />
        </Space>
      </Modal>

      <AddSubjectiveModal
        open={addSubOpen}
        template={value}
        page={page}
        onCancel={() => setAddSubOpen(false)}
        onConfirm={handleCreateSubjective}
      />
      <QuestionSettings
        template={value}
        onText={() => {
          if (!question?.regions.length) return
          const index = Math.max(0, question.regions.findIndex(r => r.page === page))
          setPage(question.regions[index].page)
          editText({ kind: 'question', id: question.id, index })
        }}
        onSplit={() => {
          if (!question?.parts && !question?.group_items?.length) return
          change({ questions: value.questions.flatMap(q => (q.id === question.id ? splitQuestions(q) : [q])) })
          setSettingsOpen(false)
          setMergeIds([])
        }}
        question={question}
        open={settingsOpen}
        readOnly={readOnly || saving}
        onClose={() => setSettingsOpen(false)}
        onChange={patchQuestion}
        onDraw={() => {
          setForbiddenMode(false)
          setDraw(true)
          setSettingsOpen(false)
        }}
        onDelete={() => {
          if (!question) return
          change({ questions: value.questions.filter(q => q.id !== question.id) })
          setQuestionId('')
          setSettingsOpen(false)
        }}
      />
    </div>
  )
}
