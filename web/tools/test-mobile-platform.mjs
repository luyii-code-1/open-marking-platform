import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const navSource = await readFile(new URL('../src/examNavigation.ts', import.meta.url), 'utf8')
const navOut = ts.transpileModule(navSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText
const navUrl = `data:text/javascript;base64,${Buffer.from(navOut).toString('base64')}`
const { readLocation } = await import(navUrl)

const rawSource = await readFile(new URL('../src/mobilePlatform.ts', import.meta.url), 'utf8')
const patchedSource = rawSource
  .replace(/import\s*\{\s*useCallback,\s*useEffect,\s*useState\s*\}\s*from\s*'react';?/, 'const useCallback = (f) => f; const useEffect = () => {}; const useState = (v) => [typeof v === "function" ? v() : v, () => {}]')
  .replace("from './examNavigation'", `from '${navUrl}'`)
const { outputText } = ts.transpileModule(patchedSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } })
const {
  readPlatformQuery,
  detectDefaultPlatform,
  resolvePlatform,
  isMobileWideLayout,
  buildPlatformUrl,
  resolvePostLoginHash,
  resolveWorkspacePage,
  canOpenWorkspacePage,
} = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)

// 1. Explicit ?platform=mobile / desktop query parsing & precedence
assert.equal(readPlatformQuery('?platform=mobile'), 'mobile')
assert.equal(readPlatformQuery('?platform=DESKTOP&foo=1'), 'desktop')
assert.equal(readPlatformQuery('?platform=tablet'), null)
assert.equal(readPlatformQuery(''), null)

const desktopEnv = {
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
  maxTouchPoints: 0,
  width: 1440,
  height: 900,
  coarsePointer: false,
}
assert.equal(resolvePlatform('?platform=mobile', null, desktopEnv), 'mobile')
assert.equal(resolvePlatform('?platform=desktop', 'mobile', {
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
  maxTouchPoints: 5,
  width: 390,
  height: 844,
  coarsePointer: true,
}), 'desktop')

// 2. Default detection: phone portrait, phone landscape, tablet, narrow desktop window
const iphoneUA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
const androidPhoneUA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
const androidTabletUA = 'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const ipadDesktopUA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'

assert.equal(detectDefaultPlatform({ userAgent: iphoneUA, maxTouchPoints: 5, width: 390, height: 844, coarsePointer: true }), 'mobile')
assert.equal(detectDefaultPlatform({ userAgent: iphoneUA, maxTouchPoints: 5, width: 844, height: 390, coarsePointer: true }), 'mobile', 'Phone landscape must remain mobile')
assert.equal(detectDefaultPlatform({ userAgent: androidPhoneUA, maxTouchPoints: 5, width: 915, height: 412, coarsePointer: true }), 'mobile', 'Android phone landscape must remain mobile')
assert.equal(detectDefaultPlatform({ userAgent: androidTabletUA, maxTouchPoints: 5, width: 800, height: 1280, coarsePointer: true }), 'mobile', 'Android tablet defaults to touch layout')
assert.equal(detectDefaultPlatform({ userAgent: ipadDesktopUA, maxTouchPoints: 5, width: 768, height: 1024, coarsePointer: true }), 'mobile', 'iPad defaults to touch layout')
assert.equal(detectDefaultPlatform({ userAgent: ipadDesktopUA, maxTouchPoints: 5, width: 1366, height: 1024, coarsePointer: false }), 'mobile', 'Landscape iPad with a trackpad stays in touch layout')
assert.equal(detectDefaultPlatform({ ...desktopEnv, width: 500, height: 800 }), 'desktop', 'Narrow desktop window stays desktop by default')
assert.equal(detectDefaultPlatform({ ...desktopEnv, maxTouchPoints: 10, width: 500, height: 800, coarsePointer: true }), 'desktop', 'A narrow window on a touch laptop stays desktop')
assert.equal(detectDefaultPlatform({ userAgent: 'CustomPWA/1.0', maxTouchPoints: 5, width: 390, height: 780, coarsePointer: true }), 'mobile', 'Coarse-pointer small viewport defaults to mobile')

// 3. Landscape wide layout threshold for mobile marking
assert.equal(isMobileWideLayout(390, 844), false)
assert.equal(isMobileWideLayout(520, 390), false)
assert.equal(isMobileWideLayout(667, 375), true)
assert.equal(isMobileWideLayout(844, 390), true)

// 4. Platform URL preservation
assert.equal(
  buildPlatformUrl('https://omp.gfzx.com/?foo=1#/marking/projects/p1/review/t1/q1', 'desktop'),
  '/?foo=1&platform=desktop#/marking/projects/p1/review/t1/q1',
)
assert.equal(
  buildPlatformUrl('https://omp.gfzx.com/?platform=desktop#/marking/projects/p1', 'mobile'),
  '/?platform=mobile#/marking/projects/p1',
)

// 5. Post-login deep link restoration & role authorization
const taskDeepLink = '#/marking/projects/p1/review/t1/q1'
const cardLink = '#/teacher-templates/card-1'
for (const role of ['teacher', 'manager', 'admin']) {
  for (const platform of ['mobile', 'desktop']) {
    const home = role !== 'admin' && platform === 'mobile' ? '#/marking' : '#/dashboard'
    for (const entry of ['', '#/', '#/login', '#/login/admin', '#/login/marking', '#/login?portal=admin']) {
      assert.equal(resolvePostLoginHash(entry, role, platform), home)
    }
    for (const page of ['people', 'settings', 'exams', 'site-traffic', 'scanner']) {
      assert.equal(canOpenWorkspacePage(page, role), role === 'admin')
      assert.equal(resolvePostLoginHash('#/' + page, role, platform), role === 'admin' ? '#/' + page : home)
    }
    const legacyDocs = '#/login/admin?apiDocs=%2Fapi%2Fcard%2Fdocs'
    assert.equal(resolvePostLoginHash(legacyDocs, role, platform), '#/login?apiDocs=%2Fapi%2Fcard%2Fdocs')
    assert.equal(resolvePostLoginHash(cardLink, role, platform), cardLink)
  }
}
assert.equal(resolvePostLoginHash(taskDeepLink, 'teacher', 'mobile'), taskDeepLink)
assert.equal(resolvePostLoginHash(taskDeepLink, 'manager', 'mobile'), taskDeepLink)
assert.equal(resolvePostLoginHash(taskDeepLink, 'admin', 'mobile'), '#/dashboard', 'Admin is not routed into marking')
assert.equal(resolvePostLoginHash('', 'teacher', 'mobile'), '#/marking', 'Mobile teacher default entry is marking')
const docsLink = '#/login?apiDocs=%2Fdocs'
assert.equal(resolvePostLoginHash(docsLink, 'teacher', 'mobile'), docsLink)
assert.equal(resolvePostLoginHash(docsLink, 'admin', 'desktop'), docsLink)
assert.equal(resolvePostLoginHash('#/login?apiDocs=https%3A%2F%2Fexternal.test', 'teacher', 'desktop'), '#/dashboard')
const assistantLink = '#/assistant-oauth?code=BCDF-GHJK'
for (const [role, platform] of [['teacher', 'mobile'], ['manager', 'desktop'], ['admin', 'desktop']]) {
  assert.equal(resolvePostLoginHash(assistantLink, role, platform), assistantLink)
  assert.equal(resolvePostLoginHash('#/assistant-oauth?code=bcdfghjk&redirect=https%3A%2F%2Fexternal.test', role, platform), assistantLink)
}
assert.equal(resolvePostLoginHash('#/assistant-oauth?code=invalid', 'teacher', 'mobile'), '#/assistant-oauth')
assert.equal(resolvePostLoginHash('#/assistant-oauth/other?code=BCDF-GHJK', 'teacher', 'mobile'), '#/marking')
assert.equal(resolvePostLoginHash('#/exams/p1', 'teacher', 'mobile'), '#/marking', 'Teacher cannot enter management exam route')
const templateVersionLink = '#/exams/p1/subjects/s1/grades/g1/cards/c1/template/v1'
assert.equal(resolvePostLoginHash(templateVersionLink, 'admin', 'desktop'), templateVersionLink)
assert.equal(resolvePostLoginHash(templateVersionLink, 'manager', 'desktop'), '#/dashboard')
assert.equal(resolvePostLoginHash(templateVersionLink, 'teacher', 'mobile'), '#/marking')
assert.equal(resolvePostLoginHash('#/site-traffic/traffic', 'teacher', 'mobile'), '#/marking')
assert.equal(resolvePostLoginHash('#/site-traffic/traffic', 'admin', 'desktop'), '#/site-traffic/traffic')
assert.equal(resolvePostLoginHash('#/lesson', 'teacher', 'mobile'), '#/lesson')
assert.equal(resolvePostLoginHash('#/lesson?project=p1', 'admin', 'desktop'), '#/dashboard')
assert.equal(resolvePostLoginHash('#/lesson?project=p1', 'manager', 'desktop'), '#/lesson?project=p1')
const scoreAdminLink = '#/exams/p1/subjects/s1/grades/g1/cards/c1/results'
assert.equal(resolvePostLoginHash(scoreAdminLink, 'admin', 'desktop'), scoreAdminLink)
for (const role of ['teacher', 'manager']) {
  for (const platform of ['mobile', 'desktop']) {
    assert.equal(resolvePostLoginHash(scoreAdminLink, role, platform), platform === 'mobile' ? '#/marking' : '#/dashboard')
    for (const link of ['#/results?project=p1&cls=k1&card=c1', '#/lesson?project=p1&cls=k1&card=c1']) {
      assert.equal(resolvePostLoginHash(link, role, platform), link)
    }
  }
}
assert.equal(resolvePostLoginHash('#/subject-catalog', 'admin', 'desktop'), '#/people/tags')
assert.equal(resolvePostLoginHash('#/subject-catalog', 'manager', 'desktop'), '#/dashboard')
assert.equal(resolvePostLoginHash('#/subject-catalog', 'teacher', 'mobile'), '#/marking')
assert.equal(resolvePostLoginHash('#/settings/backups', 'manager', 'desktop'), '#/dashboard', 'Manager cannot enter system settings')
for (const section of ['api', 'oauth', 'domain', 'feedback', 'title']) {
  const path = '#/settings/' + section
  assert.deepEqual(readLocation(path), { page: 'settings', section })
  assert.equal(resolvePostLoginHash(path, 'admin', 'desktop'), path)
  assert.equal(resolvePostLoginHash(path, 'admin', 'mobile'), path)
  assert.equal(resolvePostLoginHash(path, 'manager', 'desktop'), '#/dashboard')
  assert.equal(resolvePostLoginHash(path, 'teacher', 'mobile'), '#/marking')
}
const scannerLogs = '#/scanner/devices/device-1/logs'
assert.equal(resolvePostLoginHash(scannerLogs, 'admin', 'desktop'), scannerLogs)
assert.equal(resolvePostLoginHash(scannerLogs, 'manager', 'desktop'), '#/dashboard')
assert.equal(resolvePostLoginHash(scannerLogs, 'teacher', 'desktop'), '#/dashboard')
assert.equal(resolvePostLoginHash('#/conversions', 'manager', 'mobile'), '#/marking')
assert.equal(resolvePostLoginHash('https://example.com', 'teacher', 'mobile'), '#/marking')
for (const role of ['admin', 'manager', 'teacher']) {
  assert.equal(resolvePostLoginHash('#/about', role, 'desktop'), '#/about')
}

console.log('Mobile platform & routing passed: query override, UA/CSS/landscape/tablet/narrow-desktop detection, and post-login deep-link restoration')

for (const role of ['admin','manager','teacher']) {
 assert.equal(canOpenWorkspacePage('exam-progress',role),true)
 assert.equal(resolvePostLoginHash('#/exams/exam-1/progress',role,'mobile'),'#/exams/exam-1/progress')
}
const legacyProgressLoc = readLocation('#/exams/exam-1/progress')
assert.equal(resolveWorkspacePage(legacyProgressLoc, 'teacher', false), 'exam-progress')
assert.equal(resolveWorkspacePage(legacyProgressLoc, 'manager', false), 'exam-progress')
assert.equal(resolveWorkspacePage(legacyProgressLoc, 'admin', false), 'exams')
assert.equal(resolveWorkspacePage(legacyProgressLoc, 'teacher', true), 'marking')
assert.equal(resolvePostLoginHash('#/exams/exam-1', 'teacher', 'mobile'),'#/marking')
assert.equal(resolvePostLoginHash('#/site-traffic/review', 'teacher', 'mobile'),'#/marking')
