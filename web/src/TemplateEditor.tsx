import {bjtTime} from './beijingTime';
import {DraftSaver, type DraftConflictResolution} from './draftSaver';
import {AnswerKeyPanel, AnswerStatusTag} from './AnswerKeyPanel';
import {
	useEffect,
	useMemo,
	useRef,
	useState,
	type RefObject,
} from 'react';
import {
	Alert,
	App,
	Card,
	Drawer,
	Dropdown,
	Form,
	Input,
	InputNumber,
	Modal,
	Popconfirm,
	Radio,
	Select,
	Space,
	Spin,
	Switch,
	Tabs,
	Tag,
	Typography,
	Upload,
} from 'antd';
import {copyPreparedAiPrompt} from './aiPromptClipboard';
import {Button} from './Button';
import {
	CheckCircleOutlined,
	CopyOutlined,
	DeleteOutlined,
	DownOutlined,
	DownloadOutlined,
	ExpandAltOutlined,
	EyeOutlined,
	HistoryOutlined,
	PlusOutlined,
	SaveOutlined,
	ShrinkOutlined,
} from '@ant-design/icons';
import {
	ApiError,
	announceChanges,
	request,
	requestBlob,
	download,
	send,
	useResource,
	type Question,
	type Row,
	type Template,
} from './api';
import {useReviewWorkspace} from './ReviewWorkspace';
import {sanitizeExportFilename} from './ReportToolkit';
import {ErrorNotice} from './EntityTable';
import {canExportTemplatePdf, versionStatusMeta, workbenchBanner} from './templateWorkflow';
import {Paper, type TextTarget} from './PrintPaper';
import {TemplateLibrary} from './TemplateLibrary';
import {TemplateCreateHub} from './TemplateCreateHub';
import {type TemplateVersionView} from './TemplateVersionList';
import {DraftAiActions} from './DraftAiActions';
import {DraftConflictReview} from './DraftConflictReview';
import {HierarchyPicker} from './HierarchyPicker';
import {useUnsavedChanges} from './useNavigation';
import {ObjectiveEditor} from './ObjectiveEditor';
import {QuestionSettings} from './QuestionSettings';
import {CompatibleTemplateEditor} from './CompatibleTemplateEditor';
import type {ExternalMode} from './api';
import {compatibleSourceOptions, StatisticsCandidateSetting} from './TemplateCreationField';
import {TagPicker} from './TagPicker';
import {templateAiAuthorization, useExternalTemplateAi, type ExternalTemplateAiSession} from './externalTemplateAi';
import {buildPaperAiSessionPrompt} from './externalTemplateAiPrompt';
import {loadSiteOrigin} from './siteOrigin';

import {splitQuestions, questionNumbers, questionLabel} from './mergeQuestions';
import {questionNumberStr} from './questionNumbers';
import {AddSubjectiveModal} from './AddSubjectiveModal';
import {SubjectiveEditor} from './SubjectiveEditor';
import {moveObjectiveGroup, syncObjectiveGroups} from './objectiveLayout';
import {
	applyQuestionMeta,
	editSheetText,
	planSubjectiveGroupMerge,
	updateRegionConfig,
	type QuestionMetaPatch,
} from './sheetEditing';
import {
	columnBounds,
	createFreshSubjectiveRegion,
	initialNoteRegion,
	isOverlayNote,
	sheetBodyTop,
	syncAutoForbiddenRegions,
	syncSubjectiveQuestionHeights,
	uniformSubjectiveWidths,
} from './sheetRegions';
import {autoResolveTemplateIssues} from './sheetAutoFix';
import {subjectiveLayoutKey} from './subjectiveLayout';
import {TemplateLayoutPanel} from './TemplateLayoutPanel';
import {TemplateVersionHistoryDrawer} from './TemplateVersionHistoryDrawer';
import {SubjectSpecialSettings} from './SubjectSpecialSettings';
import {defaultRecommendedTypography} from './templateTypography';
import {analyzeSubjectSections, isTechnologySubject} from './subjectSections';

const {Text} = Typography;
const emptyTemplate = (groupId = '', statistics = false, candidateEnabled = true): Template => ({
	...(statistics ? {statistics_mode: true, statistics_layout: 1, candidate_enabled: candidateEnabled} : {}), id: crypto.randomUUID(), name: '新答题卡', font_size: 8, leading: 24, typography: defaultRecommendedTypography(13, 8), group_id: groupId, paper: 'A4', sides: 2, layout_version: 4, sheet_columns: 1, notice_template: statistics ? 'none' : 'standard-v1', notice_layout: 2, column_frame: true, uniform_subjective: !statistics, auto_subjective_layout: !statistics, auto_split_across_pages: !statistics, print_style: 'standard-v2', objective_groups: [], forbidden_regions: [], candidate_length: 9, revision: 0, questions: [],
});
const externalTemplate = (groupId: string, mode: ExternalMode, name?: string, statistics = false): Template => ({
	...emptyTemplate(groupId, statistics), name: name || '新兼容题卡', sides: 1, notice_template: 'none',
	auto_subjective_layout: false, uniform_subjective: false, external_sheet: {version: 1, mode, pages: {}},
});
const editableCopy = (t: Template): Template => versionStatusMeta(t).readOnly
	? syncObjectiveGroups(structuredClone(t), false)
	: t.statistics_mode
		? syncObjectiveGroups({...structuredClone(t), statistics_layout: 1, candidate_enabled: t.candidate_enabled ?? true}, true)
		: t.external_sheet
			? structuredClone(t)
			: uniformSubjectiveWidths(syncObjectiveGroups({
				...structuredClone(t), layout_version: 4, uniform_subjective: true, auto_subjective_layout: t.auto_subjective_layout ?? false, column_frame: t.column_frame ?? true, notice_layout: 2, notice_template: t.notice_template || 'standard-v1',
				print_style: 'standard-v2', forbidden_regions: t.forbidden_regions || [],
			}, true));
type TemplateEditorProps = {
	groupId?: string;
	subjectName?: string;
	statistics?: boolean;
	versionId?: string;
	onVersionChange?: (id?: string, replace?: boolean) => void;
	returnToListRef?: RefObject<(() => void) | null>;
	onOpenAnswers?: () => void;
	onOpenScans?: () => void;
};

export function TemplateEditor({groupId, subjectName, statistics = false, versionId, onVersionChange, returnToListRef, onOpenAnswers, onOpenScans}: TemplateEditorProps) {
	const versionsPath = groupId ? `/templates/versions?group_id=${encodeURIComponent(groupId)}` : '/templates';
	const templates = useResource<Template[]>(versionsPath, []),
		groups = useResource<Row[]>('/groups', []),
		subjects = useResource<Row[]>(!statistics && !isTechnologySubject(subjectName) ? '/subjects' : null, []),
		subjectTags = useResource<Row[]>(!statistics && !isTechnologySubject(subjectName) ? '/subject-tags' : null, []);
	const [value, setValue] = useState<Template>(() => emptyTemplate(groupId, statistics)),
		[questionId, setQuestionId] = useState(''),
		[selectedGroupId, setSelectedGroupId] = useState(''),
		[page, setPage] = useState(1),
		[draw, setDraw] = useState(false);
	const [saveAction, setSaveAction] = useState(''),
		[dirty, setDirty] = useState(false),
		[pane, setPane] = useState('setup'),
		[settingsOpen, setSettingsOpen] = useState(false);
	const [wideConfig, setWideConfig] = useState(false);
	const [collapsedConfig, setCollapsedConfig] = useState(false);
	const [forbiddenMode, setForbiddenMode] = useState(false);
	const [answersDrawerOpen, setAnswersDrawerOpen] = useState(false);
	const [specialDrawerOpen, setSpecialDrawerOpen] = useState(false);
	const [historyOpen, setHistoryOpen] = useState(false);
	const [mergeIds, setMergeIds] = useState<string[]>([]);
	const [hasVersion, setHasVersion] = useState(!groupId);
	const [versionView, setVersionView] = useState<TemplateVersionView>({keyword: '', status: 'all', page: 1});
	const [sourceOpen, setSourceOpen] = useState(false);
	const [paperSettingsOpen, setPaperSettingsOpen] = useState(false);
	const [paperCandidateEnabled, setPaperCandidateEnabled] = useState(true);
	const [calibrationPending, setCalibrationPending] = useState(false);
	const [draftConflict, setDraftConflict] = useState<Template>();
	const [paperPrompt, setPaperPrompt] = useState('');
	const paperDraftRetry = useRef<string | null>(null);
	const switching = useRef(false);
	const openRoute = useRef<{versionId?: string} | null>({versionId});
	useEffect(() => {
		openRoute.current = {versionId};
		return () => {
			openRoute.current = null;
		};
	}, [versionId]);
	const notifiedAiRevisions = useRef(new Map<string, number>());
	const [source, setSource] = useState<ExternalMode>('blank');
	const [editing, setEditing] = useState<TextTarget | null>(null);
	useEffect(() => setEditing(null), [value.id]);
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
		const update = editSheetText(saverRef.current!.value, target, html);
		if (update) {
			return change(update);
		}

		setEditing(null);
		message.warning('请核对文字对应的题区或版面位置后重新编辑');
	}

	function updateTextMeta(target: TextTarget, meta: QuestionMetaPatch) {
		const update = applyQuestionMeta(saverRef.current!.value, target, meta);
		if (update) {
			change(update);
		}
	}

	const [noteId, setNoteId] = useState('');
	const notes = value.print_notes || [],
		note = notes.find(n => n.id === noteId && n.page === page);
	const initialized = useRef(''),
		handledRoute = useRef<string | undefined>(undefined),
		{message, modal} = App.useApp();
	const saverRef = useRef<DraftSaver<Template> | null>(null);
	const [,renderSave] = useState(0);
	if (!saverRef.current) {
		saverRef.current = new DraftSaver(value, ({value, request_id, base_version}) => request<Template>(`/groups/${value.group_id}/drafts/${value.id}`, {method: 'PUT', body: JSON.stringify({value, request_id, base_version}), timeoutMs: 20000}), () => {
			setValue({...saverRef.current!.value});
			setDirty(saverRef.current!.dirty);
			renderSave(n => n + 1);
		});
	}

	const saver = saverRef.current;
	useEffect(() => {
		if (saver.savedAt) {
			void templates.reload();
		}
	}, [saver.savedAt]);
	const saved = templates.data.filter(t => !groupId || t.group_id === groupId);
	const persistedVersion = !!value.draft_version || saved.some(t => t.id === value.id);
	const group = groups.data.find(g => g.id === (groupId || value.group_id));
	const matchedSubject = subjects.data.find(s => s.id === group?.subject_id);
	const matchedTag = subjectTags.data.find(t => t.id === matchedSubject?.subject_tag_id);
	const isTech = !statistics && (isTechnologySubject(subjectName) || isTechnologySubject(matchedSubject?.name) || isTechnologySubject(matchedTag?.name) || Boolean(value.subject_sections?.length));
	const techAnalysis = useMemo(() => analyzeSubjectSections(value), [value]);
	const official = group?.template_id,
		templateLocked = !!group?.template_locked;
	const statusMeta = versionStatusMeta(value, official);
	const readOnly = statusMeta.readOnly || !!group?.frozen;
	const waitingForVersions = !!groupId && initialized.current !== groupId;
	const saving = !!saveAction || waitingForVersions;
	const canStartCompatible = !!(groupId || value.group_id) && !group?.frozen && !templateLocked;
	const canStartPaper = !!group && canStartCompatible;
	const aiPath = '/groups/' + (groupId || value.group_id) + '/compatible/ai-sessions';
	const aiEditEnabled = hasVersion && !!group && !readOnly && !(statistics && templateLocked);
	const editAi = useExternalTemplateAi(aiPath, value.id, aiEditEnabled && !!value.draft_version, undefined, 'edit');
	const paperAi = useExternalTemplateAi(aiPath, value.id, canStartPaper && !readOnly && !value.external_sheet && !!value.draft_version, undefined, 'paper');
	const paperSession = paperAi.session?.mode === 'paper' ? paperAi.session : undefined;
	const paperAuthorizedUntil = templateAiAuthorization(paperSession);
	const paperSessionOpen = paperSession?.status === 'awaiting_paper' || paperSession?.status === 'applied';
	const paperSessionStale = !!paperSession && paperSession.template_version < (value.draft_version ?? 0);
	const paperAwaiting = paperSession?.status === 'awaiting_paper' && !paperSessionStale;
	const editDisabled = readOnly || saving;
	useEffect(() => {
		if (!dirty || saver.error || saveAction || draftConflict || readOnly || !value.group_id) {
			return;
		}

		const timer = setTimeout(() => {
			void flushWithLatest().catch(() => {});
		}, 2000);
		return () => clearTimeout(timer);
	}, [value, dirty, saveAction, saver.error, draftConflict, readOnly]);
	const question = value.questions.find(q => q.id === questionId),
		total = value.questions.reduce((sum, q) => sum + Number(q.points || 0), 0);
	const [layoutBusy, setLayoutBusy] = useState(false),
		[layoutError, setLayoutError] = useState('');
	const layoutSequence = useRef(0),
		lastLayout = useRef(''),
		editingRef = useRef(editing);
	editingRef.current = editing;
	useEffect(() => setLayoutError(''), [value.id]);
	const layoutKey = subjectiveLayoutKey(value);
	async function arrange(source: Template, signal?: AbortSignal) {
		const sequence = ++layoutSequence.current,
			key = subjectiveLayoutKey(source);
		setLayoutBusy(true);
		try {
			const result = await request<{value: Template}>('/templates/subjective-layout?strict=false', {method: 'POST', body: JSON.stringify(source), signal});
			if (signal?.aborted || sequence !== layoutSequence.current || saver.value.id !== source.id || subjectiveLayoutKey(saver.value) !== key) {
				return saver.value;
			}

			const arranged = new Map(result.value.questions.map(q => [q.id, q.regions]));
			let next = uniformSubjectiveWidths({...saver.value, questions: saver.value.questions.map(q => ({...q, regions: arranged.get(q.id) ?? q.regions}))});
			if (next.auto_forbidden_regions || (next.forbidden_regions || []).some(r => r.auto)) {
				next = {...next, forbidden_regions: syncAutoForbiddenRegions(next)};
			}

			lastLayout.current = subjectiveLayoutKey(next);
			setLayoutError('');
			if (JSON.stringify(next.questions) !== JSON.stringify(saver.value.questions) || JSON.stringify(next.print_notes) !== JSON.stringify(saver.value.print_notes) || JSON.stringify(next.forbidden_regions) !== JSON.stringify(saver.value.forbidden_regions)) {
				saver.edit(next);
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
			if (sequence === layoutSequence.current) {
				setLayoutBusy(false);
			}
		}
	}

	useUnsavedChanges(dirty || calibrationPending);
	useEffect(() => {
		if (!groupId || !templates.loaded || !groups.loaded || templates.error || groups.error || saver.saving) {
			return;
		}

		const firstVisit = initialized.current !== groupId;
		initialized.current = groupId;
		if (!onVersionChange && !firstVisit) {
			return;
		}

		const routeKey = groupId + ':' + (versionId || '');
		if (handledRoute.current === routeKey) {
			return;
		}

		handledRoute.current = routeKey;
		if (versionId && hasVersion && saver.value.id === versionId) {
			return;
		}

		const existing = versionId && saved.find(item => item.id === versionId);
		if (existing) {
			showVersion(existing);
		} else {
			showVersion(emptyTemplate(groupId, statistics), false);
			setHasVersion(false);
			if (versionId) {
				message.info('该版式已移除或尚未保存，请从列表选择');
				onVersionChange?.(undefined, true);
			}
		}
	}, [groupId, versionId, templates.loaded, groups.loaded, templates.error, groups.error, templates.data, groups.data, saver.saving]);
	function change(update: Partial<Template>) {
		if (readOnly || saving) {
			return;
		}

		let next = {...saver.value, ...update};
		if (!next.external_sheet) {
			next = syncObjectiveGroups(next, false);
			if (!statistics) {
				next = uniformSubjectiveWidths(next);
			}

			const shouldSyncForbidden =
				'auto_forbidden_regions' in update
				|| (!!next.auto_forbidden_regions && !('forbidden_regions' in update) && (
					'questions' in update || 'objective_groups' in update || 'print_notes' in update || 'paper' in update || 'sides' in update || 'sheet_columns' in update
				));
			if (shouldSyncForbidden) {
				next = {...next, forbidden_regions: syncAutoForbiddenRegions(next)};
			}
		}

		saver.edit(next);
	}

	function setCandidateEnabled(candidate_enabled: boolean) {
		const current = saver.value;
		const next: Template = {...current, statistics_layout: 1, candidate_enabled};
		const oldTop = sheetBodyTop(current, 1, 0),
			newTop = sheetBodyTop(next, 1, 0);
		const right = columnBounds(current, 1, 12).right;
		const firstColumn = (r: {page: number; x: number}) => r.page === 1 && r.x < right;
		const regions = [...current.questions.flatMap(q => q.regions), ...(current.print_notes || []), ...(current.forbidden_regions || [])]
			.filter(firstColumn);
		const earliest = regions.reduce((y, r) => Math.min(y, r.y), Infinity);
		const offset = candidate_enabled ? Math.max(0, newTop - earliest) : newTop - oldTop;
		if (regions.some(r => r.y + offset + r.height > 270)) {
			message.warning('正面空间不足，请先将部分内容移到其他栏或背面');
			return;
		}

		const move = <T extends {page: number; x: number; y: number}>(r: T): T =>
			firstColumn(r) ? {...r, y: r.y + offset} : r;
		change({
			statistics_layout: 1, candidate_enabled,
			questions: current.questions.map(q => ({...q, regions: q.regions.map(move)})),
			print_notes: current.print_notes?.map(move), forbidden_regions: current.forbidden_regions?.map(move),
		});
	}

	function select(id: string, edit = false, targetPage?: number) {
		setEditing(null);
		setQuestionId(id);
		setForbiddenMode(false);
		const q = value.questions.find(q => q.id === id);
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

		const updated = value.questions.map(q => q.id === question.id ? {...q, ...patch} : q);
		change({questions: updated});
		if (patch.type) {
			setPane(patch.type === 'subjective' ? 'subjective' : 'objective');
		}
	}

	function showVersion(template: Template, normalize = true) {
		saver.load(template);
		if (normalize && !group?.frozen && !versionStatusMeta(template).readOnly) {
			const editable = editableCopy(template);
			if (JSON.stringify(template) !== JSON.stringify(editable)) {
				saver.edit(editable);
			}
		}

		setDraftConflict(undefined);
		setPaperPrompt('');
		setHasVersion(true);
		setQuestionId('');
		setSelectedGroupId('');
		setNoteId('');
		setMergeIds([]);
		setPage(1);
		setSettingsOpen(false);
		setDraw(false);
		setForbiddenMode(false);
		setPane('setup');
	}

	function duplicateAsDraft(sourceTemplate: Template): Template {
		const cloned = structuredClone(sourceTemplate);
		return {
			...cloned,
			id: crypto.randomUUID(),
			draft_version: 0,
			name: `${sourceTemplate.name}（副本）`,
			status: 'draft',
			revision: 0,
			external_trials: undefined,
			layout_version: 4,
			sheet_columns: sourceTemplate.paper === 'A3' ? (sourceTemplate.sheet_columns || 2) : 1,
			notice_template: sourceTemplate.external_sheet ? 'none' : (sourceTemplate.notice_template || (statistics ? 'none' : 'standard-v1')),
			print_style: 'standard-v2',
			forbidden_regions: sourceTemplate.forbidden_regions || [],
			group_id: groupId || sourceTemplate.group_id,
			questions: sourceTemplate.questions.map(q => ({...q, id: crypto.randomUUID()})),
		};
	}

	async function latestDraft(id: string) {
		const rows = await request<Template[]>(versionsPath, {cache: 'no-store'});
		return rows.find(item => item.id === id && item.status === 'draft');
	}

	async function flushWithLatest() {
		const id = saver.value.id;
		try {
			return await saver.flush();
		} catch (error) {
			if (!(error instanceof ApiError) || error.status !== 409 || saver.value.id !== id) {
				throw error;
			}

			const latest = await latestDraft(id).catch(() => undefined);
			if (!latest || saver.value.id !== id || (latest.draft_version ?? 0) <= (saver.value.draft_version ?? 0)) {
				throw error;
			}

			if (!acceptAiDraft(latest)) {
				throw new Error('草稿有更新，请核对差异后继续');
			}

			return saver.flush();
		}
	}

	async function flushDraft(ensureSaved = false) {
		const current = saver.value;
		if (saver.value.id !== current.id) {
			throw new Error('版式已切换');
		}

		if (ensureSaved && !saver.value.draft_version && !saver.dirty && !saved.some(item => item.id === current.id)) {
			saver.edit(saver.value);
		}

		return flushWithLatest();
	}

	function afterSaving(next: (replace: boolean) => void | Promise<void>) {
		if (switching.current || saving) {
			return;
		}

		if (draftConflict) {
			message.warning('请先核对草稿修改');
			return;
		}

		const routeAtStart = openRoute.current;
		const apply = async () => {
			if (switching.current || !routeAtStart || openRoute.current !== routeAtStart) {
				return;
			}

			switching.current = true;
			setSaveAction('navigate');
			const needsSave = saver.dirty || saver.saving;
			try {
				if (needsSave) {
					await flushDraft();
				}

				if (openRoute.current === routeAtStart) {
					await next(needsSave || calibrationPending);
				}
			} catch (error) {
				message.error((error as Error).message);
				if (calibrationPending) {
					throw error;
				}
			} finally {
				switching.current = false;
				setSaveAction('');
			}
		};

		if (calibrationPending) {
			modal.confirm({
				title: '保存草稿并继续？',
				content: '已编辑的题区会保存。当前待校准纸样需要重新导入。',
				okText: '保存并继续', cancelText: '继续校准', onOk: apply,
			});
		} else {
			void apply();
		}
	}

	function load(template: Template, alreadySaved = false) {
		const persisted = alreadySaved || !!template.draft_version || saved.some(item => item.id === template.id);
		afterSaving(async replace => {
			if (onVersionChange && template.id !== versionId && persisted && !alreadySaved && !replace) {
				onVersionChange(template.id);
				return;
			}

			showVersion(template, persisted);
			const newDraft = !persisted && !!template.group_id;
			if (onVersionChange && template.id !== versionId) {
				onVersionChange(template.id, replace || newDraft || alreadySaved);
			}

			if (newDraft) {
				saver.edit(saver.value);
				await flushDraft();
			}
		});
	}

	function exitToList(forceDiscard = false) {
		if (waitingForVersions && onVersionChange) {
			onVersionChange(undefined);
			return;
		}

		if (forceDiscard) {
			if (onVersionChange) {
				onVersionChange(undefined, false);
			} else {
				showVersion(emptyTemplate(groupId, statistics), false);
				setHasVersion(false);
			}

			return;
		}

		afterSaving(replace => {
			if (onVersionChange) {
				onVersionChange(undefined, replace);
			} else {
				showVersion(emptyTemplate(groupId, statistics), false);
				setHasVersion(false);
			}
		});
	}

	function backToList() {
		if (!readOnly && (saver.dirty || saver.saving)) {
			const confirmModal = modal.confirm({
				title: '有未保存的修改，确定返回版式列表？',
				content: '你可以先保存当前草稿再退出，或放弃本次未保存改动。',
				okText: '保存并退出',
				cancelText: '继续编辑',
				footer: (_origin, {OkBtn, CancelBtn}) => (
					<Space>
						<Button
							danger
							onClick={() => {
								confirmModal.destroy();
								exitToList(true);
							}}
						>
							放弃修改并退出
						</Button>
						<CancelBtn />
						<OkBtn />
					</Space>
				),
				onOk: () => exitToList(false),
			});
			return;
		}

		exitToList(false);
	}

	useEffect(() => {
		if (!returnToListRef) {
			return;
		}

		returnToListRef.current = backToList;
		return () => {
			if (returnToListRef.current === backToList) {
				returnToListRef.current = null;
			}
		};
	});
	function chooseCompatibleSource() {
		setSource(group?.template_creation === 'completed' ? 'completed' : 'blank');
		setSourceOpen(true);
	}

	function openPaperCreation() {
		if (!statistics) {
			void startPaperAi();
			return;
		}

		setPaperCandidateEnabled(saver.value.candidate_enabled !== false);
		setPaperSettingsOpen(true);
	}

	function removeVersion() {
		const target = value;
		modal.confirm({
			title: '删除「' + target.name + '」？', content: target.id === official ? '删除后，请先发布新版本再创建扫描批次。' : '删除当前版式及其草稿内容。', okText: '删除', okButtonProps: {danger: true}, onOk: async () => {
				setSaveAction('delete');
				try {
					if (saver.saving || (saver.dirty && target.group_id)) {
						await saver.flush();
					}

					if (saved.some(t => t.id === target.id) || saver.savedAt) {
						const version = saver.value;
						await request(`/templates/${target.id}?draft_version=${version.draft_version || 0}&expected_status=${version.status || 'draft'}`, {method: 'DELETE'});
					}

					showVersion(emptyTemplate(target.group_id, statistics), false);
					setHasVersion(!groupId);
					onVersionChange?.(undefined, true);
					await Promise.all([templates.reload(), groups.reload()]);
					message.success('版式已删除');
				} catch (e) {
					message.error((e as Error).message);
					throw e;
				} finally {
					setSaveAction('');
				}
			},
		});
	}

	async function persistAiDraft() {
		if (saver.value.id !== value.id || readOnly || saving) {
			throw new Error('当前版式不可保存');
		}

		if (draftConflict) {
			throw new Error('请先核对草稿中的冲突项');
		}

		return flushDraft(true);
	}

	function acceptAiDraft(result: Template, choice?: DraftConflictResolution) {
		if (result.id !== saver.value.id || result.group_id !== value.group_id || result.status !== 'draft') {
			return false;
		}

		if ((result.draft_version ?? 0) <= (saver.value.draft_version ?? 0)) {
			return true;
		}

		if (saver.saving || saving || readOnly) {
			return false;
		}

		const received = saver.receive(result, choice);
		if (received === 'conflict') {
			setDraftConflict(prior => (prior?.draft_version ?? 0) >= (result.draft_version ?? 0) ? prior : result);
			return false;
		}

		if (received !== 'updated') {
			return false;
		}

		setDraftConflict(undefined);
		if (!result.external_sheet) {
			lastLayout.current = subjectiveLayoutKey(result);
		}

		const updated = saver.value;
		setQuestionId(id => updated.questions.some(q => q.id === id) ? id : '');
		setNoteId(id => updated.print_notes?.some(note => note.id === id) ? id : '');
		setEditing(target => {
			if (!target) {
				return null;
			}

			if (target.kind === 'note') {
				return updated.print_notes?.some(note => note.id === target.id) ? target : null;
			}

			return updated.questions.find(q => q.id === target.id)?.regions[target.index] ? target : null;
		});
		setPage(current => Math.min(current, updated.sides));
		void templates.reload();
		return true;
	}

	useEffect(() => {
		const session = editAi.session;
		const paperResult = paperSession?.template,
			editResult = session?.template;
		const result = (editResult?.draft_version ?? 0) >= (paperResult?.draft_version ?? 0) ? editResult : paperResult;
		if (!result) {
			return;
		}

		const incoming = (result.draft_version ?? 0) > (saver.value.draft_version ?? 0);
		if (acceptAiDraft(result) && incoming && session && result === editResult
			&& session.revision > (notifiedAiRevisions.current.get(session.id) ?? 0)) {
			notifiedAiRevisions.current.set(session.id, session.revision);
			message.success({key: 'draft-ai:' + result.id, content: 'AI 修改已同步', duration: 2.5});
		}
	}, [paperSession?.template, editAi.session?.template, value.draft_version, dirty, saver.saving, saving, readOnly]);

	async function copyPaperPrompt(session: ExternalTemplateAiSession) {
		const draftId = saver.value.id;
		const active = () => !!openRoute.current && saver.value.id === draftId;
		try {
			const result = await copyPreparedAiPrompt(loadSiteOrigin().then(origin =>
				active() ? buildPaperAiSessionPrompt(origin, session) : null,
			));
			if (!result || !active()) {
				return;
			}

			if (result.copied) {
				message.success('已复制提示词，请连同原卷发给外部 AI');
			} else {
				setPaperPrompt(result.text);
			}
		} catch (error) {
			if (active()) {
				message.error((error as Error).message);
			}
		}
	}

	async function startPaperAi(candidateEnabled = saver.value.candidate_enabled !== false) {
		if (!canStartPaper || !group || saving || saver.saving || draftConflict || calibrationPending) {
			return;
		}

		const routeAtStart = openRoute.current;
		setSaveAction('paper-ai');
		try {
			if (saver.dirty) {
				await flushDraft();
			}

			if (!routeAtStart || openRoute.current !== routeAtStart) {
				return;
			}

			let draft = saver.value;
			const retry = draft.id === paperDraftRetry.current && !draft.questions.length && !!draft.draft_version
				&& !(statistics && draft.candidate_enabled === false && candidateEnabled);
			if (!retry || (statistics && draft.candidate_enabled !== candidateEnabled)) {
				const defaultName = statistics ? '新统计题卡' : '新答题卡';
				const seed = retry
					? {...draft, candidate_enabled: candidateEnabled}
					: {
						...emptyTemplate(group.id, statistics, candidateEnabled),
						name: group.is_default || group.name === 'Default' ? defaultName : group.name || defaultName,
						...(statistics ? {candidate_length: Math.min(draft.candidate_length, 11)} : {}),
					};
				draft = await send<Template>(`/groups/${group.id}/drafts/${seed.id}`, {
					value: seed, base_version: retry ? draft.draft_version : 0, request_id: crypto.randomUUID(),
				}, 'PUT');
				if (openRoute.current !== routeAtStart) {
					return;
				}

				paperDraftRetry.current = draft.id;
				showVersion(draft, false);
				onVersionChange?.(draft.id, dirty || calibrationPending);
				void templates.reload();
			}

			const session = await paperAi.update(() => send<ExternalTemplateAiSession>(`/groups/${group.id}/paper-ai-sessions`, {
				template_id: draft.id, base_version: draft.draft_version,
			}), draft.id);
			if (!openRoute.current || saver.value.id !== draft.id) {
				return;
			}

			paperDraftRetry.current = null;
			await copyPaperPrompt(session);
		} catch (error) {
			message.error((error as Error).message);
		} finally {
			setSaveAction('');
		}
	}

	async function stopPaperSession(action: 'revoke' | 'close') {
		if (!paperSession || saving) {
			return;
		}

		setSaveAction('paper-ai');
		try {
			const path = aiPath + '/' + paperSession.id + (action === 'revoke' ? '/authorization' : '');
			await paperAi.update(() => request<ExternalTemplateAiSession>(path, {method: 'DELETE'}));
			if (action === 'close') {
				setPaperPrompt('');
			}

			message.success(action === 'revoke' ? '已撤销 AI 授权' : '已结束制卡任务');
		} catch (error) {
			message.error((error as Error).message);
		} finally {
			setSaveAction('');
		}
	}

	const {user} = useReviewWorkspace();
	const isSystemAdmin = user.role === 'admin';
	const canDirectExportPdf = isSystemAdmin && value.status === 'published' && canExportTemplatePdf(value, groupId);
	async function exportPaper() {
		if (saving || !value.group_id) {
			return;
		}

		setSaveAction('export');
		try {
			const current = readOnly ? value : await flushDraft(true);
			if (!isSystemAdmin || current.status !== 'published') {
				const blob = await requestBlob(`/templates/${current.id}/pdf?inline=1`);
				const url = URL.createObjectURL(blob);
				window.open(url, '_blank', 'noopener,noreferrer');
				setTimeout(() => URL.revokeObjectURL(url), 120000);
				message.info('已打开链接预览；为避免印刷版本误差，仅系统管理员可导出已发布的正式题卡，建议通知管理员操作。');
				return;
			}

			await download(`/templates/${current.id}/pdf`, `${sanitizeExportFilename(current.name, '答题卡')}.pdf`);
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setSaveAction('');
		}
	}

	async function save(publish = false) {
		if (readOnly || saving || draftConflict || (publish && calibrationPending)) {
			return;
		}

		if (!value.group_id || (groupId && value.group_id !== groupId)) {
			message.warning('请确认所属题卡');
			return;
		}

		setSaveAction(publish ? 'publish' : 'save');
		try {
			const stored = await flushDraft(true);
			if (publish) {
				const check = await send<{valid: boolean; issues: string[]}>('/templates/check', stored);
				if (!check.valid) {
					modal.warning({title: '发布前请完善以下内容', content: <ul className='validation-issues'>{check.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul>});
					return;
				}

				const published = await send<Template>(`/templates/${stored.id}/publish`, {replace_id: official ?? null, draft_version: stored.draft_version ?? 0});
				saver.load(published);
				message.success('题卡已发布');
				if (!statistics && published.questions.some(q => q.type !== 'subjective' && !q.answer?.length)) {
					modal.confirm({
						title: '题卡已发布，是否现在设置客观题答案？',
						content: '扫描与入库无需检查答案，现在即可开始扫描；您可在右侧「设答案」页签设置答案，或先选「暂不设置」。',
						okText: '前往设答案',
						cancelText: '暂不设置',
						onOk: () => {
							if (published.external_sheet) {
								setAnswersDrawerOpen(true);
							} else {
								setPane('answers');
							}
						},
						onCancel: async () => {
							try {
								await send(
									`/templates/${published.id}/answer-key`,
									{defer: true, expected_scoring_revision: published.scoring_revision ?? 1},
									'PUT',
								);
								const refreshed = await request<Template[]>(versionsPath, {cache: 'no-store'});
								const latest = refreshed.find(t => t.id === published.id);
								if (latest) {
									saver.load(latest);
								}

								await templates.reload();
								message.info('已选择暂不设置，可直接前往扫描；随时可在「设答案」页签补设答案');
							} catch (err) {
								message.error((err as Error).message || '暂不设置保存失败，请前往「设答案」页签操作');
							}
						},
					});
				}
			} else {
				message.success('草稿已保存');
			}

			await Promise.all([templates.reload(), groups.reload()]);
		} catch (e) {
			const rawMsg = (e as Error).message || '操作失败';
			const issueLines = rawMsg.split(/[；;\n]+/).map(s => s.trim()).filter(Boolean);
			if (publish || issueLines.length > 1) {
				modal.warning({
					title: publish ? '暂无法发布题卡' : '保存校验未通过',
					width: 560,
					content: issueLines.length > 1
						? <ul className='validation-issues'>{issueLines.map((line, i) => <li key={i}>{line}</li>)}</ul>
						: rawMsg,
				});
			} else {
				message.error(rawMsg);
			}
		} finally {
			setSaveAction('');
		}
	}

	useEffect(() => {
		if (!groupId || !hasVersion || readOnly) {
			return;
		}

		const onSave = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.altKey || event.shiftKey || event.key.toLowerCase() !== 's'
				|| !(event.ctrlKey || event.metaKey)) {
				return;
			}

			event.preventDefault();
			if (!event.repeat) {
				void save();
			}
		};

		window.addEventListener('keydown', onSave);
		return () => window.removeEventListener('keydown', onSave);
	});
	const setup = <div className='editor-section'><Form layout='vertical' disabled={editDisabled}>
		<div className='editor-group'>
			<div className='editor-group-title'>基本信息</div>
			{!groupId && <Form.Item label='所属题卡' required><HierarchyPicker value={value.group_id} onChange={group_id => change({group_id})} /></Form.Item>}
			<Form.Item label='题卡标题'><Input value={value.name} onChange={event => change({name: event.target.value})} /></Form.Item>
			<Form.Item label='副标题'><Input placeholder='选填，显示在主标题下方' value={value.subtitle || ''} onChange={event => change({subtitle: event.target.value})} /></Form.Item>
		</div>
		<div className='editor-group'>
			<div className='editor-group-title'>纸张与排版</div>
			<div className='editor-form-grid'><Form.Item label='纸张'><TagPicker compact disabled={editDisabled} value={value.paper} options={[{label: 'A4 纵向', value: 'A4'}, {label: 'A3 横向', value: 'A3'}]} onChange={paper => paper && change({paper, sheet_columns: paper === 'A3' ? 2 : 1, layout_version: 4})} /></Form.Item><Form.Item label='面数'><TagPicker compact disabled={editDisabled} value={value.sides} options={[{label: '单面', value: 1}, {label: '双面', value: 2}]} onChange={sides => {
				if (!sides) {
					return;
				}

				if (sides === 1 && (value.questions.some(q => q.regions.some(r => r.page === 2)) || notes.some(n => n.page === 2) || (value.forbidden_regions || []).some(r => r.page === 2))) {
					message.warning('背面已有答题区域，请先调整后再改为单面');
					return;
				}

				change({sides});
				setPage(1);
			}} /></Form.Item></div>
			{value.paper === 'A3' && <Form.Item label='题卡分栏模板' extra='内容依次续排到下一栏、下一面；改变模板后请重新排布客观题。'><Select value={value.sheet_columns || 2} options={[{label: '2×2 · 正反面各2栏', value: 2}, {label: '3×3 · 正反面各3栏', value: 3}]} onChange={sheet_columns => change({sheet_columns, layout_version: 4})}/></Form.Item>}
			<Form.Item label='分栏底版'><Select value={value.column_frame ? 'framed' : 'classic'} options={[{label: '整栏圆角框与边缘提示', value: 'framed'}, {label: '逐题圆角框', value: 'classic'}]} onChange={v => change({column_frame: v === 'framed'})}/></Form.Item>
			<Text type='secondary' style={{fontSize: 12}}>标题、版面文字、题号、主观题字体大小与安全留白请在「版面」选项卡统一设置。</Text>
		</div>
		<div className='editor-group'>
			<div className='editor-group-title'>考号、须知与底图</div>
			{statistics && <StatisticsCandidateSetting enabled={value.candidate_enabled !== false} disabled={editDisabled}
				saved={persistedVersion} onChange={setCandidateEnabled} />}
			{(!statistics || value.candidate_enabled !== false) && <Form.Item label='准考证号位数'>
				<InputNumber min={1} max={readOnly && value.print_style !== 'standard-v2' ? 20 : 11} value={value.candidate_length} onChange={length => change({candidate_length: length || 9})} />
			</Form.Item>}
			{!statistics && <Form.Item label='内置须知' extra='标准模板保留条形码核对及错区扣分说明；扣分文字仅用于印刷说明，不自动扣分。'><Select value={value.notice_template || 'none'} options={[{label: '标准模板 · 考生禁填、注意事项与填涂样例', value: 'standard-v1'}, {label: '不添加', value: 'none'}]} onChange={notice_template => change({notice_template})}/></Form.Item>}
			<div className='editor-toolbar-row'>
				<Upload disabled={readOnly} accept='image/*' showUploadList={false} beforeUpload={async file => {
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
				}}><Button disabled={readOnly || saving}>导入当前面题卡底图</Button></Upload>
				{value.background_assets?.[String(page)] && !readOnly && (
					<>
						<Button disabled={saving} onClick={() => {
							const pageW = value.paper === 'A3' ? 420 : 210;
							change({
								background_boxes: {
									...value.background_boxes, [String(page)]: {
										x: 0, y: 0, width: pageW, height: 297,
									},
								},
							});
						}}>铺满整页</Button>
						<Button danger disabled={saving} onClick={() => {
							const nextAssets = {...value.background_assets};
							delete nextAssets[String(page)];
							const nextBoxes = {...value.background_boxes};
							delete nextBoxes[String(page)];
							change({background_assets: nextAssets, background_boxes: nextBoxes});
						}}>移除底图</Button>
					</>
				)}
			</div>
			{value.background_assets?.[String(page)] && !readOnly && <Text type='secondary' style={{fontSize: 12}}>在「底版」视图下可直接拖动底图位置，拖动右下角控制点自由缩放。</Text>}
		</div>
	</Form></div>;
	function combine() {
		const targets = mergeIds.filter(id => {
			const q = value.questions.find(item => item.id === id);
			return q && q.type === 'subjective' && !q.parts && !q.print_parts && !q.group_items?.length;
		});
		try {
			const plan = planSubjectiveGroupMerge(value, targets);
			const q = plan.question;
			modal.confirm({
				title: '合并为单框主观题组 ' + questionLabel(q) + '？', content: '合并后共 ' + q.points + ' 分，可在框内统一编辑内容并整框拖动；阅卷分配池中支持统一给分或灵活拆合给分。', onOk: () => {
					const questions = plan.apply(saver.value);
					if (!questions) {
						message.warning('题卡已更新，请重新核对要合并的题目');
						return;
					}

					change({questions});
					setQuestionId(q.id);
					setMergeIds([]);
					setDraw(false);
					if (q.regions[0]) {
						setPage(q.regions[0].page);
					}
				},
			});
		} catch (e) {
			message.warning((e as Error).message);
		}
	}

	const [addSubOpen, setAddSubOpen] = useState(false);
	const subjective = value.questions.filter(q => q.type === 'subjective');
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

	const switchBusy = saving || saver.saving;
	const ready = !waitingForVersions && hasVersion;
	const hasMissingObjectiveAnswers = !statistics && value.questions.some(q => q.type !== 'subjective' && !q.answer?.length);
	const banner = ready
		? workbenchBanner({
			value, saved, officialId: official, templateLocked, groupFrozen: !!group?.frozen,
		})
		: null;
	const libraryDirty = dirty || (!saved.some(t => t.id === value.id) && !saver.savedAt);
	return <div className='template-workspace'>
		<ErrorNotice error={templates.error || groups.error} retry={() => {
			void templates.reload();
			void groups.reload();
		}} />
		{waitingForVersions && !templates.error && !groups.error && <Card><Spin /></Card>}
		{!waitingForVersions && (ready
			? <Card className='template-action-bar' size='small'>
				<div className='template-actions'>
					<Space wrap size={8}>
						{groupId && !onVersionChange && <Button disabled={switchBusy} onClick={backToList}>返回版式列表</Button>}
						<Text strong>{value.name || '未命名题卡'}</Text>
						<Tag color={readOnly ? statusMeta.color : saver.error ? 'error' : dirty ? 'orange' : 'blue'}>
							{readOnly ? statusMeta.label : saveAction === 'navigate' ? '正在保存并切换…' : saver.saving ? '正在保存…' : saver.error ? '保存失败' : dirty ? '等待自动保存' : saver.savedAt ? '已保存 ' + bjtTime(saver.savedAt, {}, 'milliseconds') : '草稿'}
						</Tag>
						{templateLocked && <Tag>正式版已锁定</Tag>}
						{calibrationPending && <Tag color='processing'>有纸面待校准</Tag>}
						<Text type='secondary'>{value.questions.length} 题{!statistics && ` · ${total} 分`}</Text>
						{!statistics && (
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
						)}
					</Space>
					<Space wrap size={8}>
						{aiEditEnabled && <DraftAiActions key={value.id} path={aiPath} templateId={value.id} ai={editAi}
							persistDraft={persistAiDraft} disabled={saving || !!draftConflict} />}
						{!readOnly && <>
							{!value.external_sheet && value.questions.some(q => q.type === 'subjective') && (
								<Button disabled={saving || layoutBusy} loading={layoutBusy} onClick={() => void arrange(saver.value).then(() => message.success('已按内容完成重排')).catch(error => {
									setLayoutError((error as Error).message);
									message.error((error as Error).message);
								})}>
									按内容重排
								</Button>
							)}
							<Button icon={<SaveOutlined />} aria-keyshortcuts='Control+S Meta+S' disabled={saving || !!draftConflict} loading={saveAction === 'save'} onClick={() => save()}>保存草稿</Button>
							<Button type='primary' icon={<CheckCircleOutlined />} disabled={saving || templateLocked || calibrationPending || !!draftConflict} loading={saveAction === 'publish'}
								onClick={() => modal.confirm({
									title: official ? '替换当前发布版本？' : '发布这张题卡？',
									content: official ? '将用「' + value.name + '」替换「' + (saved.find(t => t.id === official)?.name || '当前版本') + '」。请用新版本重新创建扫描批次。' : statistics ? '发布后即可扫描并按填涂选项统计。' : '发布后即可直接扫描（无需先设答案），客观题自动批阅将在「答案设置」页面录入答案后自动开始。',
									onOk: () => save(true),
								})}>审查发布</Button>
						</>}
						{(saved.some(t => t.id === value.id) || (value.draft_version ?? 0) > 0 || value.status === 'published') && (
							<Button icon={<HistoryOutlined />} disabled={switchBusy || saving} onClick={() => setHistoryOpen(true)}>
								版本历史
							</Button>
						)}
						{value.external_sheet && isTech && (
							<Button onClick={() => setSpecialDrawerOpen(true)}>
								技术分科
							</Button>
						)}
						{statusMeta.kind === 'published' && !statistics && (
							<Button
								type={hasMissingObjectiveAnswers ? 'primary' : 'default'}
								onClick={() => {
									if (value.external_sheet) {
										setAnswersDrawerOpen(true);
									} else {
										setPane('answers');
									}
								}}
							>
								{hasMissingObjectiveAnswers ? '补设答案' : '答案设置'}
							</Button>
						)}
						{statusMeta.kind === 'published' && onOpenScans && (
							<Button onClick={onOpenScans}>前往扫描</Button>
						)}
						{statusMeta.readOnly && !group?.frozen && !templateLocked && (
							<Button type={hasMissingObjectiveAnswers ? 'default' : 'primary'} icon={<CopyOutlined />} disabled={switchBusy}
								onClick={() => load(duplicateAsDraft(value))}>复制为新草稿</Button>
						)}
						<TemplateLibrary hasVersion={hasVersion} disabled={switchBusy} value={value} dirty={libraryDirty} groupId={groupId}
							onCreated={async template => {
								await Promise.all([templates.reload(), groups.reload()]);
								load(template, true);
							}}
							renderActions={lib => <Dropdown trigger={['click']} disabled={switchBusy} menu={{
								items: [
									...(canExportTemplatePdf(value, groupId)
										? [{
											key: 'export-pdf',
											label: canDirectExportPdf ? '导出正式题卡 PDF' : '链接预览 PDF（正式导出请通知管理员）',
											icon: canDirectExportPdf ? <DownloadOutlined /> : <EyeOutlined />,
											disabled: saving || (!readOnly && !!draftConflict),
											onClick: exportPaper,
										}]
										: []),
									...(canExportTemplatePdf(value, groupId) ? [{type: 'divider' as const}] : []),
									{
										key: 'copy', label: '复制为新草稿', icon: <CopyOutlined />, disabled: !!group?.frozen, onClick: () => load(duplicateAsDraft(value)),
									},
									{
										key: 'lib-save', label: '存入题卡库', disabled: lib.disabled || !lib.canSave, onClick: lib.openSave,
									},
									...(groupId
										? [{
											key: 'new-hub', label: '新建其他版式', icon: <PlusOutlined />, disabled: !!group?.frozen, onClick: backToList,
										}]
										: []),
									{type: 'divider'},
									{
										key: 'delete', label: '删除当前版式', icon: <DeleteOutlined />, danger: true, disabled: !!group?.frozen || (templateLocked && value.id === official), onClick: removeVersion,
									},
								],
							}}><Button disabled={switchBusy} loading={saveAction === 'export'} icon={<DownOutlined />} iconPosition='end'>更多操作</Button></Dropdown>} />
					</Space>
				</div>
			</Card>
			: <TemplateLibrary hasVersion={false} disabled={switchBusy} value={value} dirty={false} groupId={groupId}
				onCreated={async template => {
					await Promise.all([templates.reload(), groups.reload()]);
					load(template, true);
				}}
				renderActions={lib => <TemplateCreateHub
					groupName={group?.name}
					statistics={statistics}
					frozen={!!group?.frozen}
					disabled={switchBusy}
					canStartPaper={canStartPaper}
					canStartCompatible={canStartCompatible}
					calibrationPending={calibrationPending}
					versions={saved}
					officialId={official}
					view={versionView}
					onViewChange={setVersionView}
					onSelect={load}
					onCreateNative={() => load(emptyTemplate(groupId, statistics))}
					onCreatePaper={openPaperCreation}
					onCreateCompatible={chooseCompatibleSource}
					library={lib}
				/>} />)}
		<Modal title='已有题卡兼容制版' open={sourceOpen} okText='开始制版' onCancel={() => setSourceOpen(false)}
			okButtonProps={{disabled: switchBusy || !canStartCompatible}}
			onOk={() => {
				setSourceOpen(false);
				load(externalTemplate(groupId || value.group_id, source, group?.name, statistics));
			}}>
			<Form layout='vertical'>
				<Form.Item label='样张来源'>
					<Radio.Group aria-label='样张来源' value={source} onChange={e => setSource(e.target.value)}>
						<Space direction='vertical' size={12}>
							{compatibleSourceOptions.map(option => <Radio key={option.value} value={option.value}>
								{option.label} <Text type='secondary'>{option.value === 'blank' ? '未填写的 PDF 或扫描件，支持导出同版打印稿' : '已填写的扫描件，可合用多张同面样张识读'}</Text>
							</Radio>)}
						</Space>
					</Radio.Group>
				</Form.Item>
			</Form>
		</Modal>
		<Modal title='统计题卡基础设置' open={paperSettingsOpen} okText='复制提示词' onCancel={() => setPaperSettingsOpen(false)}
			okButtonProps={{disabled: switchBusy || calibrationPending || !canStartPaper}}
			onOk={() => {
				setPaperSettingsOpen(false);
				void startPaperAi(paperCandidateEnabled);
			}}>
			<Form layout='vertical'>
				<StatisticsCandidateSetting enabled={paperCandidateEnabled} onChange={setPaperCandidateEnabled} />
			</Form>
		</Modal>
		<Modal title='原卷制卡提示词' open={!!paperPrompt} width={680} footer={null}
			onCancel={() => setPaperPrompt('')}>
			<Typography.Paragraph>全选复制提示词，连同原卷发给外部 AI。</Typography.Paragraph>
			<Input.TextArea rows={10} readOnly value={paperPrompt} />
		</Modal>
		{ready && <>
			{(paperSession || paperAi.error) && <Card size='small' title='原卷生成题卡'>
				<Space direction='vertical' size={8}>
					{paperSession && <>
						<Space wrap size={6}>
							<Tag color={paperSession.status === 'applied' ? 'green' : paperAwaiting ? 'processing' : 'default'}>
								{paperSession.status === 'applied'
									? '草稿已生成'
									: paperSession.status === 'expired'
										? '任务已过期'
										: paperSession.status === 'cancelled' ? '任务已结束' : paperAuthorizedUntil ? '等待 AI 提交' : '待授权'}
							</Tag>
							{paperSessionOpen && paperAuthorizedUntil && <Text type='secondary'>授权有效至 {paperAuthorizedUntil}</Text>}
						</Space>
						{paperAwaiting && <Text>将原卷（PDF、Word 或按页图片）与提示词一起发给支持 HTTP 请求的外部 AI，在自动打开的浏览器页面或授权链接中确认授权。结果会自动显示在这里。</Text>}
						{paperSession.status === 'applied' && <Text>{statistics ? '请在画布核对题号和填涂选项。' : '请在画布核对题号、分值和作答区。'}</Text>}
						{paperSessionStale && <Text type='secondary'>可用「AI 修改草稿」继续编辑当前草稿。</Text>}
						{paperSession.message && <Alert type={paperSession.status === 'applied' ? 'warning' : 'info'} showIcon message={paperSession.message} />}
						{paperSessionOpen && <Space wrap>
							{!paperSessionStale && <Button icon={<CopyOutlined />} disabled={saving}
								onClick={() => void copyPaperPrompt(paperSession)}>
								{paperSession.status === 'applied' ? '复制续改提示词' : '复制提示词'}
							</Button>}
							{paperAuthorizedUntil && <Button disabled={saving} onClick={() => void stopPaperSession('revoke')}>撤销授权</Button>}
							<Popconfirm title='结束此制卡任务？' onConfirm={() => stopPaperSession('close')}>
								<Button disabled={saving}>结束任务</Button>
							</Popconfirm>
						</Space>}
					</>}
					{paperAi.error && <Alert type='warning' showIcon message={paperAi.error} />}
				</Space>
			</Card>}
			{draftConflict
				? <DraftConflictReview conflicts={saver.conflicts(draftConflict)} disabled={switchBusy}
					onResolve={choices => acceptAiDraft(draftConflict, choices)} />
				: saver.error
					? <div className='template-compact-alert is-error'><span>草稿未保存：{saver.error}</span><Space size={6}><Button size='small' onClick={() => void flushWithLatest().catch(() => {})}>重试保存</Button><Button size='small' onClick={async () => {
						try {
							const latest = await latestDraft(value.id);
							if (latest && (latest.draft_version ?? 0) > (saver.value.draft_version ?? 0)) {
								acceptAiDraft(latest);
							} else {
								message.info('服务器暂无更新，可重试保存');
							}
						} catch (error) {
							message.error((error as Error).message);
						}
					}}>核对版本</Button></Space></div>
					: layoutError ? <div className='template-compact-alert is-warn'><span>排版提示：{layoutError}</span><Button size='small' disabled={editDisabled || layoutBusy} onClick={() => void arrange(saver.value).catch(error => setLayoutError((error as Error).message))}>重新排版</Button></div> : banner && <div className='template-compact-alert is-info'><span>{banner.message}</span><Space size={6}>{banner.switchDraft && <Button size='small' type='primary' disabled={switchBusy} onClick={() => load(banner.switchDraft!)}>编辑草稿</Button>}{banner.switchOfficial && <Button size='small' type='primary' disabled={switchBusy} onClick={() => load(banner.switchOfficial!)}>切回发布版</Button>}{banner.canCopyDraft && !banner.switchDraft && !group?.frozen && <Button size='small' disabled={switchBusy} onClick={() => load(duplicateAsDraft(value))}>复制为新草稿</Button>}</Space></div>}
			{value.external_sheet
				? <CompatibleTemplateEditor key={value.id + ':' + statusMeta.label} value={value} disabled={saving} persistedVersion={persistedVersion}
					readOnly={readOnly} change={patch => {
						if (saver.value.id === value.id) {
							change(patch);
						}
					}}
					flush={() => saver.value.id === value.id ? flushWithLatest() : Promise.reject(new Error('版式已切换'))}
					settings={id => select(id, true)} onCalibrationPendingChange={setCalibrationPending}
					persistAiDraft={persistAiDraft} acceptAiDraft={acceptAiDraft} />
				: <div className={`template-workbench${collapsedConfig ? ' is-collapsed-config' : wideConfig ? ' is-wide-config' : ''}`}>
					<Card className='template-config'><Tabs tabBarGutter={12} activeKey={pane} onChange={key => {
						setEditing(null);
						setPane(key);
						setForbiddenMode(false);
						setDraw(false);
						if (key === 'subjective' && question?.type !== 'subjective') {
							setQuestionId(subjective[0]?.id || '');
						}
					}} tabBarExtraContent={{right: <Button size='small' type='text' icon={wideConfig ? <ShrinkOutlined /> : <ExpandAltOutlined />} onClick={() => setWideConfig(v => !v)}>{wideConfig ? '常规栏' : '加宽面板'}</Button>}} items={[
						{key: 'setup', label: statistics ? '基础设置' : '底版', children: setup},
						{key: 'layout', label: '版面', children: <TemplateLayoutPanel value={value} disabled={editDisabled} statistics={statistics} onChange={patch => change(patch)} />},
						{
							key: 'objective', label: '选择题', children: <ObjectiveEditor value={value} page={page} readOnly={editDisabled} selected={questionId} selectedGroup={selectedGroupId} onChangeTemplate={patch => change(patch)} onSelect={(id, targetPage) => select(id, false, targetPage)} onSelectGroup={(gid, targetPage) => {
								setSelectedGroupId(gid);
								if (targetPage) {
									setPage(targetPage);
								}
							}} onEdit={id => select(id, true)} />,
						},
						...(!statistics
							? [{
								key: 'subjective', label: '主观题', children: <SubjectiveEditor template={value} page={page} readOnly={editDisabled} saving={saving} layoutBusy={layoutBusy} selectedId={questionId} mergeIds={mergeIds} onChangeMergeIds={setMergeIds} onChangeTemplate={change} onSelectQuestion={(id, targetPage) => {
									setEditing(null);
									setQuestionId(id);
									setDraw(false);
									if (targetPage) {
										setPage(targetPage);
									}
								}} onOpenSettings={id => select(id, true)} onEditRegionText={(qid, rIdx) => {
									const targetQ = value.questions.find(item => item.id === qid);
									const targetReg = targetQ?.regions[rIdx];
									if (targetReg) {
										setPage(targetReg.page);
									}

									editText({kind: 'question', id: qid, index: rIdx});
								}} onOpenAddModal={() => setAddSubOpen(true)} onCombineGroup={combine} onArrangeLayout={() => void arrange(saver.value).catch(error => setLayoutError((error as Error).message))} onDrawRegion={qid => {
									setQuestionId(qid);
									setForbiddenMode(false);
									setDraw(true);
								}} />,
							}]
							: []),
						...(!statistics && isTech
							? [{
								key: 'special',
								label: (
									<Space size={4}>
										<span>技术分科</span>
									</Space>
								),
								children: <SubjectSpecialSettings template={value} readOnly={editDisabled} onChange={subject_sections => change({subject_sections})} />,
							}]
							: []),
						...(!statistics
							? [{
								key: 'answers',
								label: <Space size={4}><span>设答案</span><AnswerStatusTag template={value} compact /></Space>,
								children: !readOnly
									? (
										<AnswerKeyPanel mode='local' compact template={value} readOnly={saving} onChangeTemplate={patch => change(patch)} />
									)
									: (
										<AnswerKeyPanel
											mode='server'
											compact
											template={value}
											frozen={!!group?.frozen}
											canEdit={!group?.frozen && (value.status === 'published' || value.status === 'superseded')}
											onOpenScans={onOpenScans}
											onSaved={async () => {
												const next = await request<Template[]>(versionsPath, {cache: 'no-store'});
												const t = next.find(item => item.id === value.id);
												if (t) {
													saver.load(t);
												}

												await Promise.all([templates.reload(), groups.reload()]);
												announceChanges(['templates', 'groups', 'analysis', 'workflow']);
											}}
										/>
									),
							}]
							: []),
						{
							key: 'notes', label: '版面文字', children: <div className='editor-section'>
								<Button size='small' type='primary' icon={<PlusOutlined />} disabled={editDisabled} onClick={() => {
									const added = initialNoteRegion(value, page);
									change({print_notes: [...notes, added]});
									setNoteId(added.id);
									editText({kind: 'note', id: added.id, index: 0});
								}}>添加版面文字</Button>
								<Text type='secondary' style={{fontSize: 12}}>版面文字横向占满所属栏、高度自动修剪。默认为「叠加态」，位于最顶层且不影响答题区；可按需切回独立占位。</Text>
								{!!notes.filter(n => n.page === page).length && <Select aria-label='当前面的文字框' placeholder='选择文字框' value={note?.id} onChange={id => {
									setEditing(null);
									setNoteId(id);
								}} options={notes.filter(n => n.page === page).map((n, i) => {
									const preview = new DOMParser().parseFromString(n.html, 'text/html').body.textContent?.trim().slice(0, 30) || ('文字框 ' + (i + 1));
									return {value: n.id, label: (isOverlayNote(n) ? '[叠加] ' : '[占位] ') + preview};
								})}/>}
								{note && <>
									<div className='note-overlay-box'>
										<div className='note-overlay-row'>
											<span>叠加态（默认最顶层）</span>
											<Switch size='small' aria-label='版面文字叠加态' disabled={editDisabled} checked={isOverlayNote(note)} onChange={overlay => {
												const nextNotes = notes.map(n => n.id === note.id ? {...n, overlay} : n);
												const normalized = uniformSubjectiveWidths({...value, print_notes: nextNotes});
												change({print_notes: normalized.print_notes});
											}}/>
										</div>
										<Text type='secondary' style={{fontSize: 11.5}}>{isOverlayNote(note) ? '处于最顶层且不影响答题区，可随意拖动覆盖。' : '独立占位：自动排版会避让此文字框。'}</Text>
									</div>
									<Button disabled={editDisabled} onClick={() => editText({kind: 'note', id: note.id, index: 0})}>在题卡上编辑文字</Button>
									<Button danger disabled={editDisabled} onClick={() => {
										change({print_notes: notes.filter(n => n.id !== note.id)});
										setNoteId('');
									}}>删除文字框</Button>
								</>}
							</div>,
						},
					]} /></Card>
					<Card className='template-preview' title={<Space size={8}><Button size='small' type='text' onClick={() => setCollapsedConfig(v => !v)}>{collapsedConfig ? '展开左侧面板' : '收起面板'}</Button><span>{pane === 'notes' ? '文字排版网格' : '题卡画布'}</span></Space>} extra={<Space wrap><Radio.Group size='small' value={page} onChange={event => {
						setEditing(null);
						setPage(event.target.value);
					}} options={Array.from({length: value.sides}, (_, i) => ({label: i === 0 ? '正面' : '背面', value: i + 1}))} />{!editDisabled && pane !== 'notes' && pane !== 'objective' && pane !== 'answers' && pane !== 'special' && pane !== 'layout' && <Radio.Group size='small' value={forbiddenMode ? 'forbidden' : draw ? 'draw' : 'move'} onChange={event => {
						setEditing(null);
						setForbiddenMode(event.target.value === 'forbidden');
						setDraw(event.target.value === 'draw');
					}} options={[{label: '移动位置', value: 'move'}, ...(pane === 'subjective' ? [{label: '框选题区', value: 'draw'}] : []), ...(pane === 'setup' ? [{label: '禁答区', value: 'forbidden'}] : [])]} />}</Space>}>
						<Paper editing={editing} onEdit={editText} onTextChange={updateText} onApplyMeta={updateTextMeta} noteMode={pane === 'notes'} bgMode={pane === 'setup' && !forbiddenMode} selectedNote={noteId} onNoteSelect={id => {
							setNoteId(id);
							const n = notes.find(item => item.id === id);
							if (n) {
								setPage(n.page);
							}
						}} onNoteRegion={(region, id) => {
							if (id) {
								change({print_notes: notes.map(n => n.id === id ? {...n, ...region} : n)});
								return;
							}

							const added = {
								...region, id: crypto.randomUUID(), html: '', overlay: true,
							};
							change({print_notes: [...notes, added]});
							setNoteId(added.id);
							editText({kind: 'note', id: added.id, index: 0});
						}} onNoteUpdate={(id, patch) => {
							const nextNotes = notes.map(n => n.id === id ? {...n, ...patch} : n);
							const normalized = uniformSubjectiveWidths({...value, print_notes: nextNotes});
							change({print_notes: normalized.print_notes});
						}} onAutoFix={() => {
							const res = autoResolveTemplateIssues(saver.value);
							lastLayout.current = subjectiveLayoutKey(res.template);
							change({
								questions: res.template.questions, objective_groups: res.template.objective_groups, print_notes: res.template.print_notes, forbidden_regions: res.template.forbidden_regions,
							});
							setLayoutError('');
							message.success(res.summary.length ? `已自动处理：${res.summary.join('，')}` : '已同步全部题区尺寸与顺序');
						}} onBackgroundBox={(p, box) => change({background_boxes: {...value.background_boxes, [String(p)]: box}})} onQuestionImageBox={(id, box, regionIndex) => change({questions: value.questions.map(q => q.id === id ? (regionIndex !== undefined && q.regions[regionIndex] ? updateRegionConfig(q, regionIndex, {image_box: box}) : {...q, image_box: box}) : q)})} value={value} page={page} selected={questionId} selectedGroup={selectedGroupId} onSelectGroup={(gid, targetPage) => {
							setEditing(null);
							setSelectedGroupId(gid);
							setPane('objective');
							setForbiddenMode(false);
							setDraw(false);
							if (targetPage) {
								setPage(targetPage);
							}
						}} onMoveObjectiveGroup={(gid, target) => {
							const moved = moveObjectiveGroup(saver.value, gid, target);
							change({objective_groups: moved.objective_groups, questions: moved.questions});
						}} draw={draw && !forbiddenMode && !question?.parts && !question?.print_parts} forbiddenMode={forbiddenMode} onForbidden={forbidden_regions => change({forbidden_regions})} readOnly={editDisabled} onSelect={(id, targetPage) => {
							setQuestionId(id);
							const q = value.questions.find(q => q.id === id);
							if (q) {
								setPane(q.type === 'subjective' ? 'subjective' : 'objective');
								if (q.choice_group) {
									setSelectedGroupId(q.choice_group);
								}
							}

							if (targetPage) {
								setPage(targetPage);
							}
						}} onRegion={(id, region, index) => change({questions: value.questions.map(q => q.id === id ? {...q, regions: index === undefined ? [...q.regions, q.type === 'subjective' ? createFreshSubjectiveRegion(region) : region] : q.regions.map((r, i) => i === index ? region : r)} : q)})} onQuestionRegions={(id, regions) => change({questions: value.questions.map(q => q.id === id ? {...q, regions} : q)})} onBatchRegions={updates => {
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
						}} />
						{!editDisabled && !editing && pane !== 'notes' && <Text type='secondary' className='preview-selection'>{pane === 'answers' ? '在左侧「设答案」页签录入或补设标准答案，或点击「暂不设置」直接扫描。' : pane === 'special' ? '在左侧「技术分科」页签为信息技术与通用技术分配题号。' : pane === 'layout' ? '在左侧「版面」选项卡统一调整标题、版面文字、题号与主观题字体字号。' : forbiddenMode ? '拖动框选或移动禁答区。' : draw ? (question ? `当前第 ${question.number} 题 · 在画布拖动添加答题区` : '先选题目再拖动框选') : '直接拖动选择题组、主观题或版面文字移动，双击文字即可编辑。'}</Text>}
					</Card>
				</div>}
			{value.external_sheet && isTech && (
				<Drawer title='技术分科' width={480} open={specialDrawerOpen} onClose={() => setSpecialDrawerOpen(false)}>
					<SubjectSpecialSettings template={value} readOnly={editDisabled} onChange={subject_sections => change({subject_sections})} />
				</Drawer>
			)}
			{value.external_sheet && !statistics && (
				<Drawer title='设答案' width={640} open={answersDrawerOpen} onClose={() => {
					if (window.confirm('确定关闭设答案？请先保存需要保留的修改。')) {
						setAnswersDrawerOpen(false);
					}
				}}>
					{!readOnly
						? (
							<AnswerKeyPanel mode='local' compact template={value} readOnly={saving} onChangeTemplate={patch => change(patch)} />
						)
						: (
							<AnswerKeyPanel
								mode='server'
								compact
								template={value}
								frozen={!!group?.frozen}
								canEdit={!group?.frozen && (value.status === 'published' || value.status === 'superseded')}
								onOpenScans={onOpenScans}
								onSaved={async () => {
									const next = await request<Template[]>(versionsPath, {cache: 'no-store'});
									const t = next.find(item => item.id === value.id);
									if (t) {
										saver.load(t);
									}

									await Promise.all([templates.reload(), groups.reload()]);
									announceChanges(['templates', 'groups', 'analysis', 'workflow']);
								}}
							/>
						)}
				</Drawer>
			)}
			<AddSubjectiveModal open={addSubOpen} template={value} page={page} onCancel={() => setAddSubOpen(false)} onConfirm={handleCreateSubjective} />
			<QuestionSettings template={value} onText={() => {
				if (!question?.regions.length) {
					return;
				}

				const index = Math.max(0, question.regions.findIndex(r => r.page === page));
				setPage(question.regions[index].page);
				editText({kind: 'question', id: question.id, index});
			}} onSplit={() => {
				if (!question?.parts && !question?.group_items?.length) {
					return;
				}

				change({questions: value.questions.flatMap(q => q.id === question.id ? splitQuestions(q) : [q])});
				setSettingsOpen(false);
				setMergeIds([]);
			}} question={question} open={settingsOpen} readOnly={editDisabled} onClose={() => setSettingsOpen(false)} onChange={patchQuestion} onDraw={() => {
				setForbiddenMode(false);
				setDraw(true);
				setSettingsOpen(false);
			}} onDelete={() => {
				if (!question) {
					return;
				}

				change({questions: value.questions.filter(q => q.id !== question.id)});
				setQuestionId('');
				setSettingsOpen(false);
			}} />
			<TemplateVersionHistoryDrawer
				open={historyOpen}
				onClose={() => setHistoryOpen(false)}
				scope='exam'
				identifier={saved.some(t => t.id === value.id) || (value.draft_version ?? 0) > 0 || value.status === 'published' ? value.id : undefined}
				canCreateSnapshot={!group?.frozen && (saved.some(t => t.id === value.id) || (value.draft_version ?? 0) > 0 || value.status === 'published')}
				canRestoreInPlace={!readOnly && !group?.frozen && (value.status ?? 'draft') === 'draft'}
				canRestoreAsNewDraft={!group?.frozen && (value.status === 'published' || value.status === 'superseded')}
				baseVersion={value.draft_version ?? 0}
				dirty={!readOnly && dirty}
				onRestored={async res => {
					const result = res as {mode?: string; template?: Template};
					if (result?.template) {
						showVersion(result.template, false);
						if (result.mode === 'as_new_draft') {
							onVersionChange?.(result.template.id, false);
						}
					}

					await Promise.all([templates.reload(), groups.reload()]);
				}}
			/>
		</>}
	</div>;
}
