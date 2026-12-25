import {bjtTime} from './beijingTime';
import {
	useEffect,
	useRef,
	useState,
	type FormEvent,
} from 'react';
import {ApiError, request, type User} from './api';
import {Brand} from './Brand';
import {LoginFooter} from './LoginFooter';
import {normalizeAssistantUserCode} from './examNavigation';
import {externalOAuthScopes, type ExternalOAuthScope} from './externalAiOAuth';
import type {HomeAiPortal} from './homeAiPrompt';
import './assistant-authorization.css';

type Decision = 'approve' | 'deny';
type Verification = {
	user_code: string;
	scope?: ExternalOAuthScope;
	portal?: HomeAiPortal;
	resource_label?: string | null;
	status: 'pending' | 'approved' | 'denied';
	expires_at: number;
};

function failureMessage(error: unknown) {
	return error instanceof ApiError ? error.message : '暂时无法连接系统，请重试。';
}

export default function AssistantAuthorization({code, home, mobile, offline, onCode, user}: {
	code?: string;
	home: string;
	mobile: boolean;
	offline: boolean;
	onCode: (code?: string) => void;
	user: User;
}) {
	const [enteredCode, setEnteredCode] = useState('');
	const [verification, setVerification] = useState<Verification>();
	const [error, setError] = useState('');
	const [attempt, setAttempt] = useState(0);
	const [decision, setDecision] = useState<Decision>();
	const [closeBlocked, setCloseBlocked] = useState(false);
	const approveButtonRef = useRef<HTMLButtonElement>(null);

	const pending = verification?.status === 'pending';
	const approved = verification?.status === 'approved';
	const requestedScope = verification?.scope ?? (verification?.portal ? `assistant:${verification.portal}` : undefined);
	const permission = requestedScope && Object.hasOwn(externalOAuthScopes, requestedScope)
		? externalOAuthScopes[requestedScope]
		: undefined;

	useEffect(() => {
		if (!code || offline) {
			return;
		}

		const controller = new AbortController();
		const timeout = window.setTimeout(() => controller.abort(new DOMException('授权申请请求超时', 'TimeoutError')), 12_000);
		const query = new URLSearchParams({user_code: code});
		void request<Verification>('/assistant-oauth/verification?' + query, {cache: 'no-store', signal: controller.signal})
			.then(value => {
				if (!controller.signal.aborted) {
					setVerification(value);
				}
			})
			.catch(failure => {
				if (controller.signal.reason?.name !== 'AbortError') {
					setError(failureMessage(failure));
				}
			})
			.finally(() => window.clearTimeout(timeout));
		return () => {
			window.clearTimeout(timeout);
			controller.abort();
		};
	}, [attempt, code, offline]);

	useEffect(() => {
		if (!pending || !permission) {
			return;
		}

		approveButtonRef.current?.focus({preventScroll: true});
	}, [pending, permission, verification?.user_code]);

	function enterCode(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const normalized = normalizeAssistantUserCode(enteredCode);
		if (normalized) {
			onCode(normalized);
		} else {
			setError('请输入 AI 工具显示的 8 位授权码。');
		}
	}

	function retry() {
		setVerification(undefined);
		setError('');
		setAttempt(value => value + 1);
	}

	function closePage() {
		setCloseBlocked(false);
		window.close();
		window.setTimeout(() => {
			if (!window.closed) {
				setCloseBlocked(true);
			}
		}, 200);
	}

	async function decide(value: Decision) {
		if (!verification || verification.status !== 'pending' || decision) {
			return;
		}

		setDecision(value);
		setError('');
		setCloseBlocked(false);
		try {
			setVerification(await request<Verification>('/assistant-oauth/decision', {
				method: 'POST', cache: 'no-store', timeoutMs: 12_000,
				body: JSON.stringify({user_code: verification.user_code, decision: value}),
			}));
		} catch (failure) {
			setError(failureMessage(failure));
		} finally {
			setDecision(undefined);
		}
	}

	return <div className={`login-screen${mobile ? ' is-mobile' : ''}`}>
		<main className='login-content'>
			<section className='login-card assistant-authorization' aria-labelledby='assistant-authorization-title'>
				<Brand login />
				<h1 id='assistant-authorization-title'>外部 AI 授权</h1>
				{offline
					? <>
						<div className='login-error' role='alert'>请联网后重新打开授权页面。</div>
						<button className='login-button primary' type='button' onClick={() => window.location.reload()}>重新加载</button>
					</>
					: !code
						? <form onSubmit={enterCode}>
							<p>输入 AI 工具显示的授权码，查看本次申请。</p>
							{error && <div className='login-error' role='alert'>{error}</div>}
							<div className='login-field'>
								<label htmlFor='assistant-user-code'>授权码</label>
								<div className='login-input'><input id='assistant-user-code' type='text' maxLength={16} required
									autoCapitalize='characters' autoComplete='off' spellCheck={false} placeholder='XXXX-XXXX'
									value={enteredCode} onChange={event => {
										setEnteredCode(event.target.value);
										setError('');
									}} /></div>
							</div>
							<button className='login-button primary' type='submit'>查看申请</button>
						</form>
						: error
							? <>
								<div className='login-error' role='alert'>{error}</div>
								<div className='assistant-authorization-actions'>
									<button className='login-button' type='button' onClick={() => onCode()}>输入其他授权码</button>
									<button className='login-button primary' type='button' onClick={retry}>重试</button>
								</div>
							</>
							: !verification
								? <div className='route-loading' role='status'>正在加载授权申请…</div>
								: !permission
									? <div className='login-error' role='alert'>此授权范围不可用，请让 AI 工具重新发起授权。</div>
									: pending
										? <>
											<p>核对下方授权码与你的 AI 工具显示的一致后，再确认本次授权。</p>
											<code className='assistant-authorization-code'>{verification.user_code}</code>
											<dl className='assistant-authorization-details'>
												<div><dt>授权账号</dt><dd>{user.name || user.username}</dd></div>
												<div><dt>访问范围</dt><dd>{permission.title}</dd></div>
												{verification.resource_label && <div><dt>授权对象</dt><dd>{verification.resource_label}</dd></div>}
												<div><dt>申请有效至</dt><dd>{bjtTime(verification.expires_at * 1000, {hour: '2-digit', minute: '2-digit'}, 'milliseconds')}</dd></div>
											</dl>
											<p>{permission.description}{'review' in permission && <> {permission.review}</>}</p>
											<div className='assistant-authorization-actions'>
												<button className='login-button' type='button' disabled={!!decision} onClick={() => void decide('deny')}>{decision === 'deny' ? '正在拒绝…' : '拒绝授权'}</button>
												<button ref={approveButtonRef} className='login-button primary' type='button' disabled={!!decision} onClick={() => void decide('approve')}>{decision === 'approve' ? '正在授权…' : '确认授权'}</button>
											</div>
										</>
										: <>
											<div className='login-notice' role='status'>{approved ? '已确认授权' : '已拒绝授权'}</div>
											<p>{approved ? `AI 工具将在片刻内自动继续，可直接关闭此标签页。本次访问可在${permission.revokeLocation}撤销。` : '如需重新授权，请让 AI 工具生成新的授权链接。'}</p>
											{approved && <div className='assistant-authorization-actions'>
												<button className='login-button primary' type='button' onClick={closePage}>关闭此页面</button>
											</div>}
											{closeBlocked && <div className='login-notice' role='status'>请直接手动关闭当前标签页并返回 AI 工具。</div>}
										</>}
				<a className='assistant-authorization-home' href={home}>返回工作台</a>
			</section>
		</main>
		<LoginFooter />
	</div>;
}
