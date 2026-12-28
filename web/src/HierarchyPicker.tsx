import {useMemo, useState} from 'react';
import {Cascader, Checkbox} from 'antd';
import {useResource, type Row} from './api';
import {
	groupInGrade,
	groupOptions,
	rememberExamContext,
	unassignedGrade,
} from './examNavigation';

export function HierarchyPicker({
	value,
	gradeId,
	grades,
	onChange,
	allowClear = false,
	statisticsUnits = false,
	includeArchived,
	onIncludeArchivedChange,
	showArchivedToggle = true,
	placeholder = statisticsUnits ? '选择扫描单位' : '选择项目 / 科目 / 年级 / 题卡',
}: {
	value?: string;
	gradeId?: string;
	grades?: Row[];
	onChange: (id: string, gradeId?: string) => void;
	allowClear?: boolean;
	statisticsUnits?: boolean;
	includeArchived?: boolean;
	onIncludeArchivedChange?: (next: boolean) => void;
	showArchivedToggle?: boolean;
	placeholder?: string;
}) {
	const [localShowArchived, setLocalShowArchived] = useState(false);
	const projects = useResource<Row[]>('/projects', []),
		subjects = useResource<Row[]>('/subjects', []),
		groups = useResource<Row[]>('/groups', []);
	const gradeResource = useResource<Row[]>(statisticsUnits && !grades ? '/grades' : null, []);
	const group = groups.data.find(g => g.id === value),
		subject = subjects.data.find(s => s.id === group?.subject_id);
	const selectedProjectId = subject?.project_id;
	const showArchived = includeArchived ?? localShowArchived;
	const hasArchived = useMemo(() => projects.data.some(p => p.exam_status === 'archived'), [projects.data]);
	const visibleProjects = useMemo(
		() =>
			projects.data
				.filter(p => showArchived || p.exam_status !== 'archived' || p.id === selectedProjectId)
				.map(p => (p.exam_status === 'archived' ? {...p, name: `${p.name}（已归档）`} : p)),
		[projects.data, showArchived, selectedProjectId],
	);
	const options = groupOptions(visibleProjects, subjects.data, groups.data, grades ?? gradeResource.data, statisticsUnits);
	const flat = statisticsUnits && projects.data.some(project => project.id === subject?.project_id && project.category === 'statistics');
	const selectedGrade = group && groupInGrade(group, gradeId) ? gradeId : group?.grade_id || unassignedGrade;
	const cascader = (
		<Cascader
			className='hierarchy-picker'
			aria-label={placeholder}
			placeholder={placeholder}
			allowClear={allowClear}
			showSearch
			loading={projects.loading || subjects.loading || groups.loading || gradeResource.loading}
			options={options}
			notFoundContent={projects.error || subjects.error || groups.error || gradeResource.error || '暂无可选择的题卡'}
			value={subject && group ? (flat ? [subject.project_id, subject.id, group.id] : [subject.project_id, subject.id, selectedGrade!, group.id]) : undefined}
			onChange={path => {
				const nextGroup = path?.length === 4 || (statisticsUnits && path?.length === 3) ? String(path[path.length - 1]) : '';
				const nextProject = nextGroup && path?.length ? String(path[0]) : undefined;
				if (nextGroup) {
					rememberExamContext({projectId: nextProject, groupId: nextGroup});
				}

				onChange(nextGroup, path?.length === 4 ? String(path[2]) : undefined);
			}}
		/>
	);
	if (!showArchivedToggle || (!hasArchived && !showArchived)) {
		return cascader;
	}

	return (
		<span style={{
			display: 'inline-flex', alignItems: 'center', gap: 8, maxWidth: '100%', flexWrap: 'nowrap',
		}}>
			<span style={{flex: '1 1 auto', minWidth: 0}}>{cascader}</span>
			<Checkbox
				style={{flex: 'none', whiteSpace: 'nowrap'}}
				checked={showArchived}
				onChange={e => {
					const next = e.target.checked;
					if (onIncludeArchivedChange) {
						onIncludeArchivedChange(next);
					} else {
						setLocalShowArchived(next);
					}
				}}
			>
				含已归档
			</Checkbox>
		</span>
	);
}
