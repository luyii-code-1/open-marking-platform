import type {Location} from './examNavigation';

type Ref = 'project' | 'subject' | 'grade' | 'group' | 'template' | 'question' | 'cls';
export type ActivityPage = {view: string; refs: Partial<Record<Ref, string>>};

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const settings = ['login', 'title', 'domain', 'feedback', 'messages', 'api', 'oauth', 'devices', 'storage', 'space', 'backups', 'audit', 'logging'];
const traffic = ['overview', 'traffic', 'accounts', 'events', 'performance', 'review'];
const people = ['users', 'grades', 'classes', 'students', 'tags'];
const projectSections = ['subjects', 'summary', 'sheets', 'storage', 'archives', 'conversions'];
const groupSections = ['overview', 'template', 'answers', 'roster', 'scans', 'sheets', 'marking', 'exceptions', 'results', 'conversions'];

function tab(section: string | undefined, allowed: string[]) {
	return section && allowed.includes(section) ? section : allowed[0];
}

// Build a closed set of page identifiers. Never pass through a hash, query, code or submission.
export function activityPage(location: Location, role: string, platform: 'desktop' | 'mobile'): ActivityPage {
	const {page, section, projectId, subjectId, gradeId, groupId, templateId, questionId} = location;
	const admin = role === 'admin';
	const mobile = platform === 'mobile' && !admin;
	const refs: ActivityPage['refs'] = {};
	function ref(key: Ref, value?: string) {
		if (value && uuid.test(value)) {
			refs[key] = value.toLowerCase();
		}
	}

	const show = (view: string) => ({view, refs});
	if (location.apiDocs) {
		return show('api-docs');
	}

	switch (page) {
		case 'assistant-oauth': return show('assistant-oauth');
		case 'account': return show('account');
		case 'about': return show('about');
		case 'exam-progress':
			ref('project', projectId);
			return show('exam-progress');
		case 'marking':
			ref('project', projectId);
			if (templateId && questionId) {
				ref('template', templateId);
				ref('question', questionId);
				return show('marking/review');
			}

			return show(projectId ? 'marking/project' : 'marking');
		case 'teacher-templates':
			if (mobile) {
				return show('teacher-templates/handoff');
			}

			ref('template', templateId);
			if (admin) {
				return show(templateId ? 'teacher-templates/review' : 'teacher-templates/admin');
			}

			return show(templateId ? 'teacher-templates/edit' : 'teacher-templates');
		case 'results':
		case 'lesson': {
			if (!mobile && location.resultProjectId) {
				ref('project', location.resultProjectId);
				return show('results/project');
			}

			const scope = location.lessonScope;
			ref('project', scope?.project);
			ref('grade', scope?.grade);
			ref('cls', scope?.cls);
			ref('group', admin ? scope?.card || location.lessonCard : location.lessonCard || scope?.card);
			if (page === 'lesson' || (!admin && location.lessonCard)) {
				return show('lesson');
			}

			return show(mobile || scope || location.lessonCard ? 'results/class' : 'results');
		}

		case 'exams': {
			if (!projectId) {
				return show('exams');
			}

			ref('project', projectId);
			ref('subject', subjectId);
			ref('grade', gradeId);
			ref('group', groupId);
			if (!groupId) {
				return show('exams/' + tab(section === 'results' ? 'summary' : section, projectSections));
			}

			if (section === 'template') {
				ref('template', location.versionId);
			}

			if (section === 'scans' && location.scanTab === 'correct') {
				return show('exams/correct');
			}

			if (section === 'exceptions' && location.exceptionTab === 'objective') {
				return show('exams/objective');
			}

			return show('exams/' + tab(section, groupSections));
		}

		case 'exceptions':
			ref('group', groupId);
			return show(location.exceptionTab === 'objective' ? 'exceptions/objective' : 'exceptions');
		case 'scanner': return show(location.scannerLogDeviceId ? 'scanner/logs' : 'scanner');
		case 'site-traffic': return show('site-traffic/' + tab(section, traffic));
		case 'settings': return show('settings/' + tab(section, settings));
		case 'people': return show('people/' + tab(section, people));
		case 'electives': return show('people/tags');
		case 'archives': return show('archives');
		case 'conversions': return show('conversions');
		default: return show(mobile ? 'marking' : 'dashboard');
	}
}
