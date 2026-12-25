import {useEffect, useRef, useState} from 'react';
import {
	ArrowLeftOutlined,
	CheckSquareOutlined,
	FileSearchOutlined,
	ScanOutlined,
} from '@ant-design/icons';
import {
	Segmented,
	Space,
	Tag,
	Typography,
} from 'antd';
import {Button} from './Button';
import {Exceptions} from './Exceptions';
import PaperWorkbench, {type PaperWorkbenchProps} from './PaperWorkbench';
import {exceptionsPath, objectiveReviewPath, paperWorkbenchPath} from './examNavigation';
import './exception-correction-center.css';

export type CenterMode = 'workbench' | 'anomalies' | 'objective';

type Props = {
	initialMode: CenterMode;
	initialProjectId?: string;
	initialGroupId?: string;
	initialSubmissionId?: string;
	initialSheetKey?: string;
	initialPageId?: string;
	initialExceptionId?: string;
	initialBatchId?: string;
	initialView?: PaperWorkbenchProps['initialView'];
	returnHash?: string;
	onNavigate: (hash: string, replace?: boolean) => void;
	onExit: (targetHash?: string) => void;
};

export default function ExceptionCorrectionCenter({
	initialMode,
	initialProjectId,
	initialGroupId,
	initialSubmissionId,
	initialSheetKey,
	initialPageId,
	initialExceptionId,
	initialBatchId,
	initialView,
	returnHash,
	onNavigate,
	onExit,
}: Props) {
	const [mode, setMode] = useState<CenterMode>(initialMode);
	const [activeProjectId, setActiveProjectId] = useState(initialProjectId || '');
	const [activeGroupId, setActiveGroupId] = useState(initialGroupId || '');
	const [activeSubmissionId, setActiveSubmissionId] = useState(initialSubmissionId || '');
	const [savedReturnHash, setSavedReturnHash] = useState(returnHash || '');
	const contextRef = useRef({
		projectId: initialProjectId || '',
		groupId: initialGroupId || '',
		submissionId: initialSubmissionId || '',
	});

	useEffect(() => {
		setMode(initialMode);
	}, [initialMode]);

	useEffect(() => {
		if (initialProjectId !== undefined) {
			const next = initialProjectId || '';
			contextRef.current.projectId = next;
			setActiveProjectId(next);
		}
	}, [initialProjectId]);

	useEffect(() => {
		if (initialGroupId !== undefined) {
			const next = initialGroupId || '';
			contextRef.current.groupId = next;
			setActiveGroupId(next);
		}
	}, [initialGroupId]);

	useEffect(() => {
		if (initialSubmissionId !== undefined) {
			const next = initialSubmissionId || '';
			contextRef.current.submissionId = next;
			setActiveSubmissionId(next);
		}
	}, [initialSubmissionId]);

	useEffect(() => {
		if (returnHash) {
			setSavedReturnHash(returnHash);
		}
	}, [returnHash]);

	function buildModeHash(
		targetMode: CenterMode,
		next: {projectId?: string; groupId?: string; submissionId?: string} = {},
	) {
		const pid = next.projectId !== undefined ? next.projectId : contextRef.current.projectId;
		const gid = next.groupId !== undefined ? next.groupId : contextRef.current.groupId;
		const sid = next.submissionId !== undefined ? next.submissionId : contextRef.current.submissionId;
		if (targetMode === 'workbench') {
			return paperWorkbenchPath({
				projectId: pid || undefined,
				groupId: gid || undefined,
				sheetKey: initialSheetKey,
				pageId: initialPageId,
				exceptionId: initialExceptionId,
				submissionId: sid || undefined,
				batchId: initialBatchId,
				view: initialView,
				returnHash: savedReturnHash || undefined,
			});
		}

		if (targetMode === 'objective') {
			return objectiveReviewPath(gid || undefined, sid || undefined, {
				projectId: pid || undefined,
				returnHash: savedReturnHash || undefined,
			});
		}

		return exceptionsPath({
			tab: 'anomalies',
			projectId: pid || undefined,
			groupId: gid || undefined,
			submissionId: sid || undefined,
			returnHash: savedReturnHash || undefined,
		});
	}

	function syncContext(patch: {projectId?: string; groupId?: string; submissionId?: string}) {
		const next = {
			projectId: patch.projectId !== undefined ? patch.projectId : contextRef.current.projectId,
			groupId: patch.groupId !== undefined ? patch.groupId : contextRef.current.groupId,
			submissionId: patch.submissionId !== undefined ? patch.submissionId : contextRef.current.submissionId,
		};
		contextRef.current = next;
		setActiveProjectId(next.projectId);
		setActiveGroupId(next.groupId);
		setActiveSubmissionId(next.submissionId);
		onNavigate(buildModeHash(mode, next), true);
	}

	function handleModeChange(next: CenterMode) {
		setMode(next);
		onNavigate(buildModeHash(next), true);
	}

	return (
		<div className='ecc-shell' aria-label='异常与纠错工作台'>
			<header className='ecc-header'>
				<div className='ecc-header-left'>
					<Button icon={<ArrowLeftOutlined />} onClick={() => onExit(savedReturnHash || undefined)}>
						返回后台
					</Button>
					<div className='ecc-title-group'>
						<span className='ecc-title'>异常与纠错工作台</span>
						<Tag color='blue' style={{marginInlineEnd: 0}}>全屏工作区</Tag>
					</div>
				</div>

				<div className='ecc-header-center'>
					<Segmented
						value={mode}
						onChange={v => handleModeChange(v as CenterMode)}
						options={[
							{
								value: 'workbench',
								label: (
									<Space size={6}>
										<ScanOutlined />
										<span>答题卡纠错</span>
									</Space>
								),
							},
							{
								value: 'anomalies',
								label: (
									<Space size={6}>
										<FileSearchOutlined />
										<span>异常核查队列</span>
									</Space>
								),
							},
							{
								value: 'objective',
								label: (
									<Space size={6}>
										<CheckSquareOutlined />
										<span>客观题复核</span>
									</Space>
								),
							},
						]}
					/>
				</div>

				<div className='ecc-header-right'>
					<Typography.Text type='secondary' style={{fontSize: 12}}>
						仅系统管理员可操作
					</Typography.Text>
				</div>
			</header>

			<div className='ecc-body'>
				{mode === 'workbench'
					? (
						<PaperWorkbench
							embedded
							initialProjectId={activeProjectId || undefined}
							initialGroupId={activeGroupId || undefined}
							initialSubmissionId={activeSubmissionId || undefined}
							initialSheetKey={initialSheetKey}
							initialPageId={initialPageId}
							initialExceptionId={initialExceptionId}
							initialBatchId={initialBatchId}
							initialView={initialView}
							returnHash={savedReturnHash || undefined}
							onExit={target => onExit(target || savedReturnHash || undefined)}
							onSyncUrl={next => {
								if (next.projectId !== undefined) {
									contextRef.current.projectId = next.projectId || '';
									setActiveProjectId(next.projectId || '');
								}

								if (next.groupId !== undefined) {
									if ((next.groupId || '') !== contextRef.current.groupId) {
										contextRef.current.submissionId = '';
										setActiveSubmissionId('');
									}

									contextRef.current.groupId = next.groupId || '';
									setActiveGroupId(next.groupId || '');
								}

								const nextHash = paperWorkbenchPath({
									...next,
									returnHash: next.returnHash || savedReturnHash || undefined,
								});
								if (window.location.hash !== nextHash) {
									onNavigate(nextHash, true);
								}
							}}
						/>
					)
					: (
						<div className='ecc-scroll-panel'>
							<Exceptions
								initialTab={mode === 'objective' ? 'objective' : 'anomalies'}
								initialProjectId={activeProjectId || undefined}
								initialGroupId={activeGroupId || undefined}
								initialSubmissionId={activeSubmissionId || undefined}
								onContextChange={syncContext}
								onProjectChange={pid => syncContext({projectId: pid})}
								onGroupChange={(gid, pid) => syncContext({
									...(pid !== undefined ? {projectId: pid} : {}),
									groupId: gid,
									...(gid !== contextRef.current.groupId ? {submissionId: ''} : {}),
								})}
								onSubmissionChange={sid => syncContext({submissionId: sid})}
								onTabChange={tab => handleModeChange(tab === 'objective' ? 'objective' : 'anomalies')}
							/>
						</div>
					)}
			</div>
		</div>
	);
}
