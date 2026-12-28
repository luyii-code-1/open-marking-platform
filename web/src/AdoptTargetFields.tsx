import {useState} from 'react';
import {
	Alert,
	Checkbox,
	Input,
	Radio,
	Select,
	Space,
	Typography,
} from 'antd';
import {GRADE_PRESETS, SUBJECT_PRESETS, TagPicker} from './TagPicker';
import {gradeColor} from './SchoolTags';
import {isProjectArchived} from './templateWorkflow';
import type {Row} from './api';
import type {TemplateOptionGroup, TemplateOptionSubject} from './teacherTemplate';

const {Text} = Typography;

export type AdoptTargetValue = {
	mode: 'project' | 'group';
	projectSource: 'existing' | 'new';
	projectId: string;
	projectName: string;
	subjectName: string;
	gradeName: string;
	groupId: string;
	groupName?: string;
};

export function createInitialAdoptTarget(
	projects: Row[],
	options?: {
		targetGroupId?: string;
		subjectName?: string;
		projectId?: string;
		gradeName?: string;
		groupName?: string;
		optionGroups?: TemplateOptionGroup[];
		canCreateProject?: boolean;
	},
): AdoptTargetValue {
	const examProjects = projects.filter(p => (p.category || 'exam') === 'exam' && !isProjectArchived(p));
	const matchedProject = options?.projectId ? examProjects.find(p => p.id === options.projectId) : undefined;
	const defaultProject = matchedProject || examProjects.find(p => p.exam_status !== 'completed') || examProjects[0];
	const targetOptGroup = options?.targetGroupId && options.optionGroups
		? options.optionGroups.find(g => g.id === options.targetGroupId)
		: undefined;
	const usableTargetGroup = options?.targetGroupId && (!options.optionGroups || (targetOptGroup && targetOptGroup.can_replace !== false));
	const allowNewProject = options?.canCreateProject !== false;
	return {
		mode: usableTargetGroup ? 'group' : 'project',
		projectSource: examProjects.length || !allowNewProject ? 'existing' : 'new',
		projectId: defaultProject?.id || '',
		projectName: '',
		subjectName: options?.subjectName || '',
		gradeName: options?.gradeName || '',
		groupId: usableTargetGroup ? (options?.targetGroupId || '') : '',
		groupName: options?.groupName || '',
	};
}

export function buildAdoptPayload(target: AdoptTargetValue): {error?: string; payload?: Record<string, string>} {
	if (target.mode === 'group') {
		if (!target.groupId) {
			return {error: '请选择目标已有题卡'};
		}

		return {payload: {group_id: target.groupId}};
	}

	if (target.projectSource === 'existing') {
		if (!target.projectId) {
			return {error: '请选择目标考试项目'};
		}
	} else if (!target.projectName.trim()) {
		return {error: '请填写新考试项目名称'};
	}

	if (!target.subjectName.trim()) {
		return {error: '请选择或填写学科名称'};
	}

	if (!target.gradeName.trim()) {
		return {error: '请选择或填写适用年级'};
	}

	return {
		payload: {
			...(target.projectSource === 'existing'
				? {project_id: target.projectId}
				: {project_name: target.projectName.trim()}),
			subject_name: target.subjectName.trim(),
			grade_name: target.gradeName.trim(),
			...(target.groupName?.trim() ? {group_name: target.groupName.trim()} : {}),
		},
	};
}

export function AdoptTargetFields({
	value,
	onChange,
	projects,
	subjects,
	groups,
	grades,
	subjectTags,
	examSubjects,
	optionGroups,
	disabled = false,
	showArchived: controlledShowArchived,
	onShowArchivedChange,
	allowArchivedSelect = true,
	allowGroupName = false,
	showCreateHint = true,
	canCreateProject = true,
	canCreateGrade = true,
}: {
	value: AdoptTargetValue;
	onChange: (next: AdoptTargetValue) => void;
	projects: Row[];
	subjects: Row[];
	groups: Row[];
	grades: Row[];
	subjectTags: Row[];
	examSubjects?: TemplateOptionSubject[];
	optionGroups?: TemplateOptionGroup[];
	disabled?: boolean;
	showArchived?: boolean;
	onShowArchivedChange?: (next: boolean) => void;
	allowArchivedSelect?: boolean;
	allowGroupName?: boolean;
	showCreateHint?: boolean;
	canCreateProject?: boolean;
	canCreateGrade?: boolean;
}) {
	const [internalShowArchived, setInternalShowArchived] = useState(false);
	const showArchived = controlledShowArchived ?? internalShowArchived;
	const setShowArchived = (next: boolean) => {
		if (onShowArchivedChange) {
			onShowArchivedChange(next);
		} else {
			setInternalShowArchived(next);
		}
	};

	const allExamProjects = projects.filter(p => (p.category || 'exam') === 'exam');
	const archivedIds = new Set(allExamProjects.filter(p => isProjectArchived(p)).map(p => String(p.id)));
	const examProjects = showArchived
		? allExamProjects
		: allExamProjects.filter(p => !archivedIds.has(String(p.id)));
	const selectableProjects = allowArchivedSelect
		? examProjects
		: examProjects.filter(p => !archivedIds.has(String(p.id)));
	const subjectList = examSubjects && examSubjects.length ? examSubjects : subjects;
	const projectSubjectNames = value.projectSource === 'existing' && value.projectId
		? subjectList.filter(s => s.project_id === value.projectId).map(s => String(s.name || '').trim())
		: [];
	const subjectOptions = [
		...new Set([
			...projectSubjectNames,
			...subjectTags.map(t => String(t.name || '').trim()),
			...(canCreateProject ? SUBJECT_PRESETS : []),
		].filter(Boolean)),
	].map(name => ({label: name, value: name}));

	const activeGrades = grades.filter(g => !g.archived).map(g => String(g.name || '').trim()).filter(Boolean);
	const gradeOptions = [...new Set(activeGrades.length || !canCreateGrade ? activeGrades : GRADE_PRESETS)].map(name => ({
		label: name,
		value: name,
		color: gradeColor(name),
	}));

	const projectMap = new Map(allExamProjects.map(p => [String(p.id), p]));
	const subjectMap = new Map(subjectList.map(s => [String(s.id), s]));
	const gradeMap = new Map(grades.map(g => [String(g.id), String(g.name || '')]));

	const enrichedGroupOptions = optionGroups
		? optionGroups
			.filter(g => showArchived || !archivedIds.has(String(g.project_id)))
			.map(g => {
				const proj = projectMap.get(String(g.project_id));
				const subj = subjectMap.get(String(g.subject_id));
				const gradeLabel = (g.grade_id && gradeMap.get(String(g.grade_id))) || '待设年级';
				const blocked = g.can_replace === false || !!g.frozen || !!g.has_scans || (!allowArchivedSelect && archivedIds.has(String(g.project_id)));
				const reason = g.replace_block_reason || (g.frozen ? '成绩已发布或已冻结' : g.has_scans ? '已有扫描或阅卷数据' : archivedIds.has(String(g.project_id)) ? '考试已归档' : '');
				const suffix = blocked
					? `（不可选：${reason || '已锁定'}）`
					: g.has_published_template
						? `（已有正式版 R${g.published_revision || 1}，将替换）`
						: '';
				return {
					value: g.id,
					disabled: blocked,
					label: `${proj?.name || ''} / ${subj?.name || ''} / ${gradeLabel} · ${g.name}${suffix}`,
				};
			})
		: groups
			.filter(g => !g.frozen && !g.statistics_mode)
			.filter(g => {
				const s = subjectMap.get(String(g.subject_id));
				const pid = String(s?.project_id || '');
				return showArchived || !archivedIds.has(pid);
			})
			.map(g => {
				const s = subjectMap.get(String(g.subject_id));
				const pid = String(s?.project_id || '');
				const p = projectMap.get(pid);
				const archived = archivedIds.has(pid);
				return {
					value: g.id,
					disabled: !allowArchivedSelect && archived,
					label: `${p?.name || ''} / ${s?.name || ''} / ${g.grade_name || '待设年级'} · ${g.name}${archived ? '（已归档）' : g.template_id ? '（已有题卡）' : ''}`,
				};
			});

	const selectedOptionGroup = value.mode === 'group' && value.groupId && optionGroups
		? optionGroups.find(g => g.id === value.groupId)
		: undefined;

	return (
		<Space direction='vertical' size={12} style={{width: '100%'}}>
			<div style={{
				display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap',
			}}>
				<Radio.Group
					disabled={disabled}
					value={value.mode}
					onChange={e => onChange({...value, mode: e.target.value})}
					options={[
						{label: '新建到考试项目', value: 'project'},
						{label: '选择已有题卡', value: 'group'},
					]}
				/>
				<Checkbox
					disabled={disabled}
					checked={showArchived}
					onChange={e => setShowArchived(e.target.checked)}
				>
					显示已归档
				</Checkbox>
			</div>

			{value.mode === 'project'
				? (
					<>
						<div>
							<div style={{
								display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6, gap: 8, flexWrap: 'wrap',
							}}>
								<span style={{fontSize: 13, fontWeight: 500}}>所属考试项目</span>
								{canCreateProject && (
									<Radio.Group
										size='small'
										disabled={disabled}
										value={value.projectSource}
										onChange={e => onChange({...value, projectSource: e.target.value})}
										options={[
											{label: '选择已有考试', value: 'existing', disabled: !selectableProjects.length && !examProjects.length},
											{label: '新建考试项目', value: 'new'},
										]}
									/>
								)}
							</div>
							{(!canCreateProject || value.projectSource === 'existing')
								? (
									<Select
										showSearch
										optionFilterProp='label'
										style={{width: '100%'}}
										disabled={disabled}
										placeholder='选择目标考试项目'
										value={value.projectId || undefined}
										onChange={projectId => onChange({...value, projectId})}
										options={examProjects.map(p => {
											const archived = archivedIds.has(String(p.id));
											return {
												value: p.id,
												disabled: !allowArchivedSelect && archived,
												label: archived
													? `${p.name}（已归档）`
													: p.exam_status === 'completed'
														? `${p.name}（已结束）`
														: p.name,
											};
										})}
									/>
								)
								: (
									<Input
										maxLength={100}
										disabled={disabled}
										placeholder='输入新考试项目名称，例如：2026年12月高一月考'
										value={value.projectName}
										onChange={e => onChange({...value, projectName: e.target.value})}
									/>
								)}
						</div>

						<div>
							<div style={{fontSize: 13, fontWeight: 500, marginBottom: 6}}>学科</div>
							<TagPicker
								allowCustom={canCreateProject}
								maxLength={100}
								disabled={disabled}
								value={value.subjectName || undefined}
								options={subjectOptions}
								customPlaceholder='点击学科标签快速填充，或输入自定义学科'
								onChange={subjectName => onChange({...value, subjectName: subjectName || ''})}
							/>
						</div>

						<div>
							<div style={{fontSize: 13, fontWeight: 500, marginBottom: 6}}>年级</div>
							<TagPicker
								allowCustom={canCreateGrade}
								maxLength={60}
								disabled={disabled}
								value={value.gradeName || undefined}
								options={gradeOptions}
								customPlaceholder='点击年级标签快速填充，或输入年级名称'
								onChange={gradeName => onChange({...value, gradeName: gradeName || ''})}
							/>
						</div>

						{allowGroupName && (
							<div>
								<div style={{fontSize: 13, fontWeight: 500, marginBottom: 6}}>题卡组名称（选填）</div>
								<Input
									maxLength={100}
									disabled={disabled}
									placeholder='留空将自动使用默认题卡组或按题卡名创建'
									value={value.groupName || ''}
									onChange={e => onChange({...value, groupName: e.target.value})}
								/>
							</div>
						)}

						{showCreateHint && (
							<Alert
								type='info'
								showIcon
								message={<Text style={{fontSize: 12.5}}>若对应考试、学科、年级或题卡组不存在，将自动创建并归入。</Text>}
							/>
						)}
					</>
				)
				: (
					<Space direction='vertical' size={8} style={{width: '100%'}}>
						<div>
							<div style={{fontSize: 13, fontWeight: 500, marginBottom: 6}}>目标已有题卡</div>
							<Select
								showSearch
								optionFilterProp='label'
								style={{width: '100%'}}
								disabled={disabled}
								placeholder='搜索考试项目 / 科目 / 年级 / 题卡'
								value={value.groupId || undefined}
								onChange={groupId => onChange({...value, groupId})}
								options={enrichedGroupOptions}
							/>
						</div>
						{selectedOptionGroup?.has_published_template && selectedOptionGroup.can_replace !== false && (
							<Alert
								type='warning'
								showIcon
								message={<Text style={{fontSize: 12.5}}>该题卡已有未扫描的正式版 R{selectedOptionGroup.published_revision || 1}，继续发布将生成新版本替换。</Text>}
							/>
						)}
					</Space>
				)}
		</Space>
	);
}
