import {useState} from 'react';
import {
	Card,
	Segmented,
	Space,
	Tag,
} from 'antd';
import {Button} from './Button';
import {Table} from './DataTable';
import {ErrorNotice} from './EntityTable';
import {ExamName} from './ExamName';
import {useResource, type Row} from './api';
import {
	cardName,
	examPath,
	unassignedGrade,
	examStatusMeta,
	projectArchiveFilters,
	matchesProjectArchive,
	type ProjectArchiveFilter,
} from './examNavigation';
import type {FilterField} from './recordFilters';

export function ExamCatalog() {
	const catalog = useResource<Row[]>('/exam-catalog', []),
		classes = useResource<Row[]>('/classes', []),
		grades = useResource<Row[]>('/grades', []);
	const [statusFilter, setStatusFilter] = useState<ProjectArchiveFilter>('current');
	const visible = catalog.data.filter(r => matchesProjectArchive(statusFilter, (r.project_exam_status || 'in_progress') === 'archived'));
	const choices = (key: string, label: string) => [...new Map(visible.map(r => [String(r[key] || unassignedGrade), {value: String(r[key] || unassignedGrade), label: r[label]}])).values()];
	const fields: FilterField<Row>[] = [
		{
			key: 'project', label: '考试', options: choices('project_id', 'project_name'), values: r => [r.project_id],
		},
		{
			key: 'subject', label: '科目', options: choices('subject_key', 'subject_name'), values: r => [r.subject_key],
		},
		{
			key: 'grade', label: '年级', options: choices('grade_id', 'grade_name'), values: r => [r.grade_id || unassignedGrade],
		},
		{
			key: 'class', label: '班级', options: classes.data.map(c => ({value: c.id, label: [grades.data.find(g => g.id === c.grade_id)?.name || c.grade, c.name].filter(Boolean).join(' · ')})), values: r => r.class_ids || [],
		},
	];
	const path = (r: Row) => examPath({
		projectId: r.project_id, subjectId: r.subject_id, gradeId: r.grade_id || unassignedGrade, groupId: r.id,
	});
	const emptyText = catalog.data.length && !visible.length ? <Space><span>此状态下暂无题卡。</span><Button type='link' onClick={() => setStatusFilter('all')}>查看全部考试题卡</Button></Space> : '暂无题卡';
	return <Card title='题卡索引' extra={<Space wrap size={8}><Segmented<ProjectArchiveFilter> aria-label='考试状态' value={statusFilter} onChange={setStatusFilter} options={projectArchiveFilters}/><Button onClick={catalog.reload} loading={catalog.loading}>刷新</Button></Space>}><ErrorNotice error={catalog.error || classes.error || grades.error} retry={catalog.reload}/>
		<Table<Row> rowKey='id' dataSource={visible} loading={catalog.loading} filterFields={fields} locale={{emptyText}} scroll={{x: 'max-content'}} columns={[
			{title: '考试', dataIndex: 'project_name', render: (name, r) => <ExamName name={name} id={r.project_id}/>},
			{title: '考试状态', render: (_, r) => <Tag color={examStatusMeta(r.project_exam_status).color}>{examStatusMeta(r.project_exam_status).label}</Tag>},
			{title: '科目', dataIndex: 'subject_name'},
			{title: '年级', dataIndex: 'grade_name'},
			{title: '题卡', render: (_, r) => <a href={path(r)}>{cardName(r, {id: r.subject_id, name: r.subject_name})}</a>},
			{title: '班级', render: (_, r) => (r.class_names || []).join('、') || '—'},
			{title: '应考人数', dataIndex: 'roster_count', render: value => value ?? '待设置'},
			{title: '结果状态', render: (_, r) => <Tag color={r.frozen ? 'green' : undefined}>{r.project_category === 'statistics' ? (r.frozen ? '收集已结束' : '收集中') : (r.frozen ? '成绩已发布' : '成绩未发布')}</Tag>},
		]}/>
	</Card>;
}
