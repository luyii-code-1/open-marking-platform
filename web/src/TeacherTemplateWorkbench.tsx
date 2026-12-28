import {
	isTemplateAdopted,
	statusMeta,
	templateExamId,
	templateExamName,
	type TeacherTemplateRow,
	type TemplateOptionsData,
} from './teacherTemplate';
import {
	AdoptTargetFields,
	buildAdoptPayload,
	createInitialAdoptTarget,
	type AdoptTargetValue,
} from './AdoptTargetFields';
import {sanitizeExportFilename} from './ReportToolkit';
import {AnswerKeyPanel, AnswerStatusTag} from './AnswerKeyPanel';
import {copyPreparedAiPrompt} from './aiPromptClipboard';
import {
	useEffect,
	useMemo,
	useReducer,
	useRef,
	useState,
} from 'react';
import {
	Alert,
	App,
	Card,
	Checkbox,
	Drawer,
	Form,
	Input,
	InputNumber,
	Modal,
	Radio,
	Segmented,
	Select,
	Space,
	Steps,
	Tabs,
	Tag,
	Tooltip,
	Typography,
	Upload,
} from 'antd';
import {
	ArrowLeftOutlined,
	BookOutlined,
	BranchesOutlined,
	CheckCircleOutlined,
	CopyOutlined,
	DownloadOutlined,
	ExpandAltOutlined,
	EyeOutlined,
	FileTextOutlined,
	HistoryOutlined,
	PlusOutlined,
	SaveOutlined,
	ShrinkOutlined,
	TagOutlined,
} from '@ant-design/icons';
import {Button} from './Button';
import {CompatibleTemplateEditor} from './CompatibleTemplateEditor';
import {ObjectiveEditor} from './ObjectiveEditor';
import {Paper, type TextTarget} from './PrintPaper';
import {QuestionSettings} from './QuestionSettings';
import {GradeTag, classTagColor} from './SchoolTags';
import {MultiTagPicker, TagPicker, type TagOption} from './TagPicker';
import {
	ApiError,
	announceChanges,
	apiResponse,
	download,
	request,
	requestBlob,
	send,
	type Question,
	type Row,
	type Template,
} from './api';
import {TeacherDraft, teacherChanges} from './teacherTemplateSync';
import {DraftConflictReview} from './DraftConflictReview';
import {questionNumbers, splitQuestions} from './mergeQuestions';
import {questionNumberStr} from './questionNumbers';
import {AddSubjectiveModal} from './AddSubjectiveModal';
import {SubjectiveEditor} from './SubjectiveEditor';
import {moveObjectiveGroup} from './objectiveLayout';
import {
	applyQuestionMeta,
	editSheetText,
	updateRegionConfig,
	type QuestionMetaPatch,
} from './sheetEditing';
import {
	createFreshSubjectiveRegion,
	initialNoteRegion,
	isOverlayNote,
	syncAutoForbiddenRegions,
	syncSubjectiveQuestionHeights,
	uniformSubjectiveWidths,
} from './sheetRegions';
import {autoResolveTemplateIssues} from './sheetAutoFix';
import {subjectiveLayoutKey} from './subjectiveLayout';
import {SubjectSpecialSettings} from './SubjectSpecialSettings';
import {TemplateLayoutPanel} from './TemplateLayoutPanel';
import {TemplateVersionHistoryDrawer} from './TemplateVersionHistoryDrawer';
import {canExportTeacherPrintPdf} from './templateWorkflow';
import {analyzeSubjectSections, isTechnologySubject} from './subjectSections';
import {useUnsavedChanges} from './useNavigation';

const {Text} = Typography;

export type PublishToCardResult = {
	template_id: string;
	group_id: string;
	project_id?: string | null;
	subject_id?: string | null;
	revision: number;
	pdf_url: string;
	pdf_cached?: boolean;
	published?: boolean;
	template?: Template;
	teacher_template?: TeacherTemplateRow;
	group?: Row;
	subject?: Row;
	project?: Row;
};

export function TeacherPublishExportModal({
	open,
	row,
	dirty = false,
	onClose,
	onPublished,
	onConflict,
}: {
	open: boolean;
	row: TeacherTemplateRow | null;
	dirty?: boolean;
	onClose: () => void;
	onPublished?: (result: PublishToCardResult) => void | Promise<void>;
	onConflict?: () => void;
}) {
	const {message} = App.useApp();
	const [step, setStep] = useState<0 | 1>(0);
	const [confirmed, setConfirmed] = useState(false);
	const [showArchived, setShowArchived] = useState(false);
	const [optionsLoading, setOptionsLoading] = useState(false);
	const [optionsError, setOptionsError] = useState('');
	const [optionsData, setOptionsData] = useState<TemplateOptionsData>({
		projects: [], exam_subjects: [], groups: [], grades: [], subjects: [], tag_colors: {},
	});
	const [targetSpec, setTargetSpec] = useState<AdoptTargetValue>(() => createInitialAdoptTarget([]));
	const [publishName, setPublishName] = useState('');
	const [submitting, setSubmitting] = useState(false);
	const [downloadingOnly, setDownloadingOnly] = useState(false);
	const [issues, setIssues] = useState<string[]>([]);
	const [submitError, setSubmitError] = useState('');
	const initializedForRef = useRef('');

	const alreadyPublished = Boolean(
		row
		&& !dirty
		&& isTemplateAdopted(row)
		&& row.adopted_template_id
		&& row.status === 'approved',
	);

	const questionCount = row?.question_count ?? row?.definition?.questions?.length ?? 0;
	const totalPoints = row?.total_points ?? row?.definition?.questions?.reduce((sum, q) => sum + Number(q.points || 0), 0) ?? 0;
	const paperText = `${row?.definition?.paper || 'A4'} ${row?.definition?.sides || 2}面`;

	useEffect(() => {
		if (!open || !row) {
			initializedForRef.current = '';
			return;
		}

		setStep(0);
		setConfirmed(false);
		setShowArchived(false);
		setPublishName(row.name || '');
		setIssues([]);
		setSubmitError('');
		setOptionsError('');
	}, [open, row?.id]);

	useEffect(() => {
		if (!open || !row || step !== 1) {
			return;
		}

		let active = true;
		setOptionsLoading(true);
		setOptionsError('');
		void request<TemplateOptionsData>(
			`/teacher-templates/options?include_archived=${showArchived ? 'true' : 'false'}&template_id=${encodeURIComponent(row.id)}&for_publish=true`,
			{cache: 'no-store'},
		)
			.then(data => {
				if (!active) {
					return;
				}

				setOptionsData(data);
				const initKey = `${row.id}:${row.version}`;
				if (initializedForRef.current !== initKey) {
					initializedForRef.current = initKey;
					setTargetSpec(createInitialAdoptTarget(data.projects || [], {
						targetGroupId: row.adopted_group_id || row.target_group_id || undefined,
						subjectName: row.subject_name || '',
						projectId: templateExamId(row) || undefined,
						gradeName: row.grade_name || '',
						groupName: row.target_group_name || '',
						optionGroups: data.groups || [],
						canCreateProject: data.publish_permissions?.can_create_project !== false,
					}));
				}
			})
			.catch(error => {
				if (active) {
					setOptionsError((error as Error).message || '加载考试与题卡选项失败');
				}
			})
			.finally(() => {
				if (active) {
					setOptionsLoading(false);
				}
			});
		return () => {
			active = false;
		};
	}, [open, row, step, showArchived]);

	if (!row) {
		return null;
	}

	async function handleDirectDownload() {
		if (!row?.adopted_template_id || downloadingOnly || submitting) {
			return;
		}

		setDownloadingOnly(true);
		setSubmitError('');
		try {
			await download(
				`/templates/${row.adopted_template_id}/pdf`,
				`${sanitizeExportFilename(row.name, '正式答题卡')}.pdf`,
			);
			message.success(
				row.published_revision
					? `已开始下载正式打印稿（R${row.published_revision}）`
					: '已开始下载正式打印稿',
			);
			onClose();
		} catch (e) {
			setSubmitError((e as Error).message || '下载正式打印稿失败');
		} finally {
			setDownloadingOnly(false);
		}
	}

	async function handlePublishAndDownload() {
		if (!row || submitting || downloadingOnly) {
			return;
		}

		const built = buildAdoptPayload(targetSpec);
		if (built.error || !built.payload) {
			message.warning(built.error || '请完善发布目标题卡');
			return;
		}

		setSubmitting(true);
		setIssues([]);
		setSubmitError('');
		try {
			const payload = {
				confirmed: true,
				expected_version: row.version,
				...built.payload,
				...(publishName.trim() ? {name: publishName.trim()} : {}),
			};
			const call = apiResponse(`/teacher-templates/${row.id}/publish-to-card`, {
				method: 'POST',
				body: JSON.stringify(payload),
			});
			const response = await call.response;
			if (!response.ok) {
				const errData = await response.json().catch(() => ({})) as {detail?: unknown; issues?: unknown};
				const detail = typeof errData.detail === 'string'
					? errData.detail
					: errData.detail
						? JSON.stringify(errData.detail)
						: `发布失败（${response.status}）`;
				if (response.status === 422) {
					const list = Array.isArray(errData.issues)
						? errData.issues.map(item => String(item)).filter(Boolean)
						: [];
					setIssues(list);
					setSubmitError(detail || '题卡校验未通过，请修正后重试');
					return;
				}

				if (response.status === 409) {
					onConflict?.();
				}

				throw new ApiError(detail, response.status, response.headers.get('X-OMP-Error-Code'));
			}

			const result = await response.json() as PublishToCardResult;
			announceChanges(['/projects', '/subjects', '/groups', '/grades', '/templates', '/teacher-templates']);
			await onPublished?.(result);
			const pdfPath = result.pdf_url || `/templates/${result.template_id}/pdf`;
			const filename = `${sanitizeExportFilename(result.template?.name || publishName.trim() || row.name, '正式答题卡')}.pdf`;
			try {
				await download(pdfPath, filename);
				message.success(`已发布正式版 R${result.revision}，正式打印稿已开始下载`);
			} catch (dlError) {
				message.warning(`已发布正式版 R${result.revision}，但自动下载失败：${(dlError as Error).message}`);
			}

			onClose();
		} catch (e) {
			setSubmitError((e as Error).message || '发布并导出失败');
		} finally {
			setSubmitting(false);
		}
	}

	const busy = submitting || downloadingOnly;
	const canSelectTarget = row.can_self_publish !== false;

	return (
		<Modal
			title='导出正式打印稿'
			open={open}
			width={620}
			onCancel={() => !busy && onClose()}
			footer={
				step === 0
					? (
						<Space wrap>
							<Button disabled={busy} onClick={onClose}>取消</Button>
							{alreadyPublished && canSelectTarget && (
								<Button disabled={!confirmed || busy} onClick={() => setStep(1)}>
									重新选择目标发布
								</Button>
							)}
							{alreadyPublished
								? (
									<Button
										type='primary'
										icon={<DownloadOutlined />}
										disabled={!confirmed || busy}
										loading={downloadingOnly}
										onClick={() => void handleDirectDownload()}
									>
										直接下载正式打印稿
									</Button>
								)
								: (
									<Button
										type='primary'
										disabled={!confirmed || busy}
										onClick={() => setStep(1)}
									>
										确认无误，选择发布题卡
									</Button>
								)}
						</Space>
					)
					: (
						<Space>
							<Button disabled={busy} onClick={() => setStep(0)}>上一步</Button>
							<Button disabled={busy} onClick={onClose}>取消</Button>
							<Button
								type='primary'
								icon={<DownloadOutlined />}
								loading={submitting}
								disabled={optionsLoading || busy}
								onClick={() => void handlePublishAndDownload()}
							>
								发布并导出正式打印稿
							</Button>
						</Space>
					)
			}
		>
			<Space direction='vertical' size={14} style={{width: '100%'}}>
				{!alreadyPublished && (
					<Steps
						size='small'
						current={step}
						items={[{title: '核对确认'}, {title: '选择发布题卡'}]}
					/>
				)}

				{step === 0 && (
					<>
						<div style={{
							padding: '10px 12px',
							borderRadius: 6,
							border: '1px solid #e2e8f0',
							background: 'var(--bg-subtle, #f8fafc)',
							display: 'flex',
							alignItems: 'center',
							justifyContent: 'space-between',
							gap: 8,
							flexWrap: 'wrap',
						}}>
							<Text strong>{row.name}</Text>
							<Text type='secondary' style={{fontSize: 12.5}}>
								{questionCount} 题 · {totalPoints} 分 · {paperText}
							</Text>
						</div>

						{alreadyPublished
							? (
								<Alert
									type='success'
									showIcon
									message={`已发布正式版${row.published_revision ? ` R${row.published_revision}` : ''}${templateExamName(row) ? ` · ${templateExamName(row)}` : ''}`}
									description='可直接下载当前已发布正式打印稿，或勾选确认后重新选择目标题卡发布新版本。'
								/>
							)
							: (
								<Alert
									type='warning'
									showIcon
									message='导出前请仔细核对以下内容'
									description='请确认题号顺序、各题分值、版式排版、选择题选项数及纸型面数完全无误。发布后将生成正式打印稿 PDF 并供扫描识读使用。'
								/>
							)}

						<Checkbox checked={confirmed} onChange={e => setConfirmed(e.target.checked)}>
							我已核对题号、分值、版式、选项数及纸型无误
						</Checkbox>

						{submitError && (
							<Alert type='error' showIcon message={submitError} />
						)}
					</>
				)}

				{step === 1 && (
					<>
						{optionsError && (
							<Alert type='error' showIcon message={optionsError} />
						)}
						{submitError && (
							<Alert
								type='error'
								showIcon
								message={submitError}
								description={issues.length > 0
									? (
										<ul className='validation-issues' style={{marginBottom: 0, paddingInlineStart: 18}}>
											{issues.map((issue, idx) => <li key={idx}>{issue}</li>)}
										</ul>
									)
									: undefined}
							/>
						)}
						<AdoptTargetFields
							value={targetSpec}
							onChange={setTargetSpec}
							projects={optionsData.projects || []}
							subjects={optionsData.exam_subjects || []}
							examSubjects={optionsData.exam_subjects || []}
							groups={[]}
							optionGroups={optionsData.groups || []}
							grades={optionsData.grades || []}
							subjectTags={optionsData.subjects || []}
							disabled={busy || optionsLoading}
							showArchived={showArchived}
							onShowArchivedChange={setShowArchived}
							allowArchivedSelect={false}
							allowGroupName
							showCreateHint
							canCreateProject={optionsData.publish_permissions?.can_create_project !== false}
							canCreateGrade={optionsData.publish_permissions?.can_create_grade !== false}
						/>
						<div>
							<div style={{fontSize: 13, fontWeight: 500, marginBottom: 6}}>正式题卡名称（选填）</div>
							<Input
								maxLength={100}
								disabled={busy}
								value={publishName}
								onChange={e => setPublishName(e.target.value)}
								placeholder={row.name || '留空沿用当前题卡名称'}
							/>
						</div>
					</>
				)}
			</Space>
		</Modal>
	);
}

export function TeacherTemplateWorkbench({
	row: incoming,
	management,
	subjectOptions,
	gradeOptions,
	examOptions,
	customTagOptions,
	tagColors,
	onBack,
	onUpdated,
	onEditMeta,
	onReview,
	onAdopt,
	onReject,
}: {
	row: TeacherTemplateRow;
	management: boolean;
	subjectOptions: TagOption[];
	gradeOptions: TagOption[];
	examOptions: {label: string; value: string}[];
	customTagOptions: TagOption[];
	tagColors?: Record<string, string>;
	onBack: () => void;
	onUpdated: (next: TeacherTemplateRow) => void;
	onEditMeta?: (row: TeacherTemplateRow) => void;
	onReview: () => void;
	onAdopt: (next: TeacherTemplateRow) => void;
	onReject: (next: TeacherTemplateRow) => void;
}) {
	const [draft] = useState(() => new TeacherDraft(incoming));
	const [, render] = useReducer(n => n + 1, 0);
	const {row, value, dirty, conflicts} = draft;
	const [saving, setSaving] = useState(false);
	const [syncing, setSyncing] = useState(false);
	const [syncError, setSyncError] = useState('');
	const writing = useRef(false);
	const mounted = useRef(true);
	const collaborative = !!row.collaborator_ids?.length;
	const readOnly = !row.can_edit || !!conflicts.length;
	const pending = row.status === 'submitted' || row.status === 'reviewing';
	const busy = saving || syncing || !!conflicts.length;
	const authors = [row.owner_id, ...(row.collaborator_ids || [])];
	const allConfirmed = authors.every(id => row.confirmed_ids.includes(id));
	const isRevision = collaborative && pending;
	const path = '/teacher-templates/' + row.id;
	const [pane, setPane] = useState('setup');
	const [page, setPage] = useState(1);
	const [questionId, setQuestionId] = useState('');
	const [selectedGroupId, setSelectedGroupId] = useState('');
	const [draw, setDraw] = useState(false);
	const [forbiddenMode, setForbiddenMode] = useState(false);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [addSubOpen, setAddSubOpen] = useState(false);
	const [wideConfig, setWideConfig] = useState(false);
	const [collapsedConfig, setCollapsedConfig] = useState(false);
	const [mergeIds, setMergeIds] = useState<string[]>([]);
	const [editing, setEditing] = useState<TextTarget | null>(null);
	const [noteId, setNoteId] = useState('');
	const [answersDrawerOpen, setAnswersDrawerOpen] = useState(false);
	const [specialDrawerOpen, setSpecialDrawerOpen] = useState(false);
	const [historyOpen, setHistoryOpen] = useState(false);
	const [publishExportOpen, setPublishExportOpen] = useState(false);
	const [pdfPreviewUrl, setPdfPreviewUrl] = useState('');
	const [pdfPreviewBusy, setPdfPreviewBusy] = useState(false);
	const [paperOpen, setPaperOpen] = useState(() => incoming.creation_mode === 'paper' && !(incoming.definition?.questions?.length) && incoming.can_edit);
	const [paperJson, setPaperJson] = useState('');
	const [paperBusy, setPaperBusy] = useState(false);
	const [layoutBusy, setLayoutBusy] = useState(false);
	const [layoutError, setLayoutError] = useState('');
	const layoutSeq = useRef(0);
	const lastLayout = useRef('');
	const editingRef = useRef(editing);
	editingRef.current = editing;
	const {message, modal} = App.useApp();
	useUnsavedChanges(dirty);

	useEffect(() => {
		mounted.current = true;
		const paperPromptText = [
			'请读取我上传的原卷（PDF/Word/图片），输出可直接用于系统自动排版答题卡的 JSON（仅输出一段合法 JSON，不要附加 Markdown 解释）：',
			'```json',
			JSON.stringify({
				title: value.name || '考试答题卡',
				paper: 'A4',
				sides: 2,
				candidate_length: 9,
				questions: [
					{
						type: 'single', number: 1, options: 4, points: 3,
					},
					{
						type: 'multiple', number: 9, options: 4, points: 6,
					},
					{
						type: 'subjective', number: 11, points: 12, writing: 'lines', lines: 5,
					},
					{
						type: 'subjective', number: 12, points: 14, writing: 'rich', content_html: '<p>12.(1)<span data-answer-line="26" style="width: 26mm">&nbsp;</span></p>',
					},
				],
			}, null, 2),
			'```',
			'说明：',
			'1. paper 可选 "A4" 或 "A3"（A3 可设 sheet_columns: 2 或 3），sides 为 1 或 2。',
			'2. 客观题 type 为 "single"（单选）或 "multiple"（多选），填写 number、options（3–7）、points。',
			'3. 主观大题 type 为 "subjective"，按整道大题合并为一个对象，writing 支持 "lines"（配 lines 1–32）、"blank"（空白区）、"blanks"（短横线，配 blank_widths）、"essay"（作文格，配 characters 与可选 cell_size 4–20）或 "rich"（配 content_html）。',
		].join('\n');

		async function applyPaperJson() {
			if (!paperJson.trim() || paperBusy) {
				return;
			}

			let spec: unknown;
			try {
				const cleaned = paperJson.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
				spec = JSON.parse(cleaned);
			} catch {
				message.error('JSON 格式无效，请检查后重试');
				return;
			}

			setPaperBusy(true);
			try {
				const res = await send<{teacher_template: TeacherTemplateRow; warnings?: string[]}>(
					`/teacher-templates/${row.id}/paper-layout`,
					{expected_version: draft.row.version, spec},
				);
				draft.receive(res.teacher_template);
				onUpdated(res.teacher_template);
				render();
				setPaperOpen(false);
				setPaperJson('');
				message.success(res.warnings?.length ? `已按原卷生成题卡（${res.warnings[0]}）` : '已按原卷生成题卡草稿，请在画布核对');
			} catch (e) {
				message.error((e as Error).message);
			} finally {
				setPaperBusy(false);
			}
		}

		return () => {
			mounted.current = false;
		};
	}, []);

	// WebSocket invalidation refreshes the open row. Delay incoming snapshots during a write.
	useEffect(() => {
		if (writing.current || incoming.version <= draft.row.version) {
			return;
		}

		draft.receive(incoming);
		setSyncError('');
		render();
	}, [incoming, saving, syncing, draft]);

	useEffect(() => {
		if (page > value.sides) {
			setPage(1);
		}

		if (editing?.kind === 'question' && !value.questions.some(q => q.id === editing.id)) {
			setEditing(null);
		}

		if (editing?.kind === 'note' && !value.print_notes?.some(note => note.id === editing.id)) {
			setEditing(null);
		}
	}, [value, page, editing]);

	useEffect(() => {
		return () => {
			if (pdfPreviewUrl) {
				URL.revokeObjectURL(pdfPreviewUrl);
			}
		};
	}, [pdfPreviewUrl]);

	async function openTeacherPdfPreview() {
		if (pdfPreviewBusy) {
			return;
		}

		setPdfPreviewBusy(true);
		try {
			const blob = await requestBlob(`/teacher-templates/${row.id}/pdf?inline=1`);
			const url = URL.createObjectURL(blob);
			setPdfPreviewUrl(prev => {
				if (prev) {
					URL.revokeObjectURL(prev);
				}

				return url;
			});
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setPdfPreviewBusy(false);
		}
	}

	function closeTeacherPdfPreview() {
		setPdfPreviewUrl(prev => {
			if (prev) {
				URL.revokeObjectURL(prev);
			}

			return '';
		});
	}

	function change(update: Partial<typeof value>) {
		if (readOnly || saving) {
			return;
		}

		let next = {...draft.value, ...update};
		if (!next.external_sheet) {
			const shouldSyncForbidden =
				'auto_forbidden_regions' in update
				|| (!!next.auto_forbidden_regions && !('forbidden_regions' in update) && (
					'questions' in update || 'objective_groups' in update || 'print_notes' in update || 'paper' in update || 'sides' in update || 'sheet_columns' in update
				));
			if (shouldSyncForbidden) {
				update = {...update, forbidden_regions: syncAutoForbiddenRegions(next)};
			}
		}

		draft.edit(update);
		setSyncError('');
		render();
	}

	function editText(target: TextTarget | null) {
		setEditing(target);
		if (!target) {
			return;
		}

		setSettingsOpen(false);
		setDraw(false);
		setForbiddenMode(false);
		if (target.kind === 'note') {
			setNoteId(target.id);
			setPane('notes');
		} else {
			setQuestionId(target.id);
			setPane('subjective');
		}
	}

	function updateText(target: TextTarget, html: string) {
		const update = editSheetText(draft.value, target, html);
		if (update) {
			return change(update);
		}

		setEditing(null);
		message.warning('请核对文字对应的题区或版面位置后重新编辑');
	}

	function updateTextMeta(target: TextTarget, meta: QuestionMetaPatch) {
		const update = applyQuestionMeta(draft.value, target, meta);
		if (update) {
			change(update);
		}
	}

	const layoutKey = subjectiveLayoutKey(value);
	async function arrange(source: Template, signal?: AbortSignal) {
		if (source.external_sheet) {
			return draft.value;
		}

		const seq = ++layoutSeq.current;
		const key = subjectiveLayoutKey(source);
		setLayoutBusy(true);
		try {
			const result = await request<{value: Template}>('/templates/subjective-layout?strict=false', {
				method: 'POST',
				body: JSON.stringify(source),
				signal,
			});
			if (signal?.aborted || seq !== layoutSeq.current || subjectiveLayoutKey(draft.value) !== key) {
				return draft.value;
			}

			const arranged = new Map(result.value.questions.map(q => [q.id, q.regions]));
			let next = uniformSubjectiveWidths({
				...draft.value,
				questions: draft.value.questions.map(q => ({...q, regions: arranged.get(q.id) ?? q.regions})),
			});
			if (next.auto_forbidden_regions || (next.forbidden_regions || []).some(r => r.auto)) {
				next = {...next, forbidden_regions: syncAutoForbiddenRegions(next)};
			}

			lastLayout.current = subjectiveLayoutKey(next);
			setLayoutError('');
			if (JSON.stringify(next.questions) !== JSON.stringify(draft.value.questions) || JSON.stringify(next.print_notes) !== JSON.stringify(draft.value.print_notes) || JSON.stringify(next.forbidden_regions) !== JSON.stringify(draft.value.forbidden_regions)) {
				draft.edit({questions: next.questions, print_notes: next.print_notes, forbidden_regions: next.forbidden_regions});
				render();
			}

			const target = editingRef.current;
			if (target?.kind === 'question') {
				const region = next.questions.find(q => q.id === target.id)?.regions[target.index];
				if (region) {
					setPage(region.page);
				}
			}

			return next;
		} finally {
			if (seq === layoutSeq.current) {
				setLayoutBusy(false);
			}
		}
	}

	async function perform(action: 'sync' | 'save' | 'submit' | 'confirm' | 'revise' | 'approve' | 'adopt'): Promise<boolean> {
		if (writing.current || draft.conflicts.length || draft.row.version !== row.version) {
			return false;
		}

		const quiet = action === 'sync';
		writing.current = true;
		if (quiet) {
			setSyncing(true);
		} else {
			setSaving(true);
		}

		setSyncError('');
		try {
			if (action === 'revise') {
				const revision = await send<TeacherTemplateRow>(path + '/revise', {
					expected_version: row.version,
					...(draft.dirty ? {pending: teacherChanges(draft.value)} : {}),
				});
				if (mounted.current) {
					draft.receive(revision);
					onUpdated(revision);
					render();
					message.success('已新建修改分支，原版本已留存至版本记录');
				}

				return true;
			}

			if (draft.dirty) {
				if (!draft.row.can_edit) {
					return false;
				}

				const sent = draft.value;
				const saved = await send<TeacherTemplateRow>(path, {
					...teacherChanges(sent), expected_version: draft.row.version,
				}, 'PUT');
				if (!mounted.current) {
					return false;
				}

				draft.acknowledge(sent, saved);
				onUpdated(saved);
				render();
				if (draft.dirty) {
					return false;
				}
			}

			if (quiet) {
				return true;
			}

			if (action === 'save') {
				message.success(row.status === 'submitted' ? '已更新管理员收到的题卡' : '题卡已保存');
			} else if (action === 'adopt') {
				onAdopt(draft.row);
			} else {
				const latest = await send<TeacherTemplateRow>(path + '/' + action, {expected_version: draft.row.version});
				if (!mounted.current) {
					return false;
				}

				draft.receive(latest);
				onUpdated(latest);
				render();
				message.success(
					action === 'confirm'
						? '已确认当前版本'
						: action === 'approve'
							? '已审核通过（题卡已标记为可用）'
							: '已推送，等待管理员查看',
				);
			}

			return true;
		} catch (error) {
			if (!mounted.current) {
				return false;
			}

			if (error instanceof ApiError && error.status === 409) {
				const latest = await request<TeacherTemplateRow>(path).catch(() => null);
				if (!mounted.current) {
					return false;
				}

				if (latest && latest.version > draft.row.version) {
					draft.receive(latest);
					onUpdated(latest);
					render();
					if (!quiet) {
						message.warning('题卡已更新，请核对后再操作');
					}

					return false;
				}
			}

			if (quiet) {
				setSyncError((error as Error).message);
			} else {
				const rawMsg = (error as Error).message || '操作失败';
				const issueLines = rawMsg.split(/[；;\n]+/).map(s => s.trim()).filter(Boolean);
				if (action === 'submit' || action === 'approve' || issueLines.length > 1 || (error instanceof ApiError && error.status === 422)) {
					modal.warning({
						title: action === 'submit' ? '推送审核前请先修正以下问题' : '题卡校验未通过',
						width: 560,
						content: issueLines.length > 1
							? <ul className='validation-issues'>{issueLines.map((line, idx) => <li key={idx}>{line}</li>)}</ul>
							: rawMsg,
					});
				} else {
					message.error(rawMsg);
				}
			}

			return false;
		} finally {
			writing.current = false;
			if (mounted.current) {
				setSaving(false);
				setSyncing(false);
			}
		}
	}

	useEffect(() => {
		if (!collaborative || !dirty || readOnly || busy || layoutBusy || syncError) {
			return;
		}

		const timer = setTimeout(() => void perform('sync'), 650);
		const paperPromptText = [
			'请读取我上传的原卷（PDF/Word/图片），输出可直接用于系统自动排版答题卡的 JSON（仅输出一段合法 JSON，不要附加 Markdown 解释）：',
			'```json',
			JSON.stringify({
				title: value.name || '考试答题卡',
				paper: 'A4',
				sides: 2,
				candidate_length: 9,
				questions: [
					{
						type: 'single', number: 1, options: 4, points: 3,
					},
					{
						type: 'multiple', number: 9, options: 4, points: 6,
					},
					{
						type: 'subjective', number: 11, points: 12, writing: 'lines', lines: 5,
					},
					{
						type: 'subjective', number: 12, points: 14, writing: 'rich', content_html: '<p>12.(1)<span data-answer-line="26" style="width: 26mm">&nbsp;</span></p>',
					},
				],
			}, null, 2),
			'```',
			'说明：',
			'1. paper 可选 "A4" 或 "A3"（A3 可设 sheet_columns: 2 或 3），sides 为 1 或 2。',
			'2. 客观题 type 为 "single"（单选）或 "multiple"（多选），填写 number、options（3–7）、points。',
			'3. 主观大题 type 为 "subjective"，按整道大题合并为一个对象，writing 支持 "lines"（配 lines 1–32）、"blank"（空白区）、"blanks"（短横线，配 blank_widths）、"essay"（作文格，配 characters 与可选 cell_size 4–20）或 "rich"（配 content_html）。',
		].join('\n');

		async function applyPaperJson() {
			if (!paperJson.trim() || paperBusy) {
				return;
			}

			let spec: unknown;
			try {
				const cleaned = paperJson.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
				spec = JSON.parse(cleaned);
			} catch {
				message.error('JSON 格式无效，请检查后重试');
				return;
			}

			setPaperBusy(true);
			try {
				const res = await send<{teacher_template: TeacherTemplateRow; warnings?: string[]}>(
					`/teacher-templates/${row.id}/paper-layout`,
					{expected_version: draft.row.version, spec},
				);
				draft.receive(res.teacher_template);
				onUpdated(res.teacher_template);
				render();
				setPaperOpen(false);
				setPaperJson('');
				message.success(res.warnings?.length ? `已按原卷生成题卡（${res.warnings[0]}）` : '已按原卷生成题卡草稿，请在画布核对');
			} catch (e) {
				message.error((e as Error).message);
			} finally {
				setPaperBusy(false);
			}
		}

		return () => clearTimeout(timer);
	}, [value, row.version, collaborative, dirty, readOnly, busy, layoutBusy, syncError]);

	function startRevision() {
		modal.confirm({
			title: isRevision ? '新建协作修订分支？' : '新建修改分支？',
			content: [
				isRevision
					? '当前已推送版本会保留在版本记录中，全员确认并重新推送后管理员将收到更新。'
					: '当前版本会保留在版本记录中，切换为可编辑草稿后可继续修改并重新推送。',
				dirty ? '将带入本地未保存的修改。' : '',
			].join(''),
			okText: '新建分支',
			onOk: () => perform('revise'),
		});
	}

	function select(id: string, edit = false, targetPage?: number) {
		setEditing(null);
		setQuestionId(id);
		setForbiddenMode(false);
		const q = value.questions.find(item => item.id === id);
		if (q) {
			setPane(q.type === 'subjective' ? 'subjective' : 'objective');
			if (q.choice_group) {
				setSelectedGroupId(q.choice_group);
			}

			setDraw(false);
			if (targetPage) {
				setPage(targetPage);
			} else if (q.regions[0]) {
				setPage(q.regions[0].page);
			}
		} else if (targetPage) {
			setPage(targetPage);
		}

		if (edit) {
			setSettingsOpen(true);
		}
	}

	function patchQuestion(patch: Partial<Question>) {
		if (!question) {
			return;
		}

		if (patch.number && value.questions.some(q => q.id !== question.id && questionNumbers(q).some(n => questionNumberStr(n) === questionNumberStr(patch.number)))) {
			message.warning('题号重复，已在画布高亮标注');
		}

		const updated = value.questions.map(q => (q.id === question.id ? {...q, ...patch} : q));
		change({questions: updated});
		if (patch.type) {
			setPane(patch.type === 'subjective' ? 'subjective' : 'objective');
		}
	}

	function handleCreateSubjective(q: Question) {
		const nextList = [...value.questions, q];
		const synced = syncSubjectiveQuestionHeights({...value, questions: nextList}, new Set([q.id]));
		change({questions: synced.questions});
		setAddSubOpen(false);
		setEditing(null);
		setQuestionId(q.id);
		setDraw(false);
		setForbiddenMode(false);
		const created = synced.questions.find(item => item.id === q.id);
		if (created?.regions[0]) {
			setPage(created.regions[0].page);
		}
	}

	const question = value.questions.find(q => q.id === questionId);
	const subjective = value.questions.filter(q => q.type === 'subjective');
	const notes = value.print_notes || [];
	const note = notes.find(n => n.id === noteId && n.page === page);
	const total = value.questions.reduce((sum, q) => sum + Number(q.points || 0), 0);
	const meta = statusMeta[row.status] || {label: row.status, color: 'default'};
	const adopted = isTemplateAdopted(row);
	const examName = templateExamName(row);
	const gradeName = value.grade_name || row.grade_name || '';
	const isTech = ([value.subject_name, row.subject_name, row.target_subject_name].some(isTechnologySubject) || Boolean(value.subject_sections?.length));
	const techAnalysis = useMemo(() => analyzeSubjectSections(value), [value]);

	const canExportOfficial = canExportTeacherPrintPdf({
		status: row.status,
		canEdit: row.can_edit,
		canSelfPublish: row.can_self_publish,
		management,
		externalSheet: value.external_sheet,
	});
	function openPublishExportFlow() {
		if (!canExportOfficial) {
			return;
		}

		if (dirty) {
			modal.confirm({
				title: '当前有未保存修改',
				content: '请先保存当前修改，再核对并导出正式打印稿。',
				okText: '保存并继续',
				cancelText: '取消',
				onOk: async () => {
					const ok = await perform('save');
					if (ok) {
						setPublishExportOpen(true);
					}
				},
			});
			return;
		}

		setPublishExportOpen(true);
	}

	const setup = (
		<div className='editor-section'>
			<Form layout='vertical' disabled={readOnly || saving}>
				<div className='editor-group'>
					<div className='editor-group-title'>基本信息</div>
					<Form.Item label='题卡标题'>
						<Input value={value.name} onChange={e => change({name: e.target.value})} />
					</Form.Item>
					<Form.Item label='学科'>
						<TagPicker
							compact
							allowCustom
							allowClear
							disabled={readOnly || saving}
							value={value.subject_name}
							maxLength={40}
							options={subjectOptions}
							customPlaceholder='点击学科标签快速填充或自定义输入'
							onChange={v => {
								change({subject_name: v || ''});
							}}
						/>
					</Form.Item>
					<Form.Item label='年级'>
						<TagPicker
							compact
							allowCustom
							allowClear
							disabled={readOnly || saving}
							value={value.grade_name}
							maxLength={40}
							options={gradeOptions}
							customPlaceholder='点击年级标签快速填充或自定义输入'
							onChange={v => {
								change({grade_name: v || ''});
							}}
						/>
					</Form.Item>
					<Form.Item label='关联考试'>
						{adopted && row.adopted_project_name
							? (
								<Tag color='blue' style={{marginInlineEnd: 0}}>
									{row.adopted_project_name}（已采用绑定）
								</Tag>
							)
							: (
								<Select
									allowClear
									showSearch
									optionFilterProp='label'
									disabled={readOnly || saving}
									placeholder='选择关联考试项目（选填）'
									value={value.target_project_id || undefined}
									options={examOptions}
									onChange={v => change({target_project_id: v || ''})}
								/>
							)}
					</Form.Item>
					<Form.Item label='自定义标签'>
						<MultiTagPicker
							compact
							allowCustom
							maxLength={24}
							disabled={readOnly || saving}
							value={value.tags || []}
							options={customTagOptions}
							customPlaceholder='输入标签后回车添加'
							onChange={next => change({tags: next.map(String)})}
						/>
					</Form.Item>
					<Form.Item label='制卡说明'>
						<Input.TextArea
							rows={2}
							maxLength={2000}
							value={value.description}
							onChange={e => {
								change({description: e.target.value});
							}}
						/>
					</Form.Item>
					<Form.Item label='副标题'>
						<Input placeholder='选填，显示在主标题下方' value={value.subtitle || ''} onChange={e => change({subtitle: e.target.value})} />
					</Form.Item>
				</div>
				<div className='editor-group'>
					<div className='editor-group-title'>纸张与排版</div>
					<div className='editor-form-grid'>
						<Form.Item label='纸张'>
							<TagPicker
								compact
								disabled={readOnly || saving}
								value={value.paper}
								options={[{label: 'A4 纵向', value: 'A4'}, {label: 'A3 横向', value: 'A3'}]}
								onChange={paper => paper && change({paper, sheet_columns: paper === 'A3' ? 2 : 1, layout_version: 4})}
							/>
						</Form.Item>
						<Form.Item label='面数'>
							<TagPicker
								compact
								disabled={readOnly || saving}
								value={value.sides}
								options={[{label: '单面', value: 1}, {label: '双面', value: 2}]}
								onChange={sides => {
									if (!sides) {
										return;
									}

									if (sides === 1 && (value.questions.some(q => q.regions.some(r => r.page === 2)) || notes.some(n => n.page === 2) || (value.forbidden_regions || []).some(r => r.page === 2))) {
										message.warning('背面已有答题区域，请先调整后再改为单面');
										return;
									}

									change({sides});
									setPage(1);
								}}
							/>
						</Form.Item>
					</div>
					{value.paper === 'A3' && (
						<Form.Item label='题卡分栏模板' extra='内容依次续排到下一栏、下一面；改变模板后请重新排布客观题。'>
							<Select
								value={value.sheet_columns || 2}
								options={[{label: '2×2 · 正反面各2栏', value: 2}, {label: '3×3 · 正反面各3栏', value: 3}]}
								onChange={sheet_columns => change({sheet_columns, layout_version: 4})}
							/>
						</Form.Item>
					)}
					<Form.Item label='分栏底版'>
						<Select
							value={value.column_frame ? 'framed' : 'classic'}
							options={[{label: '整栏圆角框与边缘提示', value: 'framed'}, {label: '逐题圆角框', value: 'classic'}]}
							onChange={v => change({column_frame: v === 'framed'})}
						/>
					</Form.Item>
					<Text type='secondary' style={{fontSize: 12}}>标题、版面文字、题号、主观题字体大小与安全留白请在「版面」选项卡统一设置。</Text>
				</div>
				<div className='editor-group'>
					<div className='editor-group-title'>考号、须知与底图</div>
					<Form.Item label='准考证号位数'>
						<InputNumber min={1} max={10} value={value.candidate_length} onChange={length => change({candidate_length: length || 9})} />
					</Form.Item>
					<Form.Item label='内置须知' extra='标准模板保留条形码核对及错区扣分说明；扣分文字仅用于印刷说明，不自动扣分。'>
						<Select
							value={value.notice_template || 'none'}
							options={[{label: '标准模板 · 考生禁填、注意事项与填涂样例', value: 'standard-v1'}, {label: '不添加', value: 'none'}]}
							onChange={notice_template => change({notice_template})}
						/>
					</Form.Item>
					<div className='editor-toolbar-row'>
						<Upload
							disabled={readOnly}
							accept='image/*'
							showUploadList={false}
							beforeUpload={async file => {
								const data = new FormData();
								data.append('file', file);
								try {
									const asset = await request<Row>('/assets', {method: 'POST', body: data});
									const pageW = value.paper === 'A3' ? 420 : 210;
									const defaultBox = {
										x: 12, y: page === 1 ? 100 : 34, width: pageW - 24, height: page === 1 ? 165 : 225,
									};
									change({background_assets: {...value.background_assets, [String(page)]: asset.id}, background_boxes: {...value.background_boxes, [String(page)]: defaultBox}});
									setForbiddenMode(false);
									message.success('当前面底图已导入，可在画布上自由拖动和缩放');
								} catch (e) {
									message.error((e as Error).message);
								}

								return false;
							}}
						>
							<Button disabled={readOnly || saving}>导入当前面题卡底图</Button>
						</Upload>
						{value.background_assets?.[String(page)] && !readOnly && (
							<>
								<Button
									disabled={saving}
									onClick={() => {
										const pageW = value.paper === 'A3' ? 420 : 210;
										change({
											background_boxes: {
												...value.background_boxes, [String(page)]: {
													x: 0, y: 0, width: pageW, height: 297,
												},
											},
										});
									}}
								>
									铺满整页
								</Button>
								<Button
									danger
									disabled={saving}
									onClick={() => {
										const nextAssets = {...value.background_assets};
										delete nextAssets[String(page)];
										const nextBoxes = {...value.background_boxes};
										delete nextBoxes[String(page)];
										change({background_assets: nextAssets, background_boxes: nextBoxes});
									}}
								>
									移除底图
								</Button>
							</>
						)}
					</div>
				</div>
			</Form>
		</div>
	);

	const paperPromptText = [
		'请读取我上传的原卷（PDF/Word/图片），输出可直接用于系统自动排版答题卡的 JSON（仅输出一段合法 JSON，不要附加 Markdown 解释）：',
		'```json',
		JSON.stringify({
			title: value.name || '考试答题卡',
			paper: 'A4',
			sides: 2,
			candidate_length: 9,
			questions: [
				{
					type: 'single', number: 1, options: 4, points: 3,
				},
				{
					type: 'multiple', number: 9, options: 4, points: 6,
				},
				{
					type: 'subjective', number: 11, points: 12, writing: 'lines', lines: 5,
				},
				{
					type: 'subjective', number: 12, points: 14, writing: 'rich', content_html: '<p>12.(1)<span data-answer-line="26" style="width: 26mm">&nbsp;</span></p>',
				},
			],
		}, null, 2),
		'```',
		'说明：',
		'1. paper 可选 "A4" 或 "A3"（A3 可设 sheet_columns: 2 或 3），sides 为 1 或 2。',
		'2. 客观题 type 为 "single"（单选）或 "multiple"（多选），填写 number、options（3–7）、points。',
		'3. 主观大题 type 为 "subjective"，按整道大题合并为一个对象，writing 支持 "lines"（配 lines 1–32）、"blank"（空白区）、"blanks"（短横线，配 blank_widths）、"essay"（作文格，配 characters 与可选 cell_size 4–20）或 "rich"（配 content_html）。',
	].join('\n');

	async function applyPaperJson() {
		if (!paperJson.trim() || paperBusy) {
			return;
		}

		let spec: unknown;
		try {
			const cleaned = paperJson.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
			spec = JSON.parse(cleaned);
		} catch {
			message.error('JSON 格式无效，请检查后重试');
			return;
		}

		setPaperBusy(true);
		try {
			const res = await send<{teacher_template: TeacherTemplateRow; warnings?: string[]}>(
				`/teacher-templates/${row.id}/paper-layout`,
				{expected_version: draft.row.version, spec},
			);
			draft.receive(res.teacher_template);
			onUpdated(res.teacher_template);
			render();
			setPaperOpen(false);
			setPaperJson('');
			message.success(res.warnings?.length ? `已按原卷生成题卡（${res.warnings[0]}）` : '已按原卷生成题卡草稿，请在画布核对');
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setPaperBusy(false);
		}
	}

	return (
		<div className='template-workspace teacher-template-design-page'>
			<Card className='template-action-bar' size='small'>
				<div className='template-actions'>
					<Space wrap>
						<Button
							icon={<ArrowLeftOutlined />}
							disabled={saving}
							onClick={() => {
								if (!readOnly && dirty) {
									const confirmModal = modal.confirm({
										title: '当前有未保存修改，确定返回列表？',
										content: '你可以先保存当前修改再返回，或放弃本次未保存改动。',
										okText: '保存并退出',
										cancelText: '继续编辑',
										footer: (_origin, {OkBtn, CancelBtn}) => (
											<Space>
												<Button
													danger
													onClick={() => {
														confirmModal.destroy();
														onBack();
													}}
												>
													放弃修改并退出
												</Button>
												<CancelBtn />
												<OkBtn />
											</Space>
										),
										onOk: async () => {
											await perform('save');
											onBack();
										},
									});
									return;
								}

								onBack();
							}}
						>
							返回列表
						</Button>
						<Tag color={meta.color} style={{marginInlineEnd: 0}}>{meta.label}</Tag>
						{(row.status === 'approved' || adopted) && (
							<Tag color={adopted ? 'blue' : 'gold'} style={{marginInlineEnd: 0}}>
								{adopted ? '已采用' : '待采用'}
							</Tag>
						)}
						{examName && (
							<Tag color={adopted ? 'blue' : 'cyan'} style={{marginInlineEnd: 0}}>
								{examName}
							</Tag>
						)}
						<GradeTag name={gradeName} colorMap={tagColors} empty={null} style={{marginInlineEnd: 0}} />
						{(value.tags || row.tags || []).map(tag => (
							<Tag key={tag} color={classTagColor(tag, tagColors)} style={{marginInlineEnd: 0}}>
								{tag}
							</Tag>
						))}
						{management && row.status === 'draft' && readOnly && <Tag style={{marginInlineEnd: 0}}>只读预览</Tag>}
						{management && !collaborative && <Tag icon={<BookOutlined />} style={{marginInlineEnd: 0}}>制作教师：{row.owner_name}</Tag>}
					</Space>
					<Space wrap>
						<Text type='secondary'>{value.questions.length} 题 · {total} 分</Text>
						<AnswerStatusTag
							template={value}
							compact
							onClick={() => {
								if (value.external_sheet) {
									setAnswersDrawerOpen(true);
								} else {
									setPane('answers');
								}
							}}
						/>
						{value.external_sheet && isTech && (
							<Button onClick={() => setSpecialDrawerOpen(true)}>
								技术分科
							</Button>
						)}
						{!readOnly && !value.external_sheet && value.questions.some(q => q.type === 'subjective') && (
							<Button disabled={busy || layoutBusy} loading={layoutBusy} onClick={() => void arrange(draft.value).then(() => message.success('已按内容完成重排')).catch(error => {
								setLayoutError((error as Error).message);
								message.error((error as Error).message);
							})}>
								按内容重排
							</Button>
						)}
						{!readOnly && !value.external_sheet && (
							<Button icon={<FileTextOutlined />} disabled={busy} onClick={() => setPaperOpen(true)}>
								原卷制作
							</Button>
						)}
						{syncing
							? <Tag color='processing'>同步中</Tag>
							: dirty
								? <Tag color='orange'>未保存修改</Tag>
								: collaborative && row.can_edit && <Tag color='green'>已同步</Tag>}
						<Button
							icon={<HistoryOutlined />}
							disabled={saving || syncing}
							onClick={() => setHistoryOpen(true)}
						>
							版本历史
						</Button>
						<Tooltip title='仅供校对版式预览'>
							<Button
								icon={<EyeOutlined />}
								disabled={dirty || pdfPreviewBusy}
								loading={pdfPreviewBusy}
								onClick={() => void openTeacherPdfPreview()}
							>
								预览 PDF
							</Button>
						</Tooltip>
						{canExportOfficial && (
							<Button
								type={row.status === 'approved' && adopted ? 'primary' : 'default'}
								icon={<DownloadOutlined />}
								disabled={saving || syncing || layoutBusy || !!conflicts.length}
								onClick={openPublishExportFlow}
							>
								导出正式打印稿
							</Button>
						)}
						{management && (row.can_edit_meta ?? true) && onEditMeta && (
							<Button
								icon={<TagOutlined />}
								disabled={saving || syncing}
								onClick={() => {
									if (!readOnly && dirty) {
										message.info('当前有未保存修改，请先保存或在左侧「基本信息」直接修改');
										return;
									}

									onEditMeta(draft.row);
								}}
							>
								编辑属性
							</Button>
						)}
						{!readOnly && (
							<Button icon={<SaveOutlined />} disabled={syncing} loading={saving} onClick={() => void perform('save')}>
								{row.status === 'submitted' ? '保存并更新推送' : '保存'}
							</Button>
						)}
						{!management && collaborative && row.can_edit && (!row.has_confirmed || dirty) && (
							<Button type='primary' disabled={busy || layoutBusy} onClick={() => void perform('confirm')}>确认完成</Button>
						)}
						{!management && row.can_edit && !pending && (!collaborative || (allConfirmed && !dirty)) && (
							<Button type='primary' disabled={busy || layoutBusy} onClick={() => void perform('submit')}>
								推送给管理员
							</Button>
						)}
						{row.can_revise && (
							<Button type='primary' icon={<BranchesOutlined />} disabled={busy} onClick={startRevision}>
								{isRevision ? '新建修订分支' : '新建分支修改'}
							</Button>
						)}
						{management && row.status === 'reviewing' && (
							<Button disabled={busy || dirty} onClick={() => onReject(row)}>退回修改</Button>
						)}
						{management && row.status === 'reviewing' && row.can_approve && (
							<Button disabled={busy || layoutBusy} onClick={() => void perform('approve')}>
								审核通过
							</Button>
						)}
						{management && row.can_adopt && (
							<Button type='primary' icon={<CheckCircleOutlined />} disabled={busy || layoutBusy} onClick={() => void perform('adopt')}>
								{adopted ? '再次采用到考试' : '采用到考试'}
							</Button>
						)}
					</Space>
				</div>
			</Card>

			{collaborative && (
				<Card size='small'>
					<Space direction='vertical' size={6}>
						<Space wrap size={[4, 6]}>
							<Text strong>协作制卡 · 已确认 {row.confirmed_ids.length}/{authors.length}</Text>
							{authors.map((id, index) => (
								<Tag key={id} color={row.confirmed_ids.includes(id) ? 'green' : 'default'}>
									{row.confirmed_ids.includes(id) && <CheckCircleOutlined />} {row.author_names[index]}
								</Tag>
							))}
						</Space>
						{row.can_edit && <Text type='secondary'>
							{allConfirmed && !dirty
								? '全员已确认，任一人可推送。修改内容后需全员重新确认。'
								: '修改会自动同步并清空已有确认。全员确认后，任一人可推送给管理员。'}
						</Text>}
					</Space>
				</Card>
			)}
			{conflicts.length > 0 && <DraftConflictReview conflicts={conflicts} disabled={saving || syncing} onResolve={choices => {
				draft.resolve(choices);
				setSyncError('');
				render();
			}} />}
			{syncError && <Alert type='error' showIcon message='修改尚未同步' description={syncError}
				action={<Button disabled={readOnly || busy} onClick={() => void perform('sync')}>重试</Button>} />}
			{row.assigned_by && row.target_project_name && (
				<Alert type='info' showIcon
					message={`管理员 ${row.assigned_by_name || ''} 下发的制卡任务：${[row.target_project_name, row.target_grade_name, row.target_subject_name, row.target_group_name].filter(Boolean).join(' · ')}`}
					description={row.description || undefined}
				/>
			)}
			{row.status === 'rejected' && row.review_note && (
				<Alert type='warning' showIcon message={`管理员退回意见：${row.review_note}`} />
			)}
			{row.status === 'superseded' && <Alert type='info' showIcon message='这份题卡已有新版本，请在制卡列表中查看新版。' />}
			{management && row.status === 'submitted' && <Alert type='info' showIcon message='教师已推送题卡，等待管理员查看。'
				action={<Button disabled={busy || dirty} onClick={onReview}>开始审核</Button>} />}
			{!management && row.status === 'submitted' && !collaborative && (
				<Alert type='info' showIcon message='管理员确认查看前，保存会同步更新待审核的题卡；锁定后如需修改，可新建修改分支。' />
			)}
			{!management && row.can_revise && <Alert type={dirty ? 'warning' : 'info'} showIcon
				message={isRevision
					? '当前版本已锁定，可新建修改分支继续共同编辑。'
					: `当前题卡${row.status === 'approved' ? (adopted ? '已审核并已采用' : '已审核（待采用）') : '正在审核中'}，如需调整可新建修改分支。`}
				description={dirty ? '本地还有未保存的修改，将随新分支带入草稿。' : undefined}
				action={dirty && <Button disabled={busy} onClick={() => modal.confirm({
					title: '放弃本地修改并查看服务器版本？', onOk: () => {
						draft.discard();
						render();
					},
				})}>放弃本地修改</Button>} />}
			{layoutError && (
				<div className='template-compact-alert is-warn'>
					<span>排版提示：{layoutError}</span>
					<Button size='small' disabled={readOnly || layoutBusy} onClick={() => void arrange(draft.value).catch(error => setLayoutError((error as Error).message))}>
						重新排版
					</Button>
				</div>
			)}

			{value.external_sheet
				? (
					<CompatibleTemplateEditor
						key={value.id}
						value={value}
						disabled={saving}
						readOnly={readOnly || saving}
						persistedVersion={true}
						compatibleEndpoint={`/teacher-templates/${row.id}/compatible`}
						trialEndpoint={`/teacher-templates/${row.id}/compatible/trial`}
						enableAiSession={false}
						onTrialSaved={payload => {
							const updated = payload?.teacher_template as TeacherTemplateRow | undefined;
							if (updated) {
								draft.receive(updated);
								onUpdated(updated);
								render();
							}
						}}
						change={patch => change(patch)}
						flush={async () => {
							await perform('save');
							return draft.value;
						}}
						settings={id => select(id, true)}
					/>
				)
				: (
					<div className={`template-workbench${collapsedConfig ? ' is-collapsed-config' : wideConfig ? ' is-wide-config' : ''}`}>
						<Card className='template-config'>
							<Tabs
								tabBarGutter={12}
								activeKey={pane}
								onChange={key => {
									setEditing(null);
									setPane(key);
									setForbiddenMode(false);
									setDraw(false);
									if (key === 'subjective' && question?.type !== 'subjective') {
										setQuestionId(subjective[0]?.id || '');
									}
								}}
								tabBarExtraContent={{
									right: (
										<Button size='small' type='text' icon={wideConfig ? <ShrinkOutlined /> : <ExpandAltOutlined />} onClick={() => setWideConfig(v => !v)}>
											{wideConfig ? '常规栏' : '加宽面板'}
										</Button>
									),
								}}
								items={[
									{key: 'setup', label: '底版', children: setup},
									{key: 'layout', label: '版面', children: <TemplateLayoutPanel value={value} disabled={readOnly || saving} onChange={patch => change(patch)} />},
									{
										key: 'objective',
										label: '选择题',
										children: (
											<ObjectiveEditor
												value={value}
												page={page}
												readOnly={readOnly || saving}
												selected={questionId}
												selectedGroup={selectedGroupId}
												onChangeTemplate={patch => change(patch)}
												onSelect={(id, targetPage) => select(id, false, targetPage)}
												onSelectGroup={(gid, targetPage) => {
													setSelectedGroupId(gid);
													if (targetPage) {
														setPage(targetPage);
													}
												}}
												onEdit={id => select(id, true)}
											/>
										),
									},
									{
										key: 'subjective',
										label: '主观题',
										children: (
											<SubjectiveEditor
												template={value}
												page={page}
												readOnly={readOnly || saving}
												saving={saving}
												layoutBusy={layoutBusy}
												selectedId={questionId}
												mergeIds={mergeIds}
												onChangeMergeIds={setMergeIds}
												onChangeTemplate={change}
												onSelectQuestion={(id, targetPage) => {
													setEditing(null);
													setQuestionId(id);
													setDraw(false);
													if (targetPage) {
														setPage(targetPage);
													}
												}}
												onOpenSettings={id => select(id, true)}
												onEditRegionText={(qid, rIdx) => {
													const targetQ = value.questions.find(item => item.id === qid);
													const targetReg = targetQ?.regions[rIdx];
													if (targetReg) {
														setPage(targetReg.page);
													}

													editText({kind: 'question', id: qid, index: rIdx});
												}}
												onOpenAddModal={() => setAddSubOpen(true)}
												onArrangeLayout={() => void arrange(draft.value).catch(error => setLayoutError((error as Error).message))}
												onDrawRegion={qid => {
													setQuestionId(qid);
													setForbiddenMode(false);
													setDraw(true);
												}}
											/>
										),
									},
									...(isTech
										? [{
											key: 'special',
											label: (
												<Space size={4}>
													<span>技术分科</span>
												</Space>
											),
											children: (
												<SubjectSpecialSettings
													template={value}
													readOnly={readOnly || saving}
													onChange={subject_sections => change({subject_sections})}
												/>
											),
										}]
										: []),
									{
										key: 'answers',
										label: (
											<Space size={4}>
												<span>设答案</span>
												<AnswerStatusTag template={value} compact />
											</Space>
										),
										children: (
											<AnswerKeyPanel
												mode='local'
												compact
												template={value}
												readOnly={readOnly || saving}
												onChangeTemplate={patch => change(patch)}
											/>
										),
									},
									{
										key: 'notes',
										label: '版面文字',
										children: (
											<div className='editor-section'>
												<Button
													size='small'
													type='primary'
													icon={<PlusOutlined />}
													disabled={readOnly || saving}
													onClick={() => {
														const added = initialNoteRegion(value, page);
														change({print_notes: [...notes, added]});
														setNoteId(added.id);
														editText({kind: 'note', id: added.id, index: 0});
													}}
												>
													添加版面文字
												</Button>
												<Text type='secondary' style={{fontSize: 12}}>版面文字横向占满所属栏、高度自动修剪。默认为「占位式」，自动排版会避让此文字框；可按需切换为「叠加式」。请通过上方「添加版面文字」按钮添加。</Text>
												{!!notes.filter(n => n.page === page).length && (
													<Select
														aria-label='当前面的文字框'
														placeholder='选择文字框'
														value={note?.id}
														onChange={id => {
															setEditing(null);
															setNoteId(id);
														}}
														options={notes
															.filter(n => n.page === page)
															.map((n, i) => {
																const preview = new DOMParser().parseFromString(n.html, 'text/html').body.textContent?.trim().slice(0, 30) || ('文字框 ' + (i + 1));
																return {value: n.id, label: (isOverlayNote(n) ? '[叠加] ' : '[占位] ') + preview};
															})}
													/>
												)}
												{note && (
													<>
														<div className='note-overlay-box'>
															<div className='note-overlay-row'>
																<span>排版方式</span>
																<Segmented<'flow' | 'overlay'>
																	size='small'
																	aria-label='版面文字排版方式'
																	disabled={readOnly || saving}
																	value={isOverlayNote(note) ? 'overlay' : 'flow'}
																	options={[
																		{label: '占位式', value: 'flow'},
																		{label: '叠加式', value: 'overlay'},
																	]}
																	onChange={mode => {
																		const overlay = mode === 'overlay';
																		const nextNotes = notes.map(n => (n.id === note.id ? {...n, overlay} : n));
																		const normalized = uniformSubjectiveWidths({...value, print_notes: nextNotes});
																		change({print_notes: normalized.print_notes});
																	}}
																/>
															</div>
															<Text type='secondary' style={{fontSize: 11.5}}>{isOverlayNote(note) ? '处于最顶层且不影响答题区，可随意拖动覆盖。' : '独立占位：自动排版会避让此文字框。'}</Text>
														</div>
														<Button disabled={readOnly || saving} onClick={() => editText({kind: 'note', id: note.id, index: 0})}>
															在题卡上编辑文字
														</Button>
														<Button
															danger
															disabled={readOnly || saving}
															onClick={() => {
																change({print_notes: notes.filter(n => n.id !== note.id)});
																setNoteId('');
															}}
														>
															删除文字框
														</Button>
													</>
												)}
											</div>
										),
									},
								]}
							/>
						</Card>

						<Card
							className='template-preview'
							title={
								<Space size={8}>
									<Button size='small' type='text' onClick={() => setCollapsedConfig(v => !v)}>
										{collapsedConfig ? '展开左侧面板' : '收起面板'}
									</Button>
									<span>{pane === 'notes' ? '文字排版网格' : '题卡画布'}</span>
								</Space>
							}
							extra={
								<Space wrap>
									<Radio.Group
										size='small'
										value={page}
										onChange={event => {
											setEditing(null);
											setPage(event.target.value);
										}}
										options={Array.from({length: value.sides}, (_, i) => ({label: i === 0 ? '正面' : '背面', value: i + 1}))}
									/>
									{!readOnly && pane !== 'notes' && pane !== 'objective' && pane !== 'answers' && pane !== 'special' && pane !== 'layout' && (
										<Radio.Group
											size='small'
											value={forbiddenMode ? 'forbidden' : draw ? 'draw' : 'move'}
											onChange={event => {
												setEditing(null);
												setForbiddenMode(event.target.value === 'forbidden');
												setDraw(event.target.value === 'draw');
											}}
											options={[
												{label: '移动位置', value: 'move'},
												...(pane === 'subjective' ? [{label: '框选题区', value: 'draw'}] : []),
												...(pane === 'setup' ? [{label: '禁答区', value: 'forbidden'}] : []),
											]}
										/>
									)}
								</Space>
							}
						>
							<Paper
								editing={editing}
								onEdit={editText}
								onTextChange={updateText}
								onApplyMeta={updateTextMeta}
								noteMode={pane === 'notes'}
								bgMode={pane === 'setup' && !forbiddenMode}
								selectedNote={noteId}
								onNoteSelect={id => {
									setNoteId(id);
									const n = notes.find(item => item.id === id);
									if (n) {
										setPage(n.page);
									}
								}}
								onNoteRegion={(region, id) => {
									if (id) {
										change({print_notes: notes.map(n => (n.id === id ? {...n, ...region} : n))});
										return;
									}

									const added = {
										...region, id: crypto.randomUUID(), html: '', overlay: false,
									};
									change({print_notes: [...notes, added]});
									setNoteId(added.id);
									editText({kind: 'note', id: added.id, index: 0});
								}}
								onNoteUpdate={(id, patch) => {
									const nextNotes = notes.map(n => (n.id === id ? {...n, ...patch} : n));
									const normalized = uniformSubjectiveWidths({...value, print_notes: nextNotes});
									change({print_notes: normalized.print_notes});
								}}
								onAutoFix={() => {
									const res = autoResolveTemplateIssues(draft.value);
									lastLayout.current = subjectiveLayoutKey(res.template);
									change({
										questions: res.template.questions,
										objective_groups: res.template.objective_groups,
										print_notes: res.template.print_notes,
										forbidden_regions: res.template.forbidden_regions,
									});
									setLayoutError('');
									message.success(res.summary.length ? `已自动处理：${res.summary.join('，')}` : '已同步全部题区尺寸与顺序');
								}}
								onBackgroundBox={(p, box) => change({background_boxes: {...value.background_boxes, [String(p)]: box}})}
								onQuestionImageBox={(id, box, regionIndex) =>
									change({
										questions: value.questions.map(q =>
											q.id === id
												? regionIndex !== undefined && q.regions[regionIndex]
													? updateRegionConfig(q, regionIndex, {image_box: box})
													: {...q, image_box: box}
												: q,
										),
									})
								}
								value={value}
								page={page}
								selected={questionId}
								selectedGroup={selectedGroupId}
								onSelectGroup={(gid, targetPage) => {
									setEditing(null);
									setSelectedGroupId(gid);
									setPane('objective');
									setForbiddenMode(false);
									setDraw(false);
									if (targetPage) {
										setPage(targetPage);
									}
								}}
								onMoveObjectiveGroup={(gid, target) => {
									const moved = moveObjectiveGroup(draft.value, gid, target);
									change({objective_groups: moved.objective_groups, questions: moved.questions});
								}}
								draw={draw && !forbiddenMode && !question?.parts}
								forbiddenMode={forbiddenMode}
								onForbidden={forbidden_regions => change({forbidden_regions})}
								readOnly={readOnly || saving}
								onSelect={(id, targetPage) => {
									setQuestionId(id);
									const q = value.questions.find(item => item.id === id);
									if (q) {
										setPane(q.type === 'subjective' ? 'subjective' : 'objective');
										if (q.choice_group) {
											setSelectedGroupId(q.choice_group);
										}
									}

									if (targetPage) {
										setPage(targetPage);
									}
								}}
								onRegion={(id, region, index) =>
									change({
										questions: value.questions.map(q =>
											q.id === id
												? {
													...q,
													regions:
														index === undefined
															? [...q.regions, q.type === 'subjective' ? createFreshSubjectiveRegion(region) : region]
															: q.regions.map((r, i) => (i === index ? region : r)),
												}
												: q,
										),
									})
								}
								onQuestionRegions={(id, regions) =>
									change({
										questions: value.questions.map(q => (q.id === id ? {...q, regions} : q)),
									})
								}
								onBatchRegions={updates => {
									const byId = new Map<string, Map<number, typeof updates[number]['region']>>();
									for (const u of updates) {
										const m = byId.get(u.id) || new Map();
										m.set(u.index, u.region);
										byId.set(u.id, m);
									}

									change({
										questions: value.questions.map(q => {
											const m = byId.get(q.id);
											return m ? {...q, regions: q.regions.map((r, i) => m.get(i) ?? r)} : q;
										}),
									});
								}}
							/>
						</Card>
					</div>
				)}

			{value.external_sheet && isTech && (
				<Drawer title='技术分科' width={480} open={specialDrawerOpen} onClose={() => setSpecialDrawerOpen(false)}>
					<SubjectSpecialSettings
						template={value}
						readOnly={readOnly || saving}
						onChange={subject_sections => change({subject_sections})}
					/>
				</Drawer>
			)}
			{value.external_sheet && (
				<Drawer title='设答案' width={640} open={answersDrawerOpen} onClose={() => {
					if (window.confirm('确定关闭设答案？请先保存需要保留的修改。')) {
						setAnswersDrawerOpen(false);
					}
				}}>
					<AnswerKeyPanel
						mode='local'
						compact
						template={value}
						readOnly={readOnly || saving}
						onChangeTemplate={patch => change(patch)}
					/>
				</Drawer>
			)}

			<Modal
				title='原卷制作（AI 结构化生成答题卡）'
				open={paperOpen}
				width={680}
				onCancel={() => !paperBusy && setPaperOpen(false)}
				onOk={() => void applyPaperJson()}
				confirmLoading={paperBusy}
				okText='一键生成题卡'
				okButtonProps={{disabled: !paperJson.trim() || readOnly}}
			>
				<Space direction='vertical' size={12} style={{width: '100%'}}>
					<Alert
						type='info'
						showIcon
						message='第 1 步：复制下方提示词连同原卷文件发给外部 AI；第 2 步：将返回的 JSON 粘贴到下方即可自动生成答题卡。'
					/>
					<Space>
						<Button
							icon={<CopyOutlined />}
							onClick={() => void copyPreparedAiPrompt(Promise.resolve(paperPromptText)).then(res => {
								if (res?.copied) {
									message.success('已复制原卷解析提示词');
								} else {
									message.warning('未能自动写入剪贴板，请手动全选复制提示词');
								}
							})}
						>
							复制原卷解析提示词
						</Button>
					</Space>
					<Input.TextArea
						rows={10}
						value={paperJson}
						disabled={paperBusy}
						onChange={e => setPaperJson(e.target.value)}
						placeholder='将 AI 生成的 JSON 粘贴到这里...'
						className='code-input'
					/>
				</Space>
			</Modal>

			<AddSubjectiveModal
				open={addSubOpen}
				template={value}
				page={page}
				onCancel={() => setAddSubOpen(false)}
				onConfirm={handleCreateSubjective}
			/>
			<QuestionSettings
				template={value}
				onText={() => {
					if (!question?.regions.length) {
						return;
					}

					const index = Math.max(0, question.regions.findIndex(r => r.page === page));
					setPage(question.regions[index].page);
					editText({kind: 'question', id: question.id, index});
				}}
				onSplit={() => {
					if (!question?.parts && !question?.group_items?.length) {
						return;
					}

					change({questions: value.questions.flatMap(q => (q.id === question.id ? splitQuestions(q) : [q]))});
					setSettingsOpen(false);
					setMergeIds([]);
				}}
				question={question}
				open={settingsOpen}
				readOnly={readOnly || saving}
				onClose={() => setSettingsOpen(false)}
				onChange={patchQuestion}
				onDraw={() => {
					setForbiddenMode(false);
					setDraw(true);
					setSettingsOpen(false);
				}}
				onDelete={() => {
					if (!question) {
						return;
					}

					change({questions: value.questions.filter(q => q.id !== question.id)});
					setQuestionId('');
					setSettingsOpen(false);
				}}
			/>
			<TemplateVersionHistoryDrawer
				open={historyOpen}
				onClose={() => setHistoryOpen(false)}
				scope='teacher'
				identifier={row.id}
				canCreateSnapshot={management || row.can_edit}
				canRestoreInPlace={!readOnly || !!row.can_revise}
				expectedVersion={draft.row.version}
				expectedUpdatedAt={draft.row.updated_at}
				dirty={dirty}
				onRestored={res => {
					const updated = res as TeacherTemplateRow;
					if (updated?.id) {
						draft.receive(updated);
						onUpdated(updated);
						render();
					}
				}}
			/>
			<TeacherPublishExportModal
				open={publishExportOpen}
				row={draft.row}
				dirty={dirty}
				onClose={() => setPublishExportOpen(false)}
				onPublished={result => {
					if (result.teacher_template?.id) {
						draft.receive(result.teacher_template);
						onUpdated(result.teacher_template);
						render();
					}
				}}
				onConflict={async () => {
					const latest = await request<TeacherTemplateRow>(path).catch(() => null);
					if (latest && latest.version > draft.row.version) {
						draft.receive(latest);
						onUpdated(latest);
						render();
					}
				}}
			/>
			<Modal
				title={`题卡 PDF 预览 · ${value.name || row.name}`}
				open={!!pdfPreviewUrl}
				onCancel={closeTeacherPdfPreview}
				width={960}
				footer={
					<Space>
						{pdfPreviewUrl && (
							<Button type='primary' href={pdfPreviewUrl} target='_blank' rel='noopener noreferrer'>
								在新标签页打开预览链接
							</Button>
						)}
						<Button onClick={closeTeacherPdfPreview}>关闭</Button>
					</Space>
				}
			>
				<Space direction='vertical' size={12} style={{width: '100%'}}>
					<Alert
						type='warning'
						showIcon
						message='仅供链接预览校对；为避免印刷版本误差，正式题卡仅限管理员在考试发布后导出，建议通知管理员操作'
						description='当前题卡处于教师制卡阶段，未经管理员审查与考试绑定前直接打印可能导致版式不一致或扫描误差。请核对无误后推送审核，待系统管理员审查发布后导出正式印刷稿。'
					/>
					{pdfPreviewUrl && (
						<iframe
							src={pdfPreviewUrl}
							title='教师题卡 PDF 预览'
							style={{
								width: '100%', height: '65vh', border: '1px solid #d9d9d9', borderRadius: 6,
							}}
						/>
					)}
				</Space>
			</Modal>
		</div>
	);
}
