import { Suspense, lazy, useEffect, useState } from 'react'
import { ApiError, clearSession, clearSessionNotice, currentSession, currentSessionNotice, currentToken, request, updateSession, watchSession, watchSessionNotice, type AuthSession, type User } from './api'
import { currentWafChallenge, watchWafChallenge, watchWafChallengeResolved } from './wafChallenge'
import { useNavigation } from './useNavigation'
import { apiDocsLoginPath, assistantOAuthPath, guardView, markingPath, readLocation, setExamContextOwner } from './examNavigation'
import { usePageViews } from './usePageViews'
import { Login, type Portal } from './Login'
import { cachedReviewUser, rememberReviewUser } from './reviewStore'
import { loadPage, PageLoading } from './loadPage'
import { resolvePostLoginHash, usePlatform } from './mobilePlatform'

const AuthenticatedApp = loadPage(() => import('./AuthenticatedApp'))
const MobileTeacherApp = loadPage(() => import('./MobileTeacherApp'))
const ApiDocsAccess = loadPage(() => import('./ApiDocsAccess'))
const AssistantAuthorization = loadPage(() => import('./AssistantAuthorization'))
const WafChallengeModal = lazy(() => import('./WafChallengeModal').then(m => ({ default: m.WafChallengeModal })))
export function App() {
  const [user, setUser] = useState<User | null>(null), [checking, setChecking] = useState(() => !!currentToken()), [portal,setPortal] = useState<Portal>(()=>sessionStorage.getItem('omp-portal')==='marking'?'marking':'admin')
  const [offlineAccess,setOfflineAccess]=useState(false),[authToken,setAuthToken]=useState(currentToken),[verifiedToken,setVerifiedToken]=useState('')
  const [sessionNotice,setSessionNoticeState]=useState(currentSessionNotice)
  const [wafMounted, setWafMounted] = useState(() => currentWafChallenge().active)
  const [wafRetry, setWafRetry] = useState(0)
  const { location, navigate } = useNavigation()
  const { platform, setPlatform } = usePlatform()
  function endSession(){if(!clearSession(authToken)&&currentToken())return;sessionStorage.removeItem('omp-review-user');setExamContextOwner('');setUser(null);setOfflineAccess(false)}
  function acceptUser(person:User,expected=authToken){if(currentToken()!==expected)return;setExamContextOwner(person.id);setUser(person);setVerifiedToken(expected);setOfflineAccess(false);void rememberReviewUser(person).catch(()=>{})}
  useEffect(()=>watchSession(value=>setAuthToken(value?.token||'')),[])
  useEffect(()=>watchSessionNotice(setSessionNoticeState),[])
  useEffect(()=>watchWafChallenge(state=>{if(state.active)setWafMounted(true)}),[])
  useEffect(()=>watchWafChallengeResolved(()=>{if(currentToken()&&!user)setWafRetry(count=>count+1)}),[user])
  useEffect(()=>{
    if (!authToken) return
    const initialPage = readLocation(window.location.hash).page
    if (initialPage === 'assistant-oauth') return
    if (platform === 'mobile') void import('./MobileTeacherApp')
    else {
      void import('./AuthenticatedApp')
      if (!initialPage || initialPage === 'dashboard') void import('./Dashboard')
      else if (initialPage === 'exams') void import('./Exams')
    }
  }, [authToken, platform])
  useEffect(()=>{
    let active=true
    if(!authToken){setExamContextOwner('');setUser(null);setOfflineAccess(false);setChecking(false);return}
    setChecking(true);setUser(null);setOfflineAccess(false)
    void (async()=>{
      try{
        const value=await request<AuthSession>('/auth/session',{timeoutMs:8000})
        if(active&&currentToken()===authToken){updateSession(authToken,value);acceptUser(value.user)}
      }catch(error){
        if(!active||currentToken()!==authToken)return
        if(error instanceof ApiError&&error.status===401)endSession()
        else{
          const stored=currentSession(),id=stored?.user_id
          const cached=id&&stored?.deadline&&stored.deadline>Date.now()?await cachedReviewUser(id).catch(()=>undefined):undefined
          if(active&&currentToken()===authToken&&cached&&cached.role!=='admin'){
            const currentLocation = readLocation(window.location.hash)
            setExamContextOwner(cached.id);setUser(cached);setVerifiedToken(authToken);setOfflineAccess(true)
            if(!['marking', 'assistant-oauth'].includes(currentLocation.page) && !currentLocation.apiDocs)navigate(markingPath(),true)
          }
        }
      }finally{if(active)setChecking(false)}
    })()
    return()=>{active=false}
  },[authToken,wafRetry])
  useEffect(()=>{
    if(!user||offlineAccess)return
    if(user.role==='admin'){
      if(portal!=='admin'){setPortal('admin');sessionStorage.setItem('omp-portal','admin')}
      if(location.page==='marking')navigate('#/dashboard',true)
    }else if(user.role==='manager'&&location.page==='marking'&&portal!=='marking'){
      setPortal('marking');sessionStorage.setItem('omp-portal','marking')
    }
    if(location.page==='login' && !location.apiDocs){
      const next:Portal=user.role==='admin'||location.section==='admin'&&user.role==='manager'?'admin':'marking'
      setPortal(next);sessionStorage.setItem('omp-portal',next)
      navigate(platform==='mobile'&&next==='marking'?'#/marking':'#/dashboard',true)
    }
  },[user,offlineAccess,location.page,location.section,location.apiDocs,portal,platform])
  const guardPage = location.page === 'http-guard'
  const assistantAuthorization = location.page === 'assistant-oauth'
  const isTeacherLink = location.page === 'marking' || (platform === 'mobile' && ['lesson', 'results'].includes(location.page))
  const designLink = location.page === 'exams' && !!location.groupId && location.section === 'template'
  const loginPortal = guardPage || designLink ? 'admin' : isTeacherLink ? 'marking' : location.page === 'login' && (location.section === 'admin' || location.section === 'marking') ? location.section : undefined
  const admin = user?.role==='admin'||user?.role==='manager', management = admin && (user.role==='admin'||(portal==='admin'&&location.page!=='marking'))&&!offlineAccess
  const page = management&&location.page==='marking'?'dashboard':offlineAccess?'marking':(location.page==='settings'||location.page==='conversions')&&user?.role==='manager'?'dashboard':management || ['dashboard','marking','lesson','teacher-templates','results','account'].includes(location.page) ? location.page : 'dashboard'
  const waiting = checking || !!user && verifiedToken !== authToken
  const displayed = assistantAuthorization ? null : !user ? (loginPortal ? 'login/' + loginPortal : 'login')
    : guardPage ? (user.role === 'admin' && !offlineAccess ? 'http-guard/' + guardView(location.section) : null)
    : page === 'login' || location.apiDocs ? null : page
  usePageViews(waiting ? null : displayed, guardPage ? guardView(location.section) : assistantAuthorization ? 'assistant-oauth' : window.location.hash)
  const wafOverlay = wafMounted ? <Suspense fallback={null}><WafChallengeModal /></Suspense> : null
  if (assistantAuthorization && window.self !== window.top) return <>{wafOverlay}<main className="screen-center login-content">
    <section className="login-card">
      <h3>AI 助手授权</h3>
      <a className="login-button primary" href={assistantOAuthPath(location.assistantUserCode)} target="_blank" rel="noopener noreferrer">在新标签页打开授权</a>
    </section>
  </main></>
  if (waiting) return <>{wafOverlay}<div className="screen-center"><PageLoading/></div></>
  if (!user) return <>{wafOverlay}<Login portal={loginPortal} mobile={platform === 'mobile'} assistantAuthorization={assistantAuthorization} sessionNotice={sessionNotice} onDismissSessionNotice={clearSessionNotice} onPortal={value=>{
    if (location.page === 'login') navigate(location.apiDocs ? apiDocsLoginPath(location.apiDocs, value) : value ? '#/login/' + value : '#/')
  }} onLogin={(person,selected)=>{
    clearSessionNotice()
    const next:Portal=person.role==='admin'?'admin':(location.page==='marking'?'marking':selected)
    setPortal(next);sessionStorage.setItem('omp-portal',next)
    const hash = window.location.hash
    if (readLocation(hash).apiDocs) setChecking(true)
    else acceptUser(person,currentToken())
    navigate(resolvePostLoginHash(hash, person.role, next, platform), true)
  }} /></>
  if (assistantAuthorization) return <>{wafOverlay}<AssistantAuthorization key={`${user.id}:${authToken}:${location.assistantUserCode || ''}`}
    user={user} code={location.assistantUserCode} mobile={platform === 'mobile'} offline={offlineAccess}
    home={platform === 'mobile' && !management ? markingPath() : '#/dashboard'}
    onCode={code => navigate(assistantOAuthPath(code), true)} /></>
  if (location.apiDocs) return <>{wafOverlay}<ApiDocsAccess key={`${location.apiDocs}:${authToken}`} target={location.apiDocs} authToken={authToken} offline={offlineAccess} /></>
  if (platform === 'mobile' && !management) {
    return <>{wafOverlay}<MobileTeacherApp key={`mobile:${user.id}:${authToken}`} user={user} authToken={authToken} offlineAccess={offlineAccess}
      page={page} location={location} navigate={navigate} setPortal={setPortal}
      acceptUser={acceptUser} endSession={endSession} onSwitchPlatform={setPlatform} /></>
  }
  return <>{wafOverlay}<AuthenticatedApp key={user.id + ':' + authToken} user={user} authToken={authToken} offlineAccess={offlineAccess}
    management={management} page={page} location={location} navigate={navigate} setPortal={setPortal}
    acceptUser={acceptUser} endSession={endSession} onSwitchPlatform={setPlatform} /></>
}
