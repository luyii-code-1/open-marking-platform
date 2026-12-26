import type {Row, Template} from './api';

export const groupSections = [
	['overview', '工作台'],
	['template', '制版工作台'],
	['answers', '答案设置'],
	['roster', '应考名单'],
	['scans', '扫描与答卷'],
	['marking', '阅卷分配'],
	['exceptions', '异常核查'],
	['results', '成绩'],
	['conversions', '赋分'],
] as const;
export type ProjectArchiveFilter = 'current' | 'archived' | 'all';
export const projectArchiveFilters: {value: ProjectArchiveFilter; label: string}[] = [
	{value: 'current', label: '已完成 / 进行中'},
	{value: 'archived', label: '已归档'},
	{value: 'all', label: '全部'},
];
export function matchesProjectArchive(filter: ProjectArchiveFilter, archived: boolean) {
	return filter === 'all' || (filter === 'archived') === archived;
}

export const examStatuses = {
	archived: {label: '已归档', color: 'default', order: 3},
	in_progress: {label: '进行中', color: 'processing', order: 1},
	completed: {label: '已完成', color: 'default', order: 2},
} as const;
export function examStatusMeta(value?: string) {
	return examStatuses[value as keyof typeof examStatuses] ?? examStatuses.in_progress;
}

export function defaultTemplateVersion(versions: Template[], publishedId?: string) {
	return versions.find(version => version.id === publishedId && version.status === 'published')
		?? versions.find(version => version.status === 'draft');
}

export type GroupSection = typeof groupSections[number][0];
export type ExamLocation = {projectId?: string; subjectId?: string; gradeId?: string; groupId?: string; section?: string; versionId?: string; scanTab?: 'correct' | 'sheets'; correction?: CorrectionTarget; exceptionTab?: 'anomalies' | 'objective'; submissionId?: string};
export const unassignedGrade = 'unassigned';
export const cardName = (group: Row, subject?: Row) => group.is_default || group.name === 'Default' ? `${subject?.name || ''}题卡` : group.name;
export function groupGradeIds(group: Row): string[] {
	return group.grade_ids?.length ? group.grade_ids : group.grade_id ? [group.grade_id] : [];
}

export function groupInGrade(group: Row, gradeId?: string) {
	const ids = groupGradeIds(group);
	return gradeId === unassignedGrade ? !ids.length : !!gradeId && ids.includes(gradeId);
}

export function cardScopeLabel(group?: Row, subjects: Row[] = [], projects: Row[] = [], grades: Row[] = []) {
	if (!group) {
		return '—';
	}

	const subject = subjects.find(s => s.id === group.subject_id);
	const project = projects.find(p => p.id === subject?.project_id);
	const grade = groupGradeIds(group).map(id => grades.find(g => g.id === id)?.name).filter(Boolean).join('、')
		|| group.grade_name || (group.grade_id ? '' : '待设置年级');
	return [project?.name, subject?.name, grade, cardName(group, subject)].filter(Boolean).join(' / ');
}

const activeProjectKey = 'omp-active-project',
	activeGroupKey = 'omp-active-group';
export function setExamContextOwner(userId: string) {
	try {
		const storage = globalThis.sessionStorage;
		if (!storage || storage.getItem('omp-context-owner') === userId) {
			return;
		}

		storage.removeItem(activeProjectKey);
		storage.removeItem(activeGroupKey);
		if (userId) {
			storage.setItem('omp-context-owner', userId);
		} else {
			storage.removeItem('omp-context-owner');
		}
	} catch {}
}

export function rememberExamContext(context: {projectId?: string; groupId?: string}) {
	try {
		if (context.projectId !== undefined) {
			if (context.projectId !== (globalThis.sessionStorage?.getItem(activeProjectKey) || '')) {
				globalThis.sessionStorage?.removeItem(activeGroupKey);
			}

			if (context.projectId) {
				globalThis.sessionStorage?.setItem(activeProjectKey, context.projectId);
			} else {
				globalThis.sessionStorage?.removeItem(activeProjectKey);
			}
		}

		if (context.groupId !== undefined) {
			if (context.groupId) {
				globalThis.sessionStorage?.setItem(activeGroupKey, context.groupId);
			} else {
				globalThis.sessionStorage?.removeItem(activeGroupKey);
			}
		}
	} catch {}
}

export function readExamContext(): {projectId: string; groupId: string} {
	try {
		return {
			projectId: globalThis.sessionStorage?.getItem(activeProjectKey) || '',
			groupId: globalThis.sessionStorage?.getItem(activeGroupKey) || '',
		};
	} catch {
		return {projectId: '', groupId: ''};
	}
}

export type CorrectionTarget = {batchId?: string; submissionId?: string; pageId?: string};
export function subjectGrades(subject: Row, groups: Row[], grades: Row[] = []): Row[] {
	const children = groups.filter(g => g.subject_id === subject.id);
	const bindingGrades = Object.keys(subject.grade_conversions || {});
	const ids = [...new Set([...(subject.grade_ids || []), ...children.flatMap(g => groupGradeIds(g).length ? groupGradeIds(g) : [unassignedGrade]), ...bindingGrades])] as string[];
	return ids.map(id => ({id, name: id === unassignedGrade ? '待设置年级' : grades.find(g => g.id === id)?.name || children.find(g => g.grade_id === id)?.grade_name || '年级', count: children.filter(g => groupInGrade(g, id)).length}));
}

const lessonScopeKeys = ['project', 'grade', 'cls', 'card'] as const;
export type LessonScope = Partial<Record<typeof lessonScopeKeys[number], string>>;
const apiDocsPaths = ['/docs', '/redoc', '/openapi.json', '/api/card/docs', '/api/card/redoc', '/api/card/openapi.json'] as const;
export type ApiDocsPath = typeof apiDocsPaths[number];
export type WorkbenchLocation = {
	sheetKey?: string;
	pageId?: string;
	exceptionId?: string;
	batchId?: string;
	view?: 'pending' | 'admitted' | 'all';
	returnHash?: string;
};
export type ResultView = 'class' | 'compare' | 'export' | 'details' | 'combined';
export type Location = ExamLocation & {page: string; templateId?: string; questionId?: string; lessonScope?: LessonScope; lessonCard?: string; reviewProject?: string; resultProjectId?: string; resultGroupId?: string; resultClassId?: string; resultAverages?: boolean; resultView?: ResultView; scannerLogDeviceId?: string; apiDocs?: ApiDocsPath; assistantUserCode?: string; auditObjectId?: string; returnHash?: string; workbench?: WorkbenchLocation};

export function apiDocsLoginPath(target: ApiDocsPath) {
	return `#/login?${new URLSearchParams({apiDocs: target})}`;
}

export function normalizeAssistantUserCode(value: string): string | undefined {
	const match = /^([BCDFGHJKLMNPQRSTVWXYZ]{4})-?([BCDFGHJKLMNPQRSTVWXYZ]{4})$/i.exec(value.trim());
	return match ? `${match[1]}-${match[2]}`.toUpperCase() : undefined;
}

export function assistantOAuthPath(userCode?: string) {
	const code = userCode && normalizeAssistantUserCode(userCode);
	return '#/assistant-oauth' + (code ? '?' + new URLSearchParams({code}) : '');
}

function scopedPath(page: 'lesson' | 'results', scope: LessonScope, context?: string) {
	const params = new URLSearchParams();
	for (const key of lessonScopeKeys) {
		const value = scope[key];
		if (value) {
			params.set(key, value);
		}
	}

	if (context) {
		params.set(page === 'lesson' ? 'reviewProject' : 'lessonCard', context);
	}

	return '#/' + page + (params.size ? '?' + params.toString() : '');
}

export function lessonPath(scope: LessonScope = {}, reviewProject?: string) {
	return scopedPath('lesson', scope, reviewProject);
}

export function classResultsPath(scope: LessonScope = {}, lessonCard?: string) {
	return scopedPath('results', scope, lessonCard);
}

export function examResultsPath(projectId?: string, groupId?: string, averages = false, classId?: string) {
	const path = projectId ? '#/results/exams/' + encodeURIComponent(projectId) : '#/results';
	return projectId && groupId ? path + '/cards/' + encodeURIComponent(groupId) + (averages ? '/averages' : '') + (classId ? '?' + new URLSearchParams({cls: classId}) : '') : path;
}

export function resultViewPath(view: ResultView, projectId?: string, classId?: string) {
	if (projectId && (view === 'details' || view === 'combined')) {
		return examResultsPath(projectId) + '/' + view + (classId ? '?' + new URLSearchParams({cls: classId}) : '');
	}

	return '#/results/' + view;
}

export function markingPath(projectId?: string, templateId?: string, questionId?: string) {
	let path = '#/marking';
	if (projectId) {
		path += '/projects/' + encodeURIComponent(projectId);
	}

	if (templateId && questionId) {
		path += '/review/' + encodeURIComponent(templateId) + '/' + encodeURIComponent(questionId);
	}

	return path;
}

export function scannerPath(logDeviceId?: string) {
	return logDeviceId ? `#/scanner/devices/${encodeURIComponent(logDeviceId)}/logs` : '#/scanner';
}

function sanitizeReturnHash(raw?: string): string | undefined {
	if (!raw || !raw.startsWith('#/')) {
		return undefined;
	}

	if (raw.startsWith('#/paper-workbench') || raw.startsWith('#/exceptions') || raw.startsWith('#/objective-review')) {
		return undefined;
	}

	return raw;
}

export function exceptionsPath(options: {
	tab?: 'anomalies' | 'objective';
	projectId?: string;
	groupId?: string;
	submissionId?: string;
	returnHash?: string;
} = {}) {
	const params = new URLSearchParams();
	if (options.tab === 'objective') {
		params.set('tab', 'objective');
	}

	if (options.projectId) {
		params.set('project', options.projectId);
	}

	if (options.groupId) {
		params.set('group', options.groupId);
	}

	if (options.submissionId) {
		params.set('submission', options.submissionId);
	}

	const safeReturn = sanitizeReturnHash(options.returnHash);
	if (safeReturn) {
		params.set('return', safeReturn);
	}

	return '#/exceptions' + (params.size ? `?${params}` : '');
}

export function objectiveReviewPath(
	groupId?: string,
	submissionId?: string,
	options?: {projectId?: string; returnHash?: string},
) {
	return exceptionsPath({
		tab: 'objective',
		projectId: options?.projectId,
		groupId,
		submissionId,
		returnHash: options?.returnHash,
	});
}

export function paperWorkbenchPath(options: {
	projectId?: string;
	groupId?: string;
	sheetKey?: string;
	pageId?: string;
	exceptionId?: string;
	submissionId?: string;
	batchId?: string;
	view?: 'pending' | 'admitted' | 'all';
	returnHash?: string;
} = {}) {
	const params = new URLSearchParams();
	if (options.projectId) {
		params.set('project', options.projectId);
	}

	if (options.groupId) {
		params.set('group', options.groupId);
	}

	if (options.sheetKey) {
		params.set('sheet', options.sheetKey);
	}

	if (options.pageId) {
		params.set('page', options.pageId);
	}

	if (options.exceptionId) {
		params.set('exception', options.exceptionId);
	}

	if (options.submissionId) {
		params.set('submission', options.submissionId);
	}

	if (options.batchId) {
		params.set('batch', options.batchId);
	}

	if (options.view && options.view !== 'pending') {
		params.set('view', options.view);
	}

	if (options.returnHash && options.returnHash.startsWith('#/') && !options.returnHash.startsWith('#/paper-workbench')) {
		params.set('return', options.returnHash);
	}

	return '#/paper-workbench' + (params.size ? `?${params}` : '');
}

const pages = new Set(['dashboard', 'scanner', 'subject-catalog', 'electives', 'exams', 'teacher-templates', 'marking', 'exceptions', 'paper-workbench', 'objective-review', 'results', 'lesson', 'people', 'conversions', 'settings', 'account', 'about', 'login', 'archives', 'exam-progress', 'site-traffic', 'assistant-oauth']);
export const trafficViews = ['overview', 'traffic', 'accounts', 'events', 'performance', 'review'] as const;
export type TrafficView = typeof trafficViews[number];
export function trafficView(section?: string): TrafficView {
	return trafficViews.find(view => view === section) ?? 'overview';
}

export function examPath(location: ExamLocation = {}) {
	const {projectId, subjectId, gradeId, groupId, section, versionId} = location;
	let path = '#/exams';
	if (!projectId) {
		return path;
	}

	path += '/' + encodeURIComponent(projectId);
	if (subjectId) {
		path += '/subjects/' + encodeURIComponent(subjectId);
	}

	if (subjectId && gradeId) {
		path += '/grades/' + encodeURIComponent(gradeId);
	}

	if (subjectId && groupId) {
		path += (gradeId ? '/cards/' : '/groups/') + encodeURIComponent(groupId);
	}

	if (section && section !== 'overview') {
		path += '/' + encodeURIComponent(section);
	}

	if (subjectId && groupId && section === 'template' && versionId) {
		path += '/' + encodeURIComponent(versionId);
	}

	if (groupId && section === 'exceptions' && location.exceptionTab === 'objective') {
		path += '?tab=objective';
	}

	if (groupId && section === 'scans' && location.scanTab === 'sheets') {
		path += '/sheets';
	} else if (groupId && section === 'scans' && location.scanTab === 'correct') {
		path += '/correct';
		const params = new URLSearchParams();
		const target = location.correction;
		if (target?.batchId) {
			params.set('batch', target.batchId);
		}

		if (target?.pageId) {
			params.set('page', target.pageId);
		}

		if (target?.submissionId) {
			params.set('submission', target.submissionId);
		}

		if (params.size) {
			path += '?' + params.toString();
		}
	}

	return path;
}

export function examProgressPath(projectId?: string) {
	return projectId ? '#/exam-progress/' + encodeURIComponent(projectId) : '#/exam-progress';
}

export function readLocation(hash: string): Location {
	try {
		const [route, query] = hash.split('?', 2);
		const parts = route.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
		const page = parts[0] || 'dashboard';
		if (!pages.has(page)) {
			return {page: 'dashboard'};
		}

		if (page === 'assistant-oauth') {
			if (parts.length !== 1) {
				return {page: 'dashboard'};
			}

			const codes = new URLSearchParams(query).getAll('code');
			const assistantUserCode = codes.length === 1 ? normalizeAssistantUserCode(codes[0]) : undefined;
			return assistantUserCode ? {page, assistantUserCode} : {page};
		}

		if (page === 'results' && parts[1] === 'exams') {
			if (parts.length === 3) {
				return {page, resultProjectId: parts[2]};
			}

			if (parts.length === 4 && parts[3] === 'combined') {
				const resultClassId = new URLSearchParams(query).get('cls');
				return {
					page, resultProjectId: parts[2], resultView: 'combined', ...(resultClassId ? {resultClassId} : {}),
				};
			}

			if (parts.length === 4 && parts[3] === 'details') {
				return {page, resultProjectId: parts[2], resultView: 'details'};
			}

			if (parts[3] === 'cards' && (parts.length === 5 || (parts.length === 6 && parts[5] === 'averages'))) {
				const resultClassId = new URLSearchParams(query).get('cls');
				return {
					page, resultProjectId: parts[2], resultGroupId: parts[4],
					...(parts.length === 6 ? {resultAverages: true} : {}),
					...(resultClassId ? {resultClassId} : {}),
				};
			}

			return {page};
		}

		if (page === 'results' && parts.length === 2 && ['class', 'compare', 'export'].includes(parts[1])) {
			return {page, resultView: parts[1] as ResultView};
		}

		if ((page === 'lesson' || page === 'results') && query) {
			const params = new URLSearchParams(query),
				lessonScope: LessonScope = {};
			for (const key of lessonScopeKeys) {
				const id = params.get(key);
				if (id) {
					lessonScope[key] = id;
				}
			}

			const contextKey = page === 'lesson' ? 'reviewProject' : 'lessonCard';
			const context = params.get(contextKey);
			return context ? {page, lessonScope, [contextKey]: context} : {page, lessonScope};
		}

		if (page === 'login') {
			const targets = new URLSearchParams(query).getAll('apiDocs');
			const validLoginRoute = parts.length === 1 || (parts.length === 2 && ['admin', 'marking'].includes(parts[1]));
			const apiDocs = validLoginRoute && targets.length === 1 ? apiDocsPaths.find(path => path === targets[0]) : undefined;
			return apiDocs ? {page, apiDocs} : {page};
		}

		if (page === 'scanner' && parts.length === 4 && parts[1] === 'devices' && parts[3] === 'logs') {
			return {page, scannerLogDeviceId: parts[2]};
		}

		if (page === 'marking' && parts[1] === 'review' && parts[2] && parts[3]) {
			return {page, templateId: parts[2], questionId: parts[3]};
		}

		if (page === 'marking' && parts[1] === 'projects' && parts[2]) {
			const project = {page, projectId: parts[2]};
			return parts[3] === 'review' && parts[4] && parts[5]
				? {...project, templateId: parts[4], questionId: parts[5]}
				: project;
		}

		if (page === 'people' && ['users', 'grades', 'classes', 'teaching', 'students', 'tags'].includes(parts[1])) {
			return {page, section: parts[1]};
		}

		if (page === 'account' && parts.length === 2 && ['password', 'passkeys'].includes(parts[1])) {
			return {page, section: parts[1]};
		}

		if (page === 'site-traffic') {
			return {page, section: trafficView(parts[1])};
		}

		if (page === 'exam-progress') {
			return {page, projectId: parts[1]};
		}

		if (page === 'exams' && parts[1] && parts[2] === 'progress') {
			return {page, projectId: parts[1], section: 'progress'};
		}

		if (page === 'settings' && parts[1] === 'site-traffic') {
			return {page: 'site-traffic', section: 'overview'};
		}

		if (page === 'settings' && ['login', 'title', 'domain', 'feedback', 'messages', 'api', 'oauth', 'devices', 'storage', 'space', 'backups', 'maintenance', 'review-chat', 'template-versions', 'audit', 'logging'].includes(parts[1])) {
			const id = new URLSearchParams(query).get('object_id');
			return parts[1] === 'audit' && id && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
				? {page, section: 'audit', auditObjectId: id.toLowerCase()}
				: {page, section: parts[1]};
		}

		if (page === 'subject-catalog') {
			return {page: 'people', section: 'tags'};
		}

		if (page === 'paper-workbench') {
			const params = new URLSearchParams(query);
			const rawView = params.get('view');
			const view: 'pending' | 'admitted' | 'all' = rawView === 'admitted' || rawView === 'all' ? rawView : 'pending';
			const rawReturn = params.get('return') || '';
			const returnHash = rawReturn.startsWith('#/') && !rawReturn.startsWith('#/paper-workbench') ? rawReturn : undefined;
			return {
				page: 'paper-workbench',
				...(params.get('project') ? {projectId: params.get('project')!} : {}),
				...(params.get('group') ? {groupId: params.get('group')!} : {}),
				...(params.get('submission') ? {submissionId: params.get('submission')!} : {}),
				workbench: {
					...(params.get('sheet') ? {sheetKey: params.get('sheet')!} : {}),
					...(params.get('page') ? {pageId: params.get('page')!} : {}),
					...(params.get('exception') ? {exceptionId: params.get('exception')!} : {}),
					...(params.get('batch') ? {batchId: params.get('batch')!} : {}),
					view,
					...(returnHash ? {returnHash} : {}),
				},
			};
		}

		if (page === 'exceptions' || page === 'objective-review') {
			const params = new URLSearchParams(query);
			const exceptionTab: 'anomalies' | 'objective' =
				page === 'objective-review' || params.get('tab') === 'objective' ? 'objective' : 'anomalies';
			const projectId = params.get('project') || undefined;
			const groupId = params.get('group') || undefined;
			const submissionId = params.get('submission') || undefined;
			const returnHash = sanitizeReturnHash(params.get('return') || undefined);
			return {
				page: 'exceptions',
				...(exceptionTab === 'objective' ? {exceptionTab} : {}),
				...(projectId ? {projectId} : {}),
				...(groupId ? {groupId} : {}),
				...(submissionId ? {submissionId} : {}),
				...(returnHash ? {returnHash} : {}),
			};
		}

		if (page === 'teacher-templates') {
			const openId = parts[1] || new URLSearchParams(query).get('open') || undefined;
			return {page, templateId: openId};
		}

		if (page !== 'exams') {
			return {page};
		}

		if (!parts[1]) {
			return {page};
		}

		const location: Location = {page, projectId: parts[1]};
		if (parts[2] !== 'subjects') {
			return {...location, section: ['archives', 'summary', 'conversions', 'storage', 'sheets'].includes(parts[2]) ? parts[2] : undefined};
		}

		if (!parts[3]) {
			return location;
		}

		location.subjectId = parts[3];
		const scopedSections = new Set(['results', 'conversions']);
		if (parts[4] === 'grades' && parts[5]) {
			location.gradeId = parts[5];
			if (parts[6] === 'cards' && parts[7]) {
				location.groupId = parts[7];
				if (parts[8] === 'sheets') {
					location.section = 'scans';
					location.scanTab = 'sheets';
				} else {
					location.section = groupSections.some(([key]) => key === parts[8]) ? parts[8] : 'overview';
				}
			} else if (parts[6] && scopedSections.has(parts[6])) {
				location.section = parts[6];
			}
		} else if (parts[4] === 'groups' && parts[5]) {
			location.groupId = parts[5];
			if (parts[6] === 'sheets') {
				location.section = 'scans';
				location.scanTab = 'sheets';
			} else {
				location.section = groupSections.some(([key]) => key === parts[6]) ? parts[6] : 'overview';
			}
		} else if (parts[4] && scopedSections.has(parts[4])) {
			location.section = parts[4];
		}

		const groupSectionEnd = location.gradeId ? 9 : 7;
		if (location.groupId && location.section === 'template' && parts.length === groupSectionEnd + 1) {
			location.versionId = parts[groupSectionEnd];
		}

		if (location.groupId && location.section === 'scans' && parts[groupSectionEnd] === 'sheets') {
			location.scanTab = 'sheets';
		} else if (location.groupId && location.section === 'scans' && parts[groupSectionEnd] === 'correct') {
			location.scanTab = 'correct';
			const params = new URLSearchParams(query);
			const target: CorrectionTarget = {};
			for (const [param, key] of [['batch', 'batchId'], ['page', 'pageId'], ['submission', 'submissionId']] as const) {
				const value = params.get(param);
				if (value) {
					target[key] = value;
				}
			}

			if (Object.keys(target).length) {
				location.correction = target;
			}
		} else if (location.groupId && location.section === 'scans' && query) {
			const batchId = new URLSearchParams(query).get('batch');
			if (batchId) {
				location.correction = {batchId};
			}
		}

		if (location.groupId && location.section === 'exceptions' && query) {
			const params = new URLSearchParams(query);
			if (params.get('tab') === 'objective') {
				location.exceptionTab = 'objective';
			}
		}

		return location;
	} catch {
		return {page: 'dashboard'};
	}
}

export function resolveExam(location: ExamLocation, projects: Row[], subjects: Row[], groups: Row[]) {
	const project = projects.find(p => p.id === location.projectId);
	const subject = subjects.find(s => s.id === location.subjectId && s.project_id === project?.id);
	const group = groups.find(g => g.id === location.groupId && g.subject_id === subject?.id);
	const validGrade = !location.gradeId || (!!subject && subjectGrades(subject, groups).some(g => g.id === location.gradeId));
	return {
		project, subject, group, invalid: !!((location.projectId && !project) || (location.subjectId && !subject) || (location.groupId && !group) || !validGrade || (group && location.gradeId && !groupInGrade(group, location.gradeId))),
	};
}

export function defaultGroup(subject: Row, groups: Row[]) {
	const children = groups.filter(g => g.subject_id === subject.id);
	return subject.group_mode === 'default' && children.length === 1 && (children[0].is_default || children[0].name === 'Default') ? children[0] : undefined;
}

export function scopedRecord(value: Record<string, unknown>, scope: Record<string, string>) {
	return {...value, ...scope};
}

type GroupOption = {value: string; label: string; children?: GroupOption[]};
export function groupOptions(projects: Row[], subjects: Row[], groups: Row[], grades: Row[] = [], statisticsUnits = false): GroupOption[] {
	return projects.map(project => {
		const children = subjects.filter(subject => subject.project_id === project.id).map(subject => {
			const cards = groups.filter(group => group.subject_id === subject.id);
			const options = statisticsUnits && project.category === 'statistics'
				? cards.map(group => {
					const names = groupGradeIds(group).map(id => grades.find(grade => grade.id === id)?.name
						|| (id === group.grade_id ? group.grade_name : '')).filter(Boolean);
					const title = cardName(group, subject);
					return {value: group.id, label: names.length ? `${title} · ${names.join('、')}` : title};
				})
				: subjectGrades(subject, cards, grades).map(grade => ({
					value: grade.id, label: grade.name,
					children: cards.filter(group => groupInGrade(group, grade.id)).map(group => ({value: group.id, label: cardName(group, subject)})),
				})).filter(grade => grade.children.length);
			return {value: subject.id, label: subject.name, children: options};
		}).filter(subject => subject.children.length);
		return {value: project.id, label: project.name, children};
	}).filter(project => project.children.length);
}
