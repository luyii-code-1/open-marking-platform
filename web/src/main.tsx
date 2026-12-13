import './pwaCoordinator'
import { initThemeMode } from './themeMode'
import { currentToken, watchChanges } from './api'
import { refreshSiteTitle } from './siteTitle'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { PwaRuntime } from './PwaStatus'
import './login.css'
initThemeMode()
watchChanges(roots => {
  if (!roots || roots.includes('site-title')) void refreshSiteTitle()
})
window.addEventListener('focus', () => { if (!currentToken()) void refreshSiteTitle() })
createRoot(document.getElementById('root')!).render(<React.StrictMode><PwaRuntime><App /></PwaRuntime></React.StrictMode>)
