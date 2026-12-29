import {useEffect, useLayoutEffect, useRef} from 'react';
import {
	dismissMaintenanceModal,
	maintenanceModalKey,
	useMaintenanceModalDismissed,
	useMaintenanceMode,
} from './maintenanceMode';

type Props = {
	suppressModal?: boolean;
	onOpenSettings?: () => void;
};

const bannerHeightVar = '--omp-maintenance-banner-h';
const bannerActiveClass = 'has-maintenance-banner';

function WarningIcon({size = 18}: {size?: number}) {
	return (
		<svg
			width={size}
			height={size}
			viewBox='0 0 24 24'
			fill='none'
			stroke='currentColor'
			strokeWidth='2.1'
			strokeLinecap='round'
			strokeLinejoin='round'
			aria-hidden='true'
		>
			<path d='M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z' />
			<line x1='12' y1='9' x2='12' y2='13' />
			<line x1='12' y1='17' x2='12.01' y2='17' />
		</svg>
	);
}

function clearBannerOffset(previousHeight: number) {
	document.documentElement.classList.remove(bannerActiveClass);
	document.documentElement.style.removeProperty(bannerHeightVar);
	if (previousHeight > 0) {
		window.dispatchEvent(new Event('resize'));
	}
}

export function MaintenanceBanner({suppressModal = false, onOpenSettings}: Props) {
	const state = useMaintenanceMode();
	const dismissedKey = useMaintenanceModalDismissed();
	const bannerRef = useRef<HTMLDivElement>(null);
	const confirmButtonRef = useRef<HTMLButtonElement>(null);
	const previousFocusRef = useRef<HTMLElement | null>(null);
	const stateRef = useRef(state);
	stateRef.current = state;
	const appliedHeightRef = useRef(0);

	const hasSettingsAction = Boolean(onOpenSettings);
	const modalKey = maintenanceModalKey(state);
	const modalOpen = state.enabled && !suppressModal && Boolean(modalKey) && dismissedKey !== modalKey;

	useLayoutEffect(() => {
		const element = bannerRef.current;
		if (!state.enabled || !element) {
			const previous = appliedHeightRef.current;
			appliedHeightRef.current = 0;
			clearBannerOffset(previous);
			return;
		}

		const syncHeight = () => {
			const nextHeight = Math.ceil(element.getBoundingClientRect().height);
			document.documentElement.classList.add(bannerActiveClass);
			document.documentElement.style.setProperty(bannerHeightVar, `${nextHeight}px`);
			if (nextHeight !== appliedHeightRef.current) {
				appliedHeightRef.current = nextHeight;
				window.dispatchEvent(new Event('resize'));
			}
		};

		syncHeight();
		const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(syncHeight);
		observer?.observe(element);
		window.addEventListener('resize', syncHeight);
		return () => {
			observer?.disconnect();
			window.removeEventListener('resize', syncHeight);
		};
	}, [state.enabled, state.message, hasSettingsAction]);

	useLayoutEffect(() => () => {
		const previous = appliedHeightRef.current;
		appliedHeightRef.current = 0;
		clearBannerOffset(previous);
	}, []);

	useEffect(() => {
		if (!modalOpen) {
			const previous = previousFocusRef.current;
			previousFocusRef.current = null;
			if (previous && previous.isConnected) {
				previous.focus();
			}

			return;
		}

		previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		confirmButtonRef.current?.focus();

		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				event.preventDefault();
				dismissMaintenanceModal(stateRef.current);
			}
		};

		window.addEventListener('keydown', onKeyDown);
		return () => {
			window.removeEventListener('keydown', onKeyDown);
		};
	}, [modalOpen]);

	if (!state.enabled) {
		return null;
	}

	const closeModal = () => {
		dismissMaintenanceModal(state);
	};

	const openSettings = () => {
		dismissMaintenanceModal(state);
		onOpenSettings?.();
	};

	return (
		<>
			<div
				ref={bannerRef}
				className='maintenance-banner'
				role='status'
				aria-live='polite'
			>
				<div className='maintenance-banner-inner'>
					<span className='maintenance-banner-icon' aria-hidden='true'>
						<WarningIcon size={18} />
					</span>
					<span className='maintenance-banner-text'>
						<strong>维护模式 · 当前为只读状态</strong>
						{state.message ? `：${state.message}` : '（全部数据暂不可修改）'}
					</span>
					{onOpenSettings && (
						<button type='button' className='maintenance-banner-action' onClick={onOpenSettings}>
							维护设置
						</button>
					)}
				</div>
			</div>
			{modalOpen && (
				<div
					className='maintenance-modal-backdrop'
					onClick={event => {
						if (event.target === event.currentTarget) {
							closeModal();
						}
					}}
				>
					<div
						className='maintenance-modal'
						role='alertdialog'
						aria-modal='true'
						aria-labelledby='maintenance-modal-title'
						aria-describedby='maintenance-modal-desc'
					>
						<div className='maintenance-modal-head'>
							<span className='maintenance-modal-badge' aria-hidden='true'>
								<WarningIcon size={20} />
							</span>
							<h2 id='maintenance-modal-title' className='maintenance-modal-title'>
								维护模式已开启
							</h2>
							<button
								type='button'
								className='maintenance-modal-close'
								aria-label='关闭提示'
								onClick={closeModal}
							>
								×
							</button>
						</div>
						<div id='maintenance-modal-desc' className='maintenance-modal-body'>
							{state.message && (
								<p className='maintenance-modal-message'>{state.message}</p>
							)}
							<p className='maintenance-modal-note'>
								当前系统处于只读状态，可正常查阅和导出，暂不可新增或修改数据。
							</p>
						</div>
						<div className='maintenance-modal-actions'>
							{onOpenSettings && (
								<button type='button' className='maintenance-modal-btn' onClick={openSettings}>
									维护设置
								</button>
							)}
							<button
								ref={confirmButtonRef}
								type='button'
								className='maintenance-modal-btn is-primary'
								onClick={closeModal}
							>
								知道了
							</button>
						</div>
					</div>
				</div>
			)}
		</>
	);
}
