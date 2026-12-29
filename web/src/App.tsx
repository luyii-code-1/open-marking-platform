import {useEffect, useState} from 'react';
import {
	ApiError,
	clearSession,
	clearSessionNotice,
	currentSession,
	currentSessionNotice,
	currentToken,
	request,
	updateSession,
	watchSession,
	watchSessionNotice,
	type AuthSession,
	type User,
} from './api';
import {useNavigation} from './useNavigation';
import {
	assistantOAuthPath,
	trafficView,
	markingPath,
	readLocation,
	setExamContextOwner,
} from './examNavigation';
import {usePageViews} from './usePageViews';
import {useAccountActivity} from './useAccountActivity';
import {Login} from './Login';
import {MaintenanceBanner} from './MaintenanceBanner';
import {cachedReviewUser, rememberReviewUser} from './reviewStore';
import {loadPage, PageLoading} from './loadPage';
import {
	resolvePostLoginHash,
	resolveWorkspacePage,
	usePlatform,
	workspaceHome,
} from './mobilePlatform';

const AuthenticatedApp = loadPage(() => import('./AuthenticatedApp'));
const MobileTeacherApp = loadPage(() => import('./MobileTeacherApp'));
const ApiDocsAccess = loadPage(() => import('./ApiDocsAccess'));
const AssistantAuthorization = loadPage(() => import('./AssistantAuthorization'));
export function App() {
	const [user, setUser] = useState<User | null>(null),
		[checking, setChecking] = useState(() => !!currentToken());
	const [offlineAccess, setOfflineAccess] = useState(false),
		[authToken, setAuthToken] = useState(currentToken),
		[verifiedToken, setVerifiedToken] = useState('');
	const [sessionNotice, setSessionNoticeState] = useState(currentSessionNotice);
	const {location, navigate} = useNavigation();
	const {platform, setPlatform} = usePlatform();
	function endSession(manual = false) {
		if (!clearSession(authToken) && currentToken()) {
			return;
		}

		sessionStorage.removeItem('omp-review-user');
		setExamContextOwner('');
		setUser(null);
		setOfflineAccess(false);
		if (manual) {
			navigate('#/login', true);
		}
	}

	function acceptUser(person: User, expected = authToken) {
		if (currentToken() !== expected) {
			return;
		}

		setExamContextOwner(person.id);
		setUser(person);
		setVerifiedToken(expected);
		setOfflineAccess(false);
		void rememberReviewUser(person).catch(() => {});
	}

	function handleLogin(person: User) {
		const hash = window.location.hash;
		if (readLocation(hash).apiDocs) {
			setChecking(true);
		} else {
			acceptUser(person, currentToken());
		}

		navigate(resolvePostLoginHash(hash, person.role, platform), true);
	}

	useEffect(() => watchSession(value => setAuthToken(value?.token || '')), []);
	useEffect(() => watchSessionNotice(setSessionNoticeState), []);
	useEffect(() => {
		if (!authToken) {
			return;
		}

		const initialPage = readLocation(window.location.hash).page;
		if (initialPage === 'assistant-oauth') {
			return;
		}

		if (platform === 'mobile') {
			void import('./MobileTeacherApp');
		} else {
			void import('./AuthenticatedApp');
			if (!initialPage || initialPage === 'dashboard') {
				void import('./Dashboard');
			} else if (initialPage === 'exams') {
				void import('./Exams');
			} else if (initialPage === 'paper-workbench') {
				void import('./PaperWorkbench');
			}
		}
	}, [authToken, platform]);
	useEffect(() => {
		let active = true;
		if (!authToken) {
			setExamContextOwner('');
			setUser(null);
			setOfflineAccess(false);
			setChecking(false);
			return;
		}

		setChecking(true);
		setUser(null);
		setOfflineAccess(false);
		void (async () => {
			try {
				const value = await request<AuthSession>('/auth/session', {timeoutMs: 8000});
				if (active && currentToken() === authToken) {
					updateSession(authToken, value);
					acceptUser(value.user);
				}
			} catch (error) {
				if (!active || currentToken() !== authToken) {
					return;
				}

				if (error instanceof ApiError && error.status === 401) {
					endSession();
				} else {
					const stored = currentSession(),
						id = stored?.user_id;
					const cached = id && stored?.deadline && stored.deadline > Date.now() ? await cachedReviewUser(id).catch(() => undefined) : undefined;
					if (active && currentToken() === authToken && cached && cached.role !== 'admin') {
						const currentLocation = readLocation(window.location.hash);
						setExamContextOwner(cached.id);
						setUser(cached);
						setVerifiedToken(authToken);
						setOfflineAccess(true);
						if (!['marking', 'assistant-oauth'].includes(currentLocation.page) && !currentLocation.apiDocs) {
							navigate(markingPath(), true);
						}
					}
				}
			} finally {
				if (active) {
					setChecking(false);
				}
			}
		})();

		return () => {
			active = false;
		};
	}, [authToken]);
	useEffect(() => {
		if (!user || offlineAccess || verifiedToken !== authToken) {
			return;
		}

		const hash = window.location.hash;
		const target = resolvePostLoginHash(hash, user.role, platform);
		if (hash !== target) {
			navigate(target, true);
		}
	}, [user, offlineAccess, verifiedToken, authToken, location, platform]);
	const trafficPage = location.page === 'site-traffic';
	const assistantAuthorization = location.page === 'assistant-oauth';
	const management = user?.role === 'admin' && !offlineAccess;
	const page = user ? resolveWorkspacePage(location, user.role, offlineAccess) : 'dashboard';
	const waiting = checking || (!!user && verifiedToken !== authToken);
	const onMaintenanceRoute = location.page === 'settings' && location.section === 'maintenance';
	const isMaintenanceSettingsPage = Boolean(user && management && !waiting && !assistantAuthorization && !location.apiDocs && onMaintenanceRoute);
	const suppressMaintenanceModal = isMaintenanceSettingsPage || (waiting && onMaintenanceRoute);
	const openMaintenanceSettings = user && management && !waiting && !assistantAuthorization && !location.apiDocs && !isMaintenanceSettingsPage
		? () => navigate('#/settings/maintenance')
		: undefined;
	const displayed = assistantAuthorization
		? null
		: !user
			? 'login'
			: trafficPage
				? (user.role === 'admin' && !offlineAccess ? 'site-traffic/' + trafficView(location.section) : null)
				: page === 'login' || location.apiDocs ? null : page;
	usePageViews(waiting ? null : displayed, trafficPage ? trafficView(location.section) : assistantAuthorization ? 'assistant-oauth' : window.location.hash);
	const verified = user && !waiting && !offlineAccess && verifiedToken === authToken;
	const embeddedAuthorization = assistantAuthorization && window.self !== window.top;
	useAccountActivity(verified && !embeddedAuthorization ? authToken : '', user?.role || '', location, management && !assistantAuthorization && !location.apiDocs ? 'desktop' : platform);
	let content;
	if (embeddedAuthorization) {
		content = <main className='screen-center login-content'>
			<section className='login-card'>
				<h3>AI 助手授权</h3>
				<a className='login-button primary' href={assistantOAuthPath(location.assistantUserCode)} target='_blank' rel='noopener noreferrer'>在新标签页打开授权</a>
			</section>
		</main>;
	} else if (waiting) {
		content = <div className='screen-center'><PageLoading/></div>;
	} else if (!user) {
		content = <Login mobile={platform === 'mobile'} assistantAuthorization={assistantAuthorization}
			sessionNotice={sessionNotice} onDismissSessionNotice={clearSessionNotice} onLogin={handleLogin} />;
	} else if (assistantAuthorization) {
		content = <AssistantAuthorization key={`${user.id}:${authToken}:${location.assistantUserCode || ''}`}
			user={user} code={location.assistantUserCode} mobile={platform === 'mobile'} offline={offlineAccess}
			home={workspaceHome(user.role, platform)}
			onCode={code => navigate(assistantOAuthPath(code), true)} />;
	} else if (location.apiDocs) {
		content = <ApiDocsAccess key={`${location.apiDocs}:${authToken}`} target={location.apiDocs} authToken={authToken} offline={offlineAccess} />;
	} else if (platform === 'mobile' && (!management || page === 'results')) {
		content = <MobileTeacherApp key={`mobile:${user.id}:${authToken}`} user={user} authToken={authToken} offlineAccess={offlineAccess}
			page={page} location={location} navigate={navigate}
			acceptUser={acceptUser} endSession={endSession} onSwitchPlatform={setPlatform} />;
	} else {
		content = <AuthenticatedApp key={user.id + ':' + authToken} user={user} authToken={authToken} offlineAccess={offlineAccess}
			management={management} page={page} location={location} navigate={navigate}
			acceptUser={acceptUser} endSession={endSession} onSwitchPlatform={setPlatform} />;
	}

	return (
		<>
			<MaintenanceBanner suppressModal={suppressMaintenanceModal} onOpenSettings={openMaintenanceSettings} />
			{content}
		</>
	);
}
