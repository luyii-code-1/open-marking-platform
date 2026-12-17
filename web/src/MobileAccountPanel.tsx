import { bjtDateTime } from './beijingTime'
import { useEffect, useState } from 'react'
import { Button, Dialog, Empty, Input, List, NoticeBar, Popup, Selector, Space, Tag, Toast } from 'antd-mobile'
import {
  BellOutlined,
  CloudUploadOutlined,
  CopyOutlined,
  DesktopOutlined,
  EditOutlined,
  KeyOutlined,
  LockOutlined,
  LogoutOutlined,
  BarChartOutlined,
  TeamOutlined,
} from '@ant-design/icons'
import { request, send, useResource, type Row, type User } from './api'
import { registerPasskey } from './passkeys'
import { settleReviewWrites } from './reviewStore'
import { useReviewWorkspace } from './ReviewWorkspace'
import { THEME_MODE_LABELS, useThemeMode, type ThemeMode } from './themeMode'
import { confirmLeaving } from './useNavigation'
import { useWorkspaceNotifications } from './WorkspaceNotifications'

type Props = {
  user: User
  authToken: string
  section?: string
  onCloseSecurity: () => void
  onProfile: (user: User) => void
  onSwitchDesktop: () => void
  onViewResults: () => void
  onLogout: () => void
}

type ActiveSheet = null | 'profile' | 'teaching' | 'password' | 'passkeys' | 'recovery'

export function MobileAccountPanel({
  user,
  authToken,
  section,
  onCloseSecurity,
  onProfile,
  onSwitchDesktop,
  onViewResults,
  onLogout,
}: Props) {
  const { mode, setMode } = useThemeMode()
  const workspace = useReviewWorkspace()
  const notifications = useWorkspaceNotifications()
  const teaching = useResource<Row[]>(!workspace.offline && user.role === 'teacher' ? '/teaching/mine' : null, [])
  const myPermissions = useResource<{ school_tags: string[]; permission_tags: Row[] }>(
    !workspace.offline && user.role === 'teacher' ? '/teaching/my-permissions' : null,
    { school_tags: [], permission_tags: [] },
  )
  const passkeys = useResource<Row[]>(!workspace.offline ? '/auth/passkeys' : null, [])

  const [sheet, setSheet] = useState<ActiveSheet>(null)
  const [loggingOut, setLoggingOut] = useState(false)
  const [busy, setBusy] = useState(false)

  // Profile form
  const [nameInput, setNameInput] = useState(user.name)
  // Password form
  const [oldPassword, setOldPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  // Passkey & recovery password
  const [verifyPassword, setVerifyPassword] = useState('')
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([])

  useEffect(() => {
    if (!workspace.offline && (section === 'password' || section === 'passkeys')) {
      setOldPassword('')
      setNewPassword('')
      setVerifyPassword('')
      setSheet(section)
    } else {
      setSheet(current => current === 'password' || current === 'passkeys' ? null : current)
    }
  }, [section, workspace.offline])
  const closeSecurity = () => {
    setSheet(null)
    if (section) onCloseSecurity()
  }

  const noticeCount = notifications.templateNotices.length + (notifications.slow ? 1 : 0)

  async function saveProfile() {
    const trimmed = nameInput.trim()
    if (!trimmed) {
      Toast.show({ content: '请输入姓名' })
      return
    }
    setBusy(true)
    try {
      const updated = await send<User>('/auth/profile', { name: trimmed }, 'PUT')
      onProfile(updated)
      setSheet(null)
      Toast.show({ icon: 'success', content: '姓名已更新' })
    } catch (e) {
      Toast.show({ icon: 'fail', content: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }

  async function savePassword() {
    if (!oldPassword || newPassword.length < 10) {
      Toast.show({ content: '当前密码必填，新密码至少 10 位' })
      return
    }
    setBusy(true)
    try {
      await send('/auth/password', { password: oldPassword, new_password: newPassword })
      setOldPassword('')
      setNewPassword('')
      setSheet(null)
      Toast.show({ icon: 'success', content: '密码已修改，请重新登录' })
      onLogout()
    } catch (e) {
      Toast.show({ icon: 'fail', content: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }

  async function addPasskey() {
    if (!verifyPassword.trim()) {
      Toast.show({ content: '请先输入当前密码' })
      return
    }
    setBusy(true)
    try {
      await registerPasskey(verifyPassword, '我的通行密钥')
      notifications.dismissPasskeyAdvice()
      await passkeys.reload()
      Toast.show({ icon: 'success', content: '通行密钥已添加' })
    } catch (e) {
      Toast.show({ icon: 'fail', content: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }

  async function revokePasskey(id: string) {
    if (!verifyPassword.trim()) {
      Toast.show({ content: '请先输入当前密码' })
      return
    }
    const ok = await Dialog.confirm({
      title: '撤销通行密钥',
      content: '撤销后无法再使用该密钥登录，确认继续？',
      confirmText: '撤销',
      cancelText: '取消',
    })
    if (!ok) return
    setBusy(true)
    try {
      await send(`/auth/passkeys/${id}/revoke`, { password: verifyPassword })
      await passkeys.reload()
      Toast.show({ icon: 'success', content: '密钥已撤销' })
    } catch (e) {
      Toast.show({ icon: 'fail', content: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }

  async function createRecoveryCodes() {
    if (!verifyPassword.trim()) {
      Toast.show({ content: '请先输入当前密码' })
      return
    }
    const ok = await Dialog.confirm({
      title: '重新生成恢复码？',
      content: '生成后，此前的恢复码将全部失效。',
      confirmText: '确认生成',
      cancelText: '取消',
    })
    if (!ok) return
    setBusy(true)
    try {
      const response = await send<{ codes: string[] }>('/auth/recovery-codes', { password: verifyPassword })
      setRecoveryCodes(response.codes)
      setSheet('recovery')
    } catch (e) {
      Toast.show({ icon: 'fail', content: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }

  async function copyRecoveryCodes() {
    try {
      await navigator.clipboard.writeText(recoveryCodes.join('\n'))
      Toast.show({ icon: 'success', content: '已复制恢复码' })
    } catch {
      Toast.show({ content: '请手动全选复制' })
    }
  }

  async function handleLogout() {
    if (!confirmLeaving() || loggingOut) return
    const ok = await Dialog.confirm({ content: '确认退出当前账号？', confirmText: '退出登录', cancelText: '取消' })
    if (!ok) return
    setLoggingOut(true)
    try {
      await settleReviewWrites(user.id)
      await request('/auth/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + authToken } }).catch(() => {})
      onLogout()
    } catch {
      Toast.show({ icon: 'fail', content: '本地评分保存失败，请检查存储空间并重新保存后退出' })
    } finally {
      setLoggingOut(false)
    }
  }

  return (
    <>
      <section className="m-app-profile-card" aria-label="个人信息">
        <div className="m-app-profile-avatar" aria-hidden="true">{user.name.slice(0, 1)}</div>
        <div className="m-app-profile-meta">
          <div className="m-adm-tag-row">
            <strong>{user.name}</strong>
            <Tag color="primary" fill="outline">{user.role === 'manager' ? '管理教师' : '阅卷教师'}</Tag>
          </div>
          <span>账号：{user.username}</span>
        </div>
        {!workspace.offline && (
          <Button
            size="mini"
            fill="outline"
            onClick={() => {
              setNameInput(user.name)
              setSheet('profile')
            }}
          >
            <EditOutlined /> 编辑
          </Button>
        )}
      </section>

      <List mode="card" header="外观主题">
        <List.Item>
          <Selector
            columns={3}
            value={[mode]}
            options={(['light', 'dark', 'system'] as ThemeMode[]).map(value => ({ label: THEME_MODE_LABELS[value], value }))}
            onChange={arr => arr[0] && setMode(arr[0] as ThemeMode)}
          />
        </List.Item>
      </List>

      <List mode="card" header="工作区与数据">
        {workspace.pendingCount > 0 && (
          <List.Item
            prefix={<CloudUploadOutlined />}
            title="本地待传评分"
            extra={<Tag color="warning">{workspace.pendingCount} 份</Tag>}
            arrow
            onClick={workspace.openQueueModal}
          />
        )}
        {!workspace.offline && (
          <List.Item
            prefix={<BellOutlined />}
            title="重要通知"
            extra={noticeCount > 0 ? <Tag color="danger">{noticeCount}</Tag> : '暂无'}
            arrow
            onClick={() => notifications.setOpen(true)}
          />
        )}
        {!workspace.offline && user.role === 'teacher' && (
          <List.Item
            prefix={<TeamOutlined />}
            title="我的任教关系"
            extra={`${teaching.data.length} 个班`}
            arrow
            onClick={() => setSheet('teaching')}
          />
        )}
      </List>

      {!workspace.offline && (
        <List mode="card" header="账号与安全">
          <List.Item
            prefix={<LockOutlined />}
            title="修改登录密码"
            description="修改后将自动退出其他设备会话"
            arrow
            onClick={() => {
              setOldPassword('')
              setNewPassword('')
              setSheet('password')
            }}
          />
          <List.Item
            prefix={<KeyOutlined />}
            title="通行密钥与恢复码"
            extra={passkeys.data.length ? `${passkeys.data.length} 个密钥` : '未绑定'}
            arrow
            onClick={() => {
              setVerifyPassword('')
              void passkeys.reload()
              setSheet('passkeys')
            }}
          />
        </List>
      )}

      <List mode="card" header="界面与入口">
        <List.Item prefix={<DesktopOutlined />} title="切换为桌面版界面" arrow onClick={onSwitchDesktop} />
        {user.role === 'manager' && !workspace.offline && (
          <List.Item prefix={<BarChartOutlined />} title="全校成绩（桌面版）" extra="只读" arrow onClick={onViewResults} />
        )}
      </List>

      <Button
        block
        color="danger"
        fill="outline"
        size="large"
        loading={loggingOut}
        onClick={() => void handleLogout()}
      >
        <LogoutOutlined /> 退出登录
      </Button>

      {/* Edit Profile Sheet */}
      <Popup
        visible={sheet === 'profile'}
        onMaskClick={() => !busy && setSheet(null)}
        position="bottom"
        bodyStyle={{ borderTopLeftRadius: 18, borderTopRightRadius: 18 }}
      >
        <div className="m-app-sheet-handle" aria-hidden="true" />
        <div className="m-adm-popup-head">
          <strong>修改个人姓名</strong>
          <Button size="mini" fill="none" disabled={busy} onClick={() => setSheet(null)}>关闭</Button>
        </div>
        <div className="m-adm-popup-body">
          <div className="m-app-field">
            <label>姓名</label>
            <Input value={nameInput} maxLength={100} placeholder="请输入姓名" onChange={setNameInput} clearable />
          </div>
          <Button block color="primary" size="large" loading={busy} onClick={() => void saveProfile()}>
            保存资料
          </Button>
        </div>
      </Popup>

      {/* Teaching Relations Sheet */}
      <Popup
        visible={sheet === 'teaching'}
        onMaskClick={() => setSheet(null)}
        position="bottom"
        bodyStyle={{ borderTopLeftRadius: 18, borderTopRightRadius: 18, maxHeight: '76dvh', display: 'flex', flexDirection: 'column' }}
      >
        <div className="m-app-sheet-handle" aria-hidden="true" />
        <div className="m-adm-popup-head">
          <strong>我的任教关系（{teaching.data.length}）</strong>
          <Button size="mini" fill="none" onClick={() => setSheet(null)}>关闭</Button>
        </div>
        <div className="m-adm-popup-body">
          {teaching.error && <NoticeBar color="error" wrap content={teaching.error} />}
          {(myPermissions.data.school_tags.length > 0 || myPermissions.data.permission_tags.length > 0) && (
            <List mode="card" header="所属学校与权限标签">
              {myPermissions.data.school_tags.length > 0 && (
                <List.Item title="所属学校" extra={myPermissions.data.school_tags.join('、')} />
              )}
              {myPermissions.data.permission_tags.map(pt => (
                <List.Item key={pt.id} title={pt.name} description={pt.summary} />
              ))}
            </List>
          )}
          {teaching.data.length === 0 ? (
            <Empty description="暂无任教班级记录" />
          ) : (
            <List>
              {teaching.data.map(row => (
                <List.Item
                  key={row.class_id}
                  title={
                    <div className="m-adm-tag-row">
                      <strong>{row.grade ? `${row.grade} ` : ''}{row.class_name}</strong>
                      {row.homeroom && <Tag color="primary" fill="outline">班主任</Tag>}
                    </div>
                  }
                  description={`任教学科：${(row.subject_labels ?? row.subjects)?.join('、') || (row.homeroom ? '班主任全科' : '待补全')}`}
                />
              ))}
            </List>
          )}
        </div>
      </Popup>

      {/* Change Password Sheet */}
      <Popup
        visible={sheet === 'password'}
        onMaskClick={() => !busy && closeSecurity()}
        position="bottom"
        bodyStyle={{ borderTopLeftRadius: 18, borderTopRightRadius: 18 }}
      >
        <div className="m-app-sheet-handle" aria-hidden="true" />
        <div className="m-adm-popup-head">
          <strong>修改登录密码</strong>
          <Button size="mini" fill="none" disabled={busy} onClick={closeSecurity}>关闭</Button>
        </div>
        <div className="m-adm-popup-body">
          <div className="m-app-field">
            <label>当前密码</label>
            <Input type="password" value={oldPassword} placeholder="输入当前密码" onChange={setOldPassword} clearable />
          </div>
          <div className="m-app-field">
            <label>新密码（至少 10 位）</label>
            <Input type="password" value={newPassword} placeholder="输入新密码" onChange={setNewPassword} clearable />
          </div>
          <Button block color="primary" size="large" loading={busy} onClick={() => void savePassword()}>
            确认修改并退出旧会话
          </Button>
        </div>
      </Popup>

      {/* Passkeys & Recovery Sheet */}
      <Popup
        visible={sheet === 'passkeys'}
        onMaskClick={() => !busy && closeSecurity()}
        position="bottom"
        bodyStyle={{ borderTopLeftRadius: 18, borderTopRightRadius: 18, maxHeight: '82dvh', display: 'flex', flexDirection: 'column' }}
      >
        <div className="m-app-sheet-handle" aria-hidden="true" />
        <div className="m-adm-popup-head">
          <strong>通行密钥与恢复码</strong>
          <Button size="mini" fill="none" disabled={busy} onClick={closeSecurity}>关闭</Button>
        </div>
        <div className="m-adm-popup-body">
          {passkeys.error && <NoticeBar color="error" wrap content={passkeys.error} />}
          <div className="m-app-field">
            <label>验证当前密码（管理密钥和恢复码前必填）</label>
            <Input type="password" value={verifyPassword} placeholder="先输入当前密码" onChange={setVerifyPassword} clearable />
          </div>
          <Space block style={{ '--gap': '8px' }}>
            <Button color="primary" size="small" disabled={!verifyPassword.trim() || busy} loading={busy} onClick={() => void addPasskey()}>
              添加通行密钥
            </Button>
            <Button fill="outline" size="small" disabled={!verifyPassword.trim() || busy} loading={busy} onClick={() => void createRecoveryCodes()}>
              生成恢复码
            </Button>
          </Space>
          {passkeys.data.length === 0 ? (
            <Empty description="尚未绑定通行密钥" />
          ) : (
            <List header={`已绑定密钥（${passkeys.data.length}）`}>
              {passkeys.data.map(row => (
                <List.Item
                  key={row.id}
                  title={row.name || '通行密钥'}
                  description={row.created_at ? bjtDateTime(row.created_at * 1000, {}, 'milliseconds') : ''}
                  extra={
                    <Button size="mini" color="danger" fill="outline" disabled={!verifyPassword.trim() || busy} onClick={() => void revokePasskey(row.id)}>
                      撤销
                    </Button>
                  }
                />
              ))}
            </List>
          )}
        </div>
      </Popup>

      {/* Recovery Codes Display Sheet */}
      <Popup
        visible={sheet === 'recovery' && recoveryCodes.length > 0}
        onMaskClick={() => setSheet(null)}
        position="bottom"
        bodyStyle={{ borderTopLeftRadius: 18, borderTopRightRadius: 18 }}
      >
        <div className="m-app-sheet-handle" aria-hidden="true" />
        <div className="m-adm-popup-head">
          <strong>保存恢复码</strong>
          <Button size="mini" fill="none" onClick={() => setSheet(null)}>关闭</Button>
        </div>
        <div className="m-adm-popup-body">
          <NoticeBar color="alert" wrap content="这些恢复码仅展示这一次，每个仅可使用一次，请妥善保存。" />
          <pre className="m-app-recovery-box">{recoveryCodes.join('\n')}</pre>
          <Space block direction="vertical" style={{ '--gap': '8px' }}>
            <Button block color="primary" size="large" onClick={() => void copyRecoveryCodes()}>
              <CopyOutlined /> 一键复制全部恢复码
            </Button>
            <Button block fill="outline" onClick={() => { setRecoveryCodes([]); setSheet(null) }}>
              我已保存
            </Button>
          </Space>
        </div>
      </Popup>
    </>
  )
}
