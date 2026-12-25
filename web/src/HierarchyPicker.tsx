import {Cascader} from 'antd';
import {useResource, type Row} from './api';
import {
	groupInGrade,
	groupOptions,
	rememberExamContext,
	unassignedGrade,
} from './examNavigation';

export function HierarchyPicker({value, gradeId, grades, onChange, allowClear = false, statisticsUnits = false, placeholder = statisticsUnits ? '选择扫描单位' : '选择项目 / 科目 / 年级 / 题卡'}: {value?: string; gradeId?: string; grades?: Row[]; onChange: (id: string, gradeId?: string) => void; allowClear?: boolean; statisticsUnits?: boolean; placeholder?: string}) {
	const projects = useResource<Row[]>('/projects', []),
		subjects = useResource<Row[]>('/subjects', []),
		groups = useResource<Row[]>('/groups', []);
	const gradeResource = useResource<Row[]>(statisticsUnits && !grades ? '/grades' : null, []);
	const group = groups.data.find(g => g.id === value),
		subject = subjects.data.find(s => s.id === group?.subject_id);
	const options = groupOptions(projects.data, subjects.data, groups.data, grades ?? gradeResource.data, statisticsUnits);
	const flat = statisticsUnits && projects.data.some(project => project.id === subject?.project_id && project.category === 'statistics');
	const selectedGrade = group && groupInGrade(group, gradeId) ? gradeId : group?.grade_id || unassignedGrade;
	return <Cascader className='hierarchy-picker' aria-label={placeholder} placeholder={placeholder} allowClear={allowClear} showSearch loading={projects.loading || subjects.loading || groups.loading || gradeResource.loading} options={options} notFoundContent={projects.error || subjects.error || groups.error || gradeResource.error || '暂无可选择的题卡'} value={subject && group ? (flat ? [subject.project_id, subject.id, group.id] : [subject.project_id, subject.id, selectedGrade!, group.id]) : undefined} onChange={path => {
		const nextGroup = path?.length === 4 || (statisticsUnits && path?.length === 3) ? String(path[path.length - 1]) : '';
		const nextProject = nextGroup && path?.length ? String(path[0]) : undefined;
		if (nextGroup) {
			rememberExamContext({projectId: nextProject, groupId: nextGroup});
		}

		onChange(nextGroup, path?.length === 4 ? String(path[2]) : undefined);
	}} />;
}
