import { useEffect, useMemo, useRef, useState } from 'react'
import { App, ConfigProvider, Input, Modal, Segmented, Select, Switch, Tabs, Tag, Tooltip } from 'antd'
import { InfoCircleOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { send, type Row } from './api'
import type { FilterField } from './recordFilters'
import type { TagOption } from './TagPicker'
import { TeacherClassRows } from './TeacherClassRows'
import {
  builtinRoles, openTeacher, positionKeys, positions, teachingBody, validateTeacher,
  type FormIssue, type Position, type Scope, type Section, type TeacherDraft,
} from './teacherForm'
import './teacherEditor.css'

type Props = {
  row: Row
  classes: Row[]
  grades: Row[]
  classFields: FilterField<Row>[]
  subjects: TagOption[]
  schools: TagOption[]
  tags: TagOption[]
  colors: Record<string, string>
  permissionSummaries: Map<string, string>
  systemAdmin: boolean
  close: () => void
  reload: () => Promise<void>
}

const roleOptions = [
  { value: 'teacher', label: '阅卷教师', hint: '按班级任教、班主任、职务和权限标签查看成绩。' },
  { value: 'manager', label: '管理教师', hint: '全校成绩只读。任教与职务设置会保留，调回阅卷教师后按这些范围查看。' },
  { value: 'admin', label: '系统管理员', hint: '拥有系统管理权限，可复核改分、重置、发布和撤回成绩。' },
]
const subjectModes = [
  { value: 'inherit', label: '跟随任教学科' },
  { value: 'selected', label: '指定学科' },
  { value: 'all', label: '全部学科' },
]
const schoolModes = [
  { value: 'inherit', label: '跟随所属学校' },
  { value: 'selected', label: '指定学校' },
  { value: 'all', label: '全部学校' },
]
const profileFields = ['subjects', 'grade_ids', 'assignments', 'school_tags', 'tags', 'scopes'] as const

function gradeOptions(grades: Row[], selected: string[]) {
  return grades.filter(g => !g.archived || selected.includes(g.id)).map(g => ({ label: g.name, value: g.id }))
}

function PositionFields({ position, scope, grades, subjects, schools, issue, change }: {
  position: Position
  scope: Scope
  issue?: FormIssue
  change: (patch: Partial<Scope>) => void
} & Pick<Props, 'grades' | 'subjects' | 'schools'>) {
  const name = positions[position]
  const invalidSubject = issue?.field === position + '-subject'
  const invalidSchool = issue?.field === position + '-school'
  return (
    <section className="teacher-position">
      <div className="teacher-position-heading">
        <label htmlFor={position}>{name}</label>
        <Switch id={position} checked={scope.enabled} onChange={enabled => change({ enabled })} />
      </div>
      {scope.enabled && (
        <div className="teacher-fields teacher-position-fields">
          <div className="teacher-field">
            <label htmlFor={position + '-grades'}>负责年级</label>
            <Select id={position + '-grades'} aria-label={name + '负责年级'} mode="multiple" allowClear
              optionFilterProp="label" maxTagCount="responsive" placeholder="跟随任教年级"
              options={gradeOptions(grades, scope.grade_ids)} value={scope.grade_ids} onChange={grade_ids => change({ grade_ids })} />
          </div>
          <div className="teacher-field">
            <label htmlFor={position + '-subject-mode'}>负责学科</label>
            <Select id={position + '-subject-mode'} aria-label={name + '学科范围'}
              value={scope.subject_mode} options={subjectModes} onChange={subject_mode => change({ subject_mode })} />
            {scope.subject_mode === 'selected' && (
              <div data-teacher-field={position + '-subject'}>
                <Select aria-label={name + '指定学科'} mode="tags" allowClear placeholder="选择学科" maxTagCount="responsive"
                  status={invalidSubject ? 'error' : undefined} options={subjects}
                  value={scope.subjects} onChange={subjects => change({ subjects })} />
              </div>
            )}
          </div>
          <div className="teacher-field">
            <label htmlFor={position + '-school-mode'}>负责学校</label>
            <Select id={position + '-school-mode'} aria-label={name + '学校范围'}
              value={scope.school_mode} options={schoolModes} onChange={school_mode => change({ school_mode })} />
            {scope.school_mode === 'selected' && (
              <div data-teacher-field={position + '-school'}>
                <Select aria-label={name + '指定学校'} mode="multiple" allowClear placeholder="选择学校" maxTagCount="responsive"
                  status={invalidSchool ? 'error' : undefined} options={schools}
                  value={scope.school_tags} onChange={school_tags => change({ school_tags })} />
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  )
}

export function TeacherEditor({
  row, classes, grades, classFields, subjects, schools, tags, colors, permissionSummaries, systemAdmin, close, reload,
}: Props) {
  const { message, modal } = App.useApp()
  const schoolNames = useMemo(() => new Set(schools.map(s => s.value)), [schools])
  const [initial] = useState(() => openTeacher(row, classes, schoolNames))
  const [value, setValue] = useState(initial)
  const [section, setSection] = useState<Section>(initial.role === 'admin' ? 'account' : 'teaching')
  const [resetting, setResetting] = useState(false)
  const [issue, setIssue] = useState<FormIssue>()
  const [busy, setBusy] = useState(false)
  const panels = useRef<HTMLDivElement>(null)
  const admin = value.role === 'admin'
  const role = roleOptions.find(item => item.value === value.role)!
  const name = value.name.trim() || initial.name
  const accountChanged = value.name.trim() !== initial.name || value.role !== initial.role
  const teachingChanged = profileFields.some(key =>
    value[key] !== initial[key] && JSON.stringify(value[key]) !== JSON.stringify(initial[key]))
  const dirty = accountChanged || !!value.password || (!admin && teachingChanged)

  function update(patch: Partial<TeacherDraft>) {
    setIssue(undefined)
    setValue(prev => ({ ...prev, ...patch }))
  }

  useEffect(() => {
    if (!issue) return
    const frame = requestAnimationFrame(() => {
      const field = panels.current?.querySelector<HTMLElement>('[data-teacher-field="' + CSS.escape(issue.field) + '"]')
      field?.scrollIntoView({ block: 'nearest' })
      field?.querySelector<HTMLInputElement>('input:not(:disabled)')?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [issue])

  function cancel() {
    if (busy) return
    if (!dirty) return close()
    modal.confirm({
      title: '放弃对' + row.name + '的修改？',
      okText: '放弃修改', okButtonProps: { danger: true }, cancelText: '继续编辑', onOk: close,
    })
  }

  async function save() {
    if (busy || !dirty) return
    const problem = validateTeacher(value, initial)
    if (problem) {
      setSection(problem.section)
      setIssue(problem)
      return
    }
    setBusy(true)
    try {
      const teaching = teachingChanged || accountChanged ? teachingBody(value, row, initial, classes, schoolNames) : undefined
      if (accountChanged) {
        await send('/users/' + row.id, {
          name: value.name.trim(), role: value.role, previous_name: row.name, previous_role: row.role, teaching,
        }, 'PUT')
      } else if (teaching) {
        await send('/teaching/teacher/' + row.id, teaching, 'PUT')
      }
      if (value.password) {
        try {
          await send('/users/' + row.id + '/reset-password', { password: value.password })
        } catch (error) {
          if (!accountChanged && !teaching) throw error
          close()
          await reload()
          throw new Error('教师资料已保存，重置密码失败。' + (error as Error).message)
        }
      }
      message.success(value.password ? '已保存并重置密码' : '已保存教师设置')
      close()
      await reload()
    } catch (error) {
      message.error((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const teaching = (
    <>
      <div className="teacher-fields teacher-profile">
        <div className="teacher-field">
          <label htmlFor="teacher-subjects">档案学科
            <Tooltip title="只选一门时，新增行政班会自动填入这门学科。技术、信息技术、通用技术的成绩权限互通。">
              <InfoCircleOutlined tabIndex={0} aria-label="档案学科说明" />
            </Tooltip>
          </label>
          <Select id="teacher-subjects" mode="tags" placeholder="选择或输入学科" allowClear maxTagCount="responsive"
            options={subjects} value={value.subjects} onChange={subjects => update({ subjects })} />
        </div>
        <div className="teacher-field">
          <label htmlFor="teacher-grades">任教年级
            <Tooltip title="职务默认涵盖关联班级所在的年级，也可在这里补充年级。">
              <InfoCircleOutlined tabIndex={0} aria-label="任教年级说明" />
            </Tooltip>
          </label>
          <Select id="teacher-grades" mode="multiple" placeholder="选择年级" allowClear maxTagCount="responsive"
            optionFilterProp="label" options={gradeOptions(grades, value.grade_ids)}
            value={value.grade_ids} onChange={grade_ids => update({ grade_ids })} />
        </div>
      </div>
      <TeacherClassRows value={value} previous={initial.assignments} classes={classes} grades={grades} fields={classFields}
        subjects={subjects} colors={colors} onChange={assignments => update({ assignments })} issue={issue} disabled={busy} />
    </>
  )

  const access = (
    <>
      <p className="teacher-hint">{value.role === 'manager' ? role.hint
        : '任教、班主任、职务和权限标签的范围合并生效。已发布和未发布成绩使用相同范围。'}</p>
      <div className="teacher-fields teacher-affiliation">
        <div className="teacher-field">
          <label htmlFor="teacher-schools">所属学校</label>
          <Select id="teacher-schools" mode="tags" allowClear placeholder="选择或输入学校" options={schools}
            value={value.school_tags} onChange={school_tags => update({ school_tags })} />
        </div>
        <div className="teacher-field">
          <label htmlFor="teacher-tags">教师与权限标签</label>
          <Select id="teacher-tags" mode="tags" allowClear placeholder="选择标签或输入新标签" options={tags}
            value={value.tags} onChange={tags => {
              const allowed = tags.map(tag => tag.trim()).filter(tag => tag && !builtinRoles.has(tag) &&
                !schoolNames.has(tag) && !value.school_tags.includes(tag))
              if (allowed.length !== tags.length) message.info('请在所属学校、职务或班级行中设置对应项目')
              update({ tags: [...new Set(allowed)] })
            }} />
        </div>
      </div>
      {!!schools.length && !value.school_tags.length && (
        <p className="teacher-hint teacher-school-note">关联学校后，选择「跟随所属学校」的职务和权限标签才会授权。</p>
      )}
      {value.tags.filter(tag => permissionSummaries.has(tag)).map(tag => (
        <div key={tag} className="teacher-grant"><Tag color={colors[tag] || 'blue'}>{tag}</Tag>{permissionSummaries.get(tag)}</div>
      ))}
      <div className="teacher-positions">
        {positionKeys.map(key => (
          <PositionFields key={key} position={key} scope={value.scopes[key]} issue={issue} grades={grades}
            subjects={subjects} schools={schools} change={patch => update({
              scopes: { ...value.scopes, [key]: { ...value.scopes[key], ...patch } },
            })} />
        ))}
      </div>
    </>
  )

  const account = (
    <div className="teacher-account">
      <div className="teacher-fields">
        <div className="teacher-field" data-teacher-field="name">
          <label htmlFor="teacher-name">教师姓名</label>
          <Input id="teacher-name" value={value.name} status={issue?.field === 'name' ? 'error' : undefined}
            onChange={event => update({ name: event.target.value })} />
        </div>
        <div className="teacher-field">
          <label htmlFor="teacher-login">登录账号</label>
          <Input id="teacher-login" readOnly value={row.username} />
        </div>
      </div>
      {systemAdmin && (
        <div className="teacher-field">
          <span>账号角色</span>
          <Segmented block aria-label="账号角色" value={value.role} options={roleOptions} onChange={role => update({ role })} />
          <div className="teacher-hint">{role.hint}</div>
          {admin && teachingChanged && <div role="alert">切换为系统管理员后，本次任教和职务修改将被忽略。</div>}
        </div>
      )}
      <div className="teacher-password">
        <div className="teacher-position-heading">
          <label htmlFor="teacher-password-toggle">重置登录密码</label>
          <Switch id="teacher-password-toggle" checked={resetting} onChange={checked => {
            setResetting(checked)
            if (!checked) update({ password: '' })
          }} />
        </div>
        {resetting && (
          <div data-teacher-field="password">
            <Input.Password aria-label="新密码" autoComplete="new-password" placeholder="输入 10 至 200 个字符，留空保留原密码"
              value={value.password} status={issue?.field === 'password' ? 'error' : undefined}
              onChange={event => update({ password: event.target.value })} />
          </div>
        )}
      </div>
    </div>
  )

  return (
    <Modal open centered width={840} className="teacher-editor" onCancel={cancel} closable={!busy}
      maskClosable={!dirty && !busy} keyboard={!busy}
      title={
        <div className="teacher-identity">
          <span className="teacher-avatar" aria-hidden>{Array.from(name)[0]}</span>
          <div className="teacher-identity-info">
            <div><strong title={name}>{name}</strong><Tag bordered={false} color={admin ? 'red' : value.role === 'manager' ? 'purple' : 'blue'}>{role.label}</Tag></div>
            <span>编辑教师 · {row.username}</span>
          </div>
        </div>
      }
      footer={
        <div className="teacher-editor-actions">
          <div aria-live="polite">
            {issue ? <span role="alert">{issue.message}</span> :
              value.password ? '保存时将重置登录密码' : dirty ? '有未保存的修改' : ''}
          </div>
          <Button disabled={busy} onClick={cancel}>取消</Button>
          <Button type="primary" disabled={!dirty} loading={busy} onClick={save}>保存</Button>
        </div>
      }
    >
      <div ref={panels}>
        <ConfigProvider componentDisabled={busy}>
          <Tabs animated={false} activeKey={section} onChange={key => setSection(key as Section)}
            items={[
              { key: 'teaching', label: '任教安排', children: teaching, disabled: admin },
              { key: 'access', label: '职务与权限', children: access, disabled: admin },
              { key: 'account', label: '账号资料', children: account },
            ]} />
        </ConfigProvider>
      </div>
    </Modal>
  )
}
