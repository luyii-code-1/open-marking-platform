import { WorkspaceNotificationButton, WorkspaceNotificationsProvider } from './WorkspaceNotifications'
import { ServerLoadIndicator } from './ServerLoadIndicator'
import { useState } from 'react'
import { Alert, App as AntApp, Avatar, ConfigProvider, Dropdown, Layout, Menu, Space, Typography } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { ScanOutlined, ApartmentOutlined, AuditOutlined, BarChartOutlined, BookOutlined, FileSearchOutlined, InfoCircleOutlined, LogoutOutlined, MobileOutlined, ReadOutlined, SettingOutlined, TeamOutlined, MenuFoldOutlined, MenuUnfoldOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { Brand } from './Brand'
import { request, type User } from './api'
import { confirmLeaving, type useNavigation } from './useNavigation'
import { trafficView, lessonPath, markingPath, objectiveReviewPath, paperWorkbenchPath, scannerPath } from './examNavigation'
import { ReviewWorkspace } from './ReviewWorkspace'
import { RealtimeStatus } from './RealtimeStatus'
import { MaintenanceBanner } from './MaintenanceBanner'
import { SessionActivity } from './SessionActivity'
import { settleReviewWrites } from './reviewStore'
import type { ProjectFilter } from './reviewProjects'
import { getUiTheme } from './uiTheme'
import { THEME_MODE_LABELS, useThemeMode, type ThemeMode } from './themeMode'
import { loadPage } from './loadPage'
import type { Platform } from './mobilePlatform'
import './styles.css'

const { Text } = Typography
const ExamReviewProgress = loadPage(() => import('./ReviewMonitor').then(m => ({ default: m.ExamReviewProgress })))
const SiteTraffic = loadPage(() => import('./SiteTraffic'))
const PaperWorkbench = loadPage(() => import('./PaperWorkbench'))
const Dashboard = loadPage(() => import('./Dashboard').then(module => ({ default: module.Dashboard })))
const Exams = loadPage(() => import('./Exams').then(module => ({ default: module.Exams })))
const Marking = loadPage(() => import('./Marking').then(module => ({ default: module.Marking })))
const ReviewTasks = loadPage(() => import('./ReviewTasks').then(module => ({ default: module.ReviewTasks })))
const Exceptions = loadPage(() => import('./Exceptions').then(module => ({ default: module.Exceptions })))
const Results = loadPage(() => import('./Results').then(module => ({ default: module.Results })))
const PaperLesson = loadPage(() => import('./PaperLesson').then(module => ({ default: module.PaperLesson })))
const Conversions = loadPage(() => import('./Conversions').then(module => ({ default: module.Conversions })))
const ArchiveManager = loadPage(() => import('./ArchiveManager').then(module => ({ default: module.ArchiveManager })))
const Personnel = loadPage(() => import('./Personnel').then(module => ({ default: module.Personnel })))
const Settings = loadPage(() => import('./Management').then(module => ({ default: module.Settings })))
const ScannerDesk = loadPage(() => import('./ScannerDesk').then(module => ({ default: module.ScannerDesk })))
const Account = loadPage(() => import('./Account').then(module => ({ default: module.Account })))
const TeacherTemplates = loadPage(() => import('./TeacherTemplates').then(module => ({ default: module.TeacherTemplates })))
const About = loadPage(() => import('./About').then(module => ({ default: module.About })))

type Props = ReturnType<typeof useNavigation> & {
  user: User; authToken: string; offlineAccess: boolean; management: boolean; page: string
  acceptUser: (user: User) => void; endSession: (manual?: boolean) => void
  onSwitchPlatform?: (platform: Platform) => void
}

export default function AuthenticatedApp(props: Props) {
  const { resolved } = useThemeMode()
  return <ConfigProvider locale={zhCN} button={{ autoInsertSpace: false }} theme={getUiTheme(resolved)}><AntApp><WorkspaceNotificationsProvider userId={props.user.id} isAdmin={props.user.role === 'admin'} offline={props.offlineAccess}><Workspace {...props}/></WorkspaceNotificationsProvider></AntApp></ConfigProvider>
}

function Workspace({ user, authToken, offlineAccess, management, page, location, navigate, acceptUser, endSession, onSwitchPlatform }: Props) {
  const { message } = AntApp.useApp()
  const [collapsed, setCollapsed] = useState(false)
  const [reviewFilter, setReviewFilter] = useState<ProjectFilter>('in_progress')
  const { mode: themeMode, resolved: resolvedTheme, setMode: setThemeMode } = useThemeMode()
  const setPage = (page: string) => navigate('#/' + page)
  const openMaintenanceSettings = user.role === 'admin' && !offlineAccess && !(page === 'settings' && location.section === 'maintenance')
    ? () => navigate('#/settings/maintenance')
    : undefined
  if (location.page === 'site-traffic') {
    if (user.role !== 'admin' || offlineAccess) return <main className="screen-center"><Alert type="warning" showIcon message="仅系统管理员可访问 站点访问统计" action={<Button onClick={() => setPage('dashboard')}>返回工作概览</Button>} /></main>
    return <><SessionActivity token={authToken}/><RealtimeStatus key={authToken} user={user} onProfile={acceptUser} onExpired={endSession}/>
        <MaintenanceBanner onOpenSettings={openMaintenanceSettings} />
        <SiteTraffic view={trafficView(location.section)} onView={view => navigate('#/site-traffic/' + view)} onExit={() => setPage('dashboard')} account={user.name} />
    </>
  }
  if (location.page === 'paper-workbench') {
    if (user.role !== 'admin' || offlineAccess) return <main className="screen-center"><Alert type="warning" showIcon message="仅系统管理员可访问 答题卡异常与纠错工作台" action={<Button onClick={() => setPage('dashboard')}>返回工作概览</Button>} /></main>
    return <><SessionActivity token={authToken}/><RealtimeStatus key={authToken} user={user} onProfile={acceptUser} onExpired={endSession}/>
      <MaintenanceBanner onOpenSettings={openMaintenanceSettings} />
      <PaperWorkbench
        initialProjectId={location.projectId}
        initialGroupId={location.groupId}
        initialSubmissionId={location.submissionId}
        initialSheetKey={location.workbench?.sheetKey}
        initialPageId={location.workbench?.pageId}
        initialExceptionId={location.workbench?.exceptionId}
        initialBatchId={location.workbench?.batchId}
        initialView={location.workbench?.view}
        returnHash={location.workbench?.returnHash}
        onExit={target => {
          if (window.parent !== window) window.parent.postMessage({ type: 'omp-paper-workbench-close' }, window.location.origin)
          else navigate(target && target.startsWith('#/') ? target : '#/exceptions')
        }}
        onSyncUrl={next => {
          const nextHash = paperWorkbenchPath(next)
          if (window.location.hash !== nextHash) navigate(nextHash, true)
        }}
      />
    </>
  }
  const items = [
    { key: 'dashboard', icon: <ApartmentOutlined />, label: '工作概览' },
    { type: 'group' as const, key: 'work', label: '考试工作', children: [
      ...(management ? [{key:'scanner',icon:<ScanOutlined/>,label:'扫描台'},{ key: 'exams', icon: <BookOutlined />, label: '考试项目' },{ key: 'teacher-templates', icon: <BookOutlined />, label: '教师制卡审核' }] : []),
      ...(!management ? [{ key: 'marking', icon: <AuditOutlined />, label: '阅卷中心' },{ key: 'lesson', icon: <ReadOutlined />, label: '讲评试卷' },{ key: 'teacher-templates', icon: <BookOutlined />, label: '制卡中心' }] : []),
      ...(management ? [{ key: 'exceptions', icon: <FileSearchOutlined />, label: '异常核查' }, { key: 'paper-workbench', icon: <ScanOutlined />, label: '答题卡纠错台' }] : []),
      { key: 'results', icon: <BarChartOutlined />, label: '成绩总览' },
      ...(management && user.role==='admin' ? [{key:'conversions',icon:<ReadOutlined/>,label:'赋分方案'}] : []),
    ] },
    ...(management ? [{ type: 'group' as const, key: 'management', label: '基础管理', children: [
      { key: 'people', icon: <TeamOutlined />, label: '人员与班级' },
      { key: 'archives', icon: <BookOutlined />, label: '文件管理' },
      ...(user.role==='admin'?[{ key: 'site-traffic', icon: <AuditOutlined />, label: '站点访问统计' },{ key: 'settings', icon: <SettingOutlined />, label: '系统设置' }]:[]),
    ] }] : []),
    { key: 'account', icon: <SettingOutlined />, label: '个人账号' },
    { key: 'about', icon: <InfoCircleOutlined />, label: '关于' },
  ]
  const title = items.flatMap(i => 'children' in i ? i.children || [] : [i]).find(i => i.key === page)?.label || '工作概览'
  return <><SessionActivity token={authToken}/><RealtimeStatus key={authToken} user={user} onProfile={acceptUser} onExpired={endSession}/><ReviewWorkspace key={`${user.id}:${authToken}`} user={user} offline={offlineAccess} onVerified={acceptUser} onLoginRequired={endSession}>{page === 'marking' && location.templateId && location.questionId ? <main className="review-fullscreen"><MaintenanceBanner onOpenSettings={openMaintenanceSettings} /><Marking key={`${location.templateId}:${location.questionId}`} admin={false} initialProjectId={location.projectId} initialTemplateId={location.templateId} initialQuestionId={location.questionId} onExit={id => navigate(markingPath(id||location.projectId))} /></main> : page==='exams'&&location.groupId&&location.section==='template' ? <main className="template-fullscreen"><MaintenanceBanner onOpenSettings={openMaintenanceSettings} /><Exams location={location} navigate={navigate}/></main> : <Layout className="app-shell">
    <Layout.Sider width={200} collapsedWidth={64} collapsed={collapsed} className="sidebar" breakpoint="lg" onBreakpoint={broken => setCollapsed(broken)}>
      <Brand compact={collapsed} />
      <Menu theme={resolvedTheme} mode="inline" items={items} selectedKeys={[page]} onClick={({ key }) => setPage(key)} />
    </Layout.Sider>
    <Layout>
      <MaintenanceBanner onOpenSettings={openMaintenanceSettings} />
      <Layout.Header className="topbar"><Space className="topbar-left"><Button type="text" aria-label={collapsed?'展开导航':'收起导航'} icon={collapsed?<MenuUnfoldOutlined />:<MenuFoldOutlined />} onClick={() => setCollapsed(!collapsed)} /><span className="breadcrumb"><span className="breadcrumb-root">{management ? '管理后台' : '教师端'}</span><span className="breadcrumb-sep">/</span><strong className="breadcrumb-current">{title}</strong></span></Space><Space size={8} className="topbar-actions"><ServerLoadIndicator disabled={offlineAccess} /><WorkspaceNotificationButton/><Dropdown trigger={['click']} menu={{ items: [
        { key: 'role-info', disabled: true, label: <span>{user.name}（{user.role==='admin'?'系统管理员':user.role==='manager'?'管理教师':'阅卷教师'}）</span> },
        { type: 'divider' as const },
        { key: 'account', icon: <SettingOutlined />, label: '个人账号', onClick: () => setPage('account') },
        { key: 'theme', label: `界面主题：${THEME_MODE_LABELS[themeMode]}`, children: [
          { key: 'light', label: '浅色模式', onClick: () => setThemeMode('light') },
          { key: 'dark', label: '深色模式', onClick: () => setThemeMode('dark') },
          { key: 'system', label: '跟随系统', onClick: () => setThemeMode('system') },
        ] },
        ...(!management && onSwitchPlatform ? [{ key: 'mobile', icon: <MobileOutlined />, label: '切换手机版', onClick: () => onSwitchPlatform('mobile') }] : []),
        { type: 'divider' as const },
        { key: 'logout', danger: true, icon: <LogoutOutlined />, label: '退出登录', onClick: async () => {
          if(!confirmLeaving())return
          const signedToken=authToken
          try{await settleReviewWrites(user.id)}
          catch{message.error('本地评分保存失败，请检查存储空间并重新保存后退出');return}
          await request('/auth/logout',{method:'POST',headers:{Authorization:'Bearer '+signedToken}}).catch(()=>{})
          endSession(true)
        } },
      ] }}><Button type="text" style={{ paddingInline: 6 }}><Space size={6}><Avatar size="small">{user.name.slice(0, 1)}</Avatar><Text className="account-name" ellipsis title={`${user.name}（${user.username}）`}>{user.name}</Text></Space></Button></Dropdown></Space></Layout.Header>
      <Layout.Content className={page==='marking'?'page-content marking-content':'page-content'}>
        {page === 'dashboard' && <Dashboard onNavigate={setPage} admin={management} aiPortal={offlineAccess ? undefined : management ? 'management' : user.role === 'teacher' ? undefined : 'teaching'} />}
        {page === 'electives'&&management&&<Personnel systemAdmin={user.role==='admin'} tab="tags" onTab={key=>navigate('#/people/'+key)}/>}
        {page === 'exams' && <Exams location={location} navigate={navigate} />}
        {page === 'exam-progress' && <ExamReviewProgress key={location.projectId || 'all'} projectId={location.projectId} admin={management} onProject={id => navigate(id ? '#/exam-progress/' + encodeURIComponent(id) : '#/exam-progress')} />}
        {page === 'teacher-templates' && <TeacherTemplates management={management} initialTemplateId={location.templateId} onNavigate={hash => navigate(hash)} />}
        {page === 'marking' && <ReviewTasks projectId={location.projectId} filter={reviewFilter} onFilter={setReviewFilter}
          onProject={id=>navigate(markingPath(id))} onOpen={(tid,qid)=>navigate(markingPath(location.projectId,tid,qid))}/>}
        {page === 'exceptions' && (
          <Exceptions
            initialTab={location.exceptionTab}
            initialGroupId={location.groupId}
            initialSubmissionId={location.submissionId}
            onTabChange={tab => navigate(tab === 'objective' ? objectiveReviewPath(location.groupId) : '#/exceptions', true)}
          />
        )}
        {page === 'results' && <Results admin={management} teacher={user.role === 'teacher'} navigation={{location, navigate}} />}
        {page === 'lesson' && !management && <PaperLesson initial={location.lessonScope ?? {}} onScopeChange={scope => navigate(lessonPath(scope), true)} />}
        {page === 'conversions' && management && (user.role === 'admin'
          ? <Conversions systemAdmin />
          : <Alert type="warning" showIcon message="仅系统管理员可访问全局赋分方案管理" action={<Button onClick={() => setPage('dashboard')}>返回工作概览</Button>} />)}
        {page === 'archives' && <ArchiveManager/>}
        {page === 'people' && <Personnel systemAdmin={user.role==='admin'} tab={location.section||'users'} onTab={key=>navigate('#/people/'+key)}/>}
        {page === 'settings' && user.role==='admin' && <Settings tab={location.section||'login'} auditObjectId={location.auditObjectId} onTab={key=>navigate('#/settings/'+key)} />}
        {page === 'scanner' && management && <ScannerDesk key={user.role} systemAdmin={user.role==='admin'} logDeviceId={location.scannerLogDeviceId} onLogClose={()=>navigate(scannerPath(),true)}/>}
        {page === 'account' && <Account user={user} section={location.section} onProfile={acceptUser} onLogout={() => endSession(true)}/>}
        {page === 'about' && <About />}
      </Layout.Content>
    </Layout>
  </Layout>}</ReviewWorkspace></>
}
