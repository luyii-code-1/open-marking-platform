import { Alert, Input, Radio, Select, Space, Typography } from 'antd'
import { GRADE_PRESETS, SUBJECT_PRESETS, TagPicker } from './TagPicker'
import { gradeColor } from './SchoolTags'
import type { Row } from './api'

const { Text } = Typography

export type AdoptTargetValue = {
  mode: 'project' | 'group'
  projectSource: 'existing' | 'new'
  projectId: string
  projectName: string
  subjectName: string
  gradeName: string
  groupId: string
}

export function createInitialAdoptTarget(
  projects: Row[],
  options?: { targetGroupId?: string; subjectName?: string; projectId?: string; gradeName?: string },
): AdoptTargetValue {
  const examProjects = projects.filter(p => (p.category || 'exam') === 'exam')
  const matchedProject = options?.projectId ? examProjects.find(p => p.id === options.projectId) : undefined
  const defaultProject = matchedProject || examProjects.find(p => p.exam_status !== 'completed') || examProjects[0]
  return {
    mode: options?.targetGroupId ? 'group' : 'project',
    projectSource: examProjects.length ? 'existing' : 'new',
    projectId: defaultProject?.id || '',
    projectName: '',
    subjectName: options?.subjectName || '',
    gradeName: options?.gradeName || '',
    groupId: options?.targetGroupId || '',
  }
}

export function buildAdoptPayload(target: AdoptTargetValue): { error?: string; payload?: Record<string, string> } {
  if (target.mode === 'group') {
    if (!target.groupId) return { error: '请选择目标已有题卡' }
    return { payload: { group_id: target.groupId } }
  }
  if (target.projectSource === 'existing') {
    if (!target.projectId) return { error: '请选择目标考试项目' }
  } else if (!target.projectName.trim()) {
    return { error: '请填写新考试项目名称' }
  }
  if (!target.subjectName.trim()) return { error: '请选择或填写学科名称' }
  if (!target.gradeName.trim()) return { error: '请选择或填写适用年级' }
  return {
    payload: {
      ...(target.projectSource === 'existing'
        ? { project_id: target.projectId }
        : { project_name: target.projectName.trim() }),
      subject_name: target.subjectName.trim(),
      grade_name: target.gradeName.trim(),
    },
  }
}

export function AdoptTargetFields({
  value,
  onChange,
  projects,
  subjects,
  groups,
  grades,
  subjectTags,
  disabled = false,
}: {
  value: AdoptTargetValue
  onChange: (next: AdoptTargetValue) => void
  projects: Row[]
  subjects: Row[]
  groups: Row[]
  grades: Row[]
  subjectTags: Row[]
  disabled?: boolean
}) {
  const examProjects = projects.filter(p => (p.category || 'exam') === 'exam')
  const projectSubjectNames = value.projectSource === 'existing' && value.projectId
    ? subjects.filter(s => s.project_id === value.projectId).map(s => String(s.name || '').trim())
    : []
  const subjectOptions = [
    ...new Set([
      ...projectSubjectNames,
      ...subjectTags.map(t => String(t.name || '').trim()),
      ...SUBJECT_PRESETS,
    ].filter(Boolean)),
  ].map(name => ({ label: name, value: name }))

  const activeGrades = grades.filter(g => !g.archived).map(g => String(g.name || '').trim()).filter(Boolean)
  const gradeOptions = [...new Set(activeGrades.length ? activeGrades : GRADE_PRESETS)].map(name => ({
    label: name,
    value: name,
    color: gradeColor(name),
  }))

  const groupOptions = groups
    .filter(g => !g.frozen && !g.statistics_mode)
    .map(g => {
      const s = subjects.find(item => item.id === g.subject_id)
      const p = projects.find(item => item.id === s?.project_id)
      return {
        value: g.id,
        label: `${p?.name || ''} / ${s?.name || ''} / ${g.grade_name || '待设年级'} · ${g.name}${g.template_id ? '（已有题卡）' : ''}`,
      }
    })

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <div>
        <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 6 }}>归入方式</div>
        <Radio.Group
          disabled={disabled}
          value={value.mode}
          onChange={e => onChange({ ...value, mode: e.target.value })}
          options={[
            { label: '新建到考试项目（选学科与年级）', value: 'project' },
            { label: '导入到已有题卡分组', value: 'group' },
          ]}
        />
      </div>

      {value.mode === 'project' ? (
        <>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6, gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 13, fontWeight: 500 }}>所属考试项目</span>
              <Radio.Group
                size="small"
                disabled={disabled}
                value={value.projectSource}
                onChange={e => onChange({ ...value, projectSource: e.target.value })}
                options={[
                  { label: '选择已有考试', value: 'existing', disabled: !examProjects.length },
                  { label: '新建考试项目', value: 'new' },
                ]}
              />
            </div>
            {value.projectSource === 'existing' ? (
              <Select
                showSearch
                optionFilterProp="label"
                style={{ width: '100%' }}
                disabled={disabled}
                placeholder="选择要归入的考试项目"
                value={value.projectId || undefined}
                onChange={projectId => onChange({ ...value, projectId })}
                options={examProjects.map(p => ({
                  value: p.id,
                  label: p.name,
                }))}
              />
            ) : (
              <Input
                maxLength={100}
                disabled={disabled}
                placeholder="输入新考试项目名称，例如：2026年12月高一月考"
                value={value.projectName}
                onChange={e => onChange({ ...value, projectName: e.target.value })}
              />
            )}
          </div>

          <div>
            <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 6 }}>学科</div>
            <TagPicker
              allowCustom
              maxLength={100}
              disabled={disabled}
              value={value.subjectName || undefined}
              options={subjectOptions}
              customPlaceholder="点击学科标签快速填充，或输入自定义学科"
              onChange={subjectName => onChange({ ...value, subjectName: subjectName || '' })}
            />
          </div>

          <div>
            <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 6 }}>年级</div>
            <TagPicker
              allowCustom
              maxLength={60}
              disabled={disabled}
              value={value.gradeName || undefined}
              options={gradeOptions}
              customPlaceholder="点击年级标签快速填充，或输入年级名称"
              onChange={gradeName => onChange({ ...value, gradeName: gradeName || '' })}
            />
          </div>

          <Alert
            type="success"
            showIcon
            message={<Text style={{ fontSize: 12.5 }}>将自动在所选考试项目的对应学科与年级下新建题卡并直接归入，无需预先创建题卡。</Text>}
          />
        </>
      ) : (
        <div>
          <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 6 }}>目标已有题卡</div>
          <Select
            showSearch
            optionFilterProp="label"
            style={{ width: '100%' }}
            disabled={disabled}
            placeholder="搜索考试项目 / 科目 / 年级 / 题卡"
            value={value.groupId || undefined}
            onChange={groupId => onChange({ ...value, groupId })}
            options={groupOptions}
          />
        </div>
      )}
    </Space>
  )
}
