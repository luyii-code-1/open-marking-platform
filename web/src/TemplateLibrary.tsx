import {useState, type ReactNode} from 'react';
import {
	Alert,
	App,
	Checkbox,
	Descriptions,
	Empty,
	Form,
	Input,
	Modal,
	Radio,
	Select,
	Space,
	Tabs,
	Tag,
} from 'antd';
import {Button} from './Button';
import {
	AdoptTargetFields,
	buildAdoptPayload,
	createInitialAdoptTarget,
	type AdoptTargetValue,
} from './AdoptTargetFields';
import {
	announceChanges,
	request,
	send,
	useResource,
	type Row,
	type Template,
} from './api';
import {TeacherCollaborators} from './TeacherCollaborators';
import {statusMeta, teacherTemplateReviewPrompt, type TeacherTemplateRow} from './teacherTemplate';
import {isProjectArchived} from './templateWorkflow';

const authors = (row: TeacherTemplateRow) => row.author_names?.join('、') || row.owner_name;

export type TemplateLibraryActions = {
	openUse: () => void;
	openTeacher: () => void;
	openAssign: () => void;
	openSave: () => void;
	disabled: boolean;
	groupLocked: boolean;
	canTeacher: boolean;
	canAssign: boolean;
	canSave: boolean;
};

export function TemplateLibrary({value, dirty, onCreated, groupId, disabled = false, hasVersion = true, renderActions}: {value: Template; dirty: boolean; onCreated: (template: Template) => void | Promise<void>; groupId?: string; disabled?: boolean; hasVersion?: boolean; renderActions?: (actions: TemplateLibraryActions) => ReactNode}) {
	const library = useResource<Row[]>('/template-library', []),
		groups = useResource<Row[]>('/groups', []),
		subjects = useResource<Row[]>('/subjects', []),
		projects = useResource<Row[]>('/projects', []),
		grades = useResource<Row[]>('/grades', []),
		subjectTags = useResource<Row[]>('/subject-tags', []);
	const teacherList = useResource<TeacherTemplateRow[]>('/teacher-templates', []);
	const [saveOpen, setSaveOpen] = useState(false),
		[useOpen, setUseOpen] = useState(false),
		[teacherOpen, setTeacherOpen] = useState(false),
		[assignOpen, setAssignOpen] = useState(false),
		[pending, setPending] = useState(''),
		[selected, setSelected] = useState(''),
		[target, setTarget] = useState('group'),
		[saveForm] = Form.useForm(),
		[useForm] = Form.useForm(),
		[assignForm] = Form.useForm();
	const [teacherMode, setTeacherMode] = useState<'link' | 'list'>('link');
	const [linkText, setLinkText] = useState('');
	const [activeTeacherEntry, setActiveTeacherEntry] = useState<TeacherTemplateRow | null>(null);
	const [adoptSpec, setAdoptSpec] = useState<AdoptTargetValue>(() => createInitialAdoptTarget([]));
	const [adoptName, setAdoptName] = useState('');
	const [showArchivedTargets, setShowArchivedTargets] = useState(false);
	const statistics = !!value.statistics_mode;
	const busy = !!pending;
	const compatibleEntries = library.data.filter(row => statistics
		? !row.definition.questions.some((q: Row) => q.type === 'subjective')
		: !row.definition.statistics_mode);
	const {message, modal} = App.useApp(),
		entry = compatibleEntries.find(row => row.id === selected);
	async function save(values: Record<string, string>) {
		if (busy) {
			return;
		}

		setPending('save');
		try {
			await send(`/templates/${value.id}/save-to-library`, values);
			await library.reload();
			setSaveOpen(false);
			message.success('版式快照已保存到题卡库');
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setPending('');
		}
	}

	async function create(values: Record<string, string>) {
		if (busy) {
			return;
		}

		setPending('create');
		try {
			const created = await send<Template>(`/template-library/${values.entry_id}/instantiate`, {...(groupId ? {group_id: groupId} : target === 'group' ? {group_id: values.group_id} : {subject_id: values.subject_id}), ...(values.name?.trim() ? {name: values.name.trim()} : {})});
			setUseOpen(false);
			await onCreated(created);
			message.success('已从题卡库建立新草稿');
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setPending('');
		}
	}

	function clearTeacherEntry() {
		setActiveTeacherEntry(null);
		setAdoptName('');
	}

	async function selectTeacherEntry(selectedId?: string) {
		if (busy || (!selectedId && !linkText.trim())) {
			return;
		}

		setPending(selectedId ? 'select' : 'lookup');
		clearTeacherEntry();
		try {
			const found = selectedId
				? teacherList.data.find(row => row.id === selectedId)
				: await request<TeacherTemplateRow>(`/teacher-templates/by-link?link=${encodeURIComponent(linkText.trim())}`);
			if (!found) {
				throw new Error('题卡列表已更新，请重新选择');
			}

			// Keep the version the administrator actually saw, even if the list refreshes.
			setActiveTeacherEntry(found);
			setAdoptSpec(createInitialAdoptTarget(projects.data, {targetGroupId: found.target_group_id || undefined, subjectName: found.subject_name || ''}));
			setAdoptName(found.name || '');
		} catch (e) {
			void teacherList.reload();
			message.error((e as Error).message);
		} finally {
			setPending('');
		}
	}

	const latestEntry = activeTeacherEntry && teacherList.data.find(row => row.id === activeTeacherEntry.id);
	const newerEntry = !!(latestEntry && activeTeacherEntry && latestEntry.version > activeTeacherEntry.version);
	function reviewTeacherEntry(row: TeacherTemplateRow) {
		modal.confirm({
			...teacherTemplateReviewPrompt,
			okText: '锁定题卡',
			onOk: async () => {
				setPending('review');
				try {
					const reviewed = await send<TeacherTemplateRow>(`/teacher-templates/${row.id}/view`, {
						expected_version: row.version, confirm_lock: true,
					});
					setActiveTeacherEntry(reviewed);
				} catch (error) {
					void teacherList.reload();
					message.error((error as Error).message);
				} finally {
					setPending('');
				}
			},
		});
	}

	async function adoptTeacher() {
		if (!activeTeacherEntry?.can_adopt || newerEntry || busy) {
			return;
		}

		let targetPayload: Record<string, string>;
		if (groupId) {
			targetPayload = {group_id: groupId};
		} else {
			const built = buildAdoptPayload(adoptSpec);
			if (built.error || !built.payload) {
				message.warning(built.error || '请选择导入目标');
				return;
			}

			targetPayload = built.payload;
		}

		setPending('adopt');
		try {
			const res = await send<{template: Template}>(`/teacher-templates/${activeTeacherEntry.id}/adopt`, {
				expected_version: activeTeacherEntry.version,
				...targetPayload,
				...(adoptName.trim() ? {name: adoptName.trim()} : {}),
			});
			announceChanges(['/projects', '/subjects', '/groups', '/grades', '/templates', '/teacher-templates']);
			setTeacherOpen(false);
			await onCreated(res.template);
			message.success('已导入教师题卡为草稿，可编辑答案和内容后审查发布');
		} catch (e) {
			void teacherList.reload();
			message.error((e as Error).message);
		} finally {
			setPending('');
		}
	}

	const groupLocked = !!groupId && !!groups.data.find(g => g.id === groupId)?.frozen;
	async function assignTask(values: {teacher_id: string; collaborative?: boolean; collaborator_ids?: string[]; name?: string; description?: string}) {
		const targetGroup = groupId || value.group_id;
		if (!targetGroup || busy) {
			return;
		}

		setPending('assign');
		try {
			const created = await send<TeacherTemplateRow>('/teacher-templates/assign', {
				group_id: targetGroup, teacher_id: values.teacher_id, collaborator_ids: values.collaborative ? values.collaborator_ids : [],
				name: values.name?.trim() || undefined, description: values.description?.trim() || '',
			});
			setAssignOpen(false);
			assignForm.resetFields();
			message.success(`已向 ${authors(created)} 下发制卡任务`);
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setPending('');
		}
	}

	const openUse = () => {
		setUseOpen(true);
		void library.reload();
		void groups.reload();
		void subjects.reload();
		void projects.reload();
	};

	const openTeacher = () => {
		setTeacherOpen(true);
		setLinkText('');
		clearTeacherEntry();
		void teacherList.reload();
		void groups.reload();
		void subjects.reload();
		void projects.reload();
		void grades.reload();
		void subjectTags.reload();
	};

	const openAssign = () => {
		assignForm.resetFields();
		assignForm.setFieldsValue({name: value.name || '', description: ''});
		setAssignOpen(true);
	};

	const openSave = () => {
		saveForm.setFieldsValue({name: value.name, description: ''});
		setSaveOpen(true);
	};

	const canTeacher = !statistics;
	const canAssign = !statistics && !!(groupId || value.group_id);
	const canSave = hasVersion && !!value.id && !dirty;
	return <>
		{renderActions
			? renderActions({
				openUse, openTeacher, openAssign, openSave,
				disabled, groupLocked, canTeacher, canAssign, canSave,
			})
			: <>
				<Button disabled={disabled || groupLocked} onClick={openUse}>从题卡库创建</Button>
				{canTeacher && <Button disabled={disabled || groupLocked} onClick={openTeacher}>导入教师题卡 / 链接</Button>}
				{canAssign && <Button disabled={disabled || groupLocked} onClick={openAssign}>创建任务题卡</Button>}
				{hasVersion && <Button disabled={disabled || !canSave} onClick={openSave}>存入题卡库</Button>}
			</>}
		<Modal title='创建任务题卡（分配给教师）' open={assignOpen} onCancel={() => !busy && setAssignOpen(false)} onOk={() => assignForm.submit()} confirmLoading={pending === 'assign'} okText='创建并分配'>
			<Alert type='info' showIcon style={{marginBottom: 14}} message='任务会显示在所选教师的制卡中心和通知中。'/>
			<Form form={assignForm} layout='vertical' onFinish={assignTask} disabled={pending === 'assign'}>
				<TeacherCollaborators assigned />
				<Form.Item name='name' label='任务题卡标题（选填）'><Input maxLength={100} placeholder='留空自动按考试科目命名'/></Form.Item>
				<Form.Item name='description' label='制卡要求说明（选填）'><Input.TextArea rows={3} maxLength={2000} placeholder='可注明题量、分值、纸张大小或截稿时间'/></Form.Item>
			</Form>
		</Modal>
		<Modal title='存入题卡库' open={saveOpen} onCancel={() => !busy && setSaveOpen(false)} onOk={() => saveForm.submit()} confirmLoading={pending === 'save'}>
			<Alert type='info' message='保存当前已同步的版式快照，之后可用于其他考试。' style={{marginBottom: 16}}/>
			<Form form={saveForm} layout='vertical' onFinish={save}><Form.Item name='name' label='库内名称' rules={[{required: true, whitespace: true}]}><Input maxLength={100}/></Form.Item><Form.Item name='description' label='适用说明'><Input.TextArea rows={3} maxLength={2000}/></Form.Item></Form>
		</Modal>
		<Modal title='从题卡库创建' open={useOpen} onCancel={() => !busy && setUseOpen(false)} onOk={() => useForm.submit()} confirmLoading={pending === 'create'} okButtonProps={{disabled: !compatibleEntries.length}}>
			{library.error && <Alert type='error' message={library.error}/>}
			{!compatibleEntries.length
				? <Empty description='先将已保存题卡存入题卡库'/>
				: <Form form={useForm} layout='vertical' onFinish={create}>
					<Form.Item name='entry_id' label='选择版式' rules={[{required: true, message: '请选择版式'}]}><Select showSearch optionFilterProp='label' options={compatibleEntries.map(row => ({label: row.name, value: row.id}))} onChange={setSelected}/></Form.Item>
					{entry && <Descriptions size='small' column={1} style={{marginBottom: 16}} items={[{label: '版面', children: `${entry.definition.paper} · ${entry.definition.sides === 2 ? '双面' : '单面'} · ${entry.definition.questions.length}题`}, {label: '说明', children: entry.description || '—'}]}/>}
					{!groupId && <><div style={{
						display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8, gap: 8,
					}}><Form.Item label='目标分组' style={{marginBottom: 0}}><Radio.Group value={target} onChange={e => setTarget(e.target.value)} options={[{label: '选择题卡', value: 'group'}, {label: '按科目使用Default', value: 'subject'}]}/></Form.Item><Checkbox checked={showArchivedTargets} onChange={e => setShowArchivedTargets(e.target.checked)}>显示已归档</Checkbox></div>
					{target === 'group'
						? <Form.Item name='group_id' label='所属题卡' rules={[{required: true, message: '请选择题卡'}]}><Select showSearch optionFilterProp='label' options={groups.data.filter(g => !g.frozen).filter(g => {
							const s = subjects.data.find(item => item.id === g.subject_id);
							const p = projects.data.find(item => item.id === s?.project_id);
							return showArchivedTargets || !isProjectArchived(p);
						}).map(g => {
							const s = subjects.data.find(s => s.id === g.subject_id);
							const p = projects.data.find(p => p.id === s?.project_id);
							const archived = isProjectArchived(p);
							return {value: g.id, label: `${p?.name || ''} / ${s?.name || ''} / ${g.name}${archived ? '（已归档）' : g.template_id ? '（已有题卡）' : ''}`};
						})}/></Form.Item>
						: <Form.Item name='subject_id' label='所属科目' rules={[{required: true, message: '请选择科目'}]}><Select showSearch optionFilterProp='label' options={subjects.data.filter(s => {
							const p = projects.data.find(item => item.id === s.project_id);
							return showArchivedTargets || !isProjectArchived(p);
						}).map(s => {
							const p = projects.data.find(p => p.id === s.project_id);
							return {value: s.id, label: `${p?.name || ''} / ${s.name}${isProjectArchived(p) ? '（已归档）' : ''}`};
						})}/></Form.Item>}
					</>}<Form.Item name='name' label='新题卡标题'><Input placeholder={entry?.name || '沿用库内名称'} maxLength={100}/></Form.Item>
					<Alert type='info' message={statistics ? '创建独立草稿，可继续编辑版式和选项，再审查发布。' : '创建独立草稿，选择后可继续设置答案和版式，再审查发布。'}/>
				</Form>}
		</Modal>
		<Modal title='导入教师题卡' open={teacherOpen} onCancel={() => !busy && setTeacherOpen(false)} onOk={() => void adoptTeacher()} confirmLoading={pending === 'adopt'} okButtonProps={{disabled: !activeTeacherEntry?.can_adopt || newerEntry || busy}} okText='导入为题卡草稿' width={620}>
			<Space direction='vertical' size={12} style={{width: '100%'}}>
				<Tabs activeKey={teacherMode} onChange={k => {
					if (!busy) {
						clearTeacherEntry();
						setTeacherMode(k as 'link' | 'list');
					}
				}} items={[
					{
						key: 'link',
						label: '粘贴内部链接',
						children: <Space direction='vertical' size={10} style={{width: '100%'}}>
							<Space.Compact style={{width: '100%'}}>
								<Input placeholder='粘贴教师提供的内部链接（omp-tpl:...）' disabled={busy} value={linkText}
									onChange={e => {
										clearTeacherEntry();
										setLinkText(e.target.value);
									}} onPressEnter={() => void selectTeacherEntry()}/>
								<Button type='primary' loading={pending === 'lookup'} disabled={!linkText.trim() || busy} onClick={() => void selectTeacherEntry()}>解析链接</Button>
							</Space.Compact>
						</Space>,
					},
					{
						key: 'list',
						label: `从教师列表选择（${teacherList.data.length}）`,
						children: <Select showSearch optionFilterProp='label' style={{width: '100%'}} placeholder='选择教师题卡'
							value={activeTeacherEntry?.id} loading={teacherList.loading || pending === 'select'} disabled={busy}
							onChange={id => void selectTeacherEntry(id)} options={teacherList.data.map(row => ({
								value: row.id, label: `${row.name} · ${authors(row)}${row.subject_name ? '（' + row.subject_name + '）' : ''} [${statusMeta[row.status].label}]`,
							}))}/>,
					},
				]}/>
				{activeTeacherEntry && <Descriptions size='small' column={2} bordered items={[
					{label: '标题', children: activeTeacherEntry.name},
					{label: '制作教师', children: authors(activeTeacherEntry)},
					{label: '学科 / 状态', children: <Space size={4}><span>{activeTeacherEntry.subject_name || '—'}</span><Tag color={statusMeta[activeTeacherEntry.status].color}>{statusMeta[activeTeacherEntry.status].label}</Tag></Space>},
					{label: '题数 / 总分', children: `${activeTeacherEntry.question_count ?? activeTeacherEntry.definition?.questions?.length ?? 0} 题 · ${activeTeacherEntry.total_points ?? 0} 分`},
				]}/>}
				{newerEntry && activeTeacherEntry
					? <Alert type='warning' showIcon message='题卡已更新，请核对最新版本后再导入。'
						action={<Button size='small' disabled={busy} onClick={() => void selectTeacherEntry(latestEntry?.superseded_by ?? activeTeacherEntry.id)}>查看新版</Button>} />
					: activeTeacherEntry?.status === 'submitted'
						? <Alert type='info' showIcon message='请先锁定审核版本，再导入考试。'
							action={<Button size='small' disabled={busy} onClick={() => reviewTeacherEntry(activeTeacherEntry)}>开始审核</Button>} />
						: activeTeacherEntry && !activeTeacherEntry.can_adopt && <Alert type='warning' showIcon
							message={activeTeacherEntry.status === 'superseded' ? '请从教师列表选择最新推送的题卡。' : '请等待教师完成制卡并推送后再导入。'} />}
				{!groupId && <AdoptTargetFields value={adoptSpec} onChange={setAdoptSpec} projects={projects.data} subjects={subjects.data} groups={groups.data} grades={grades.data} subjectTags={subjectTags.data} disabled={busy}/>}
				<Input value={adoptName} onChange={e => setAdoptName(e.target.value)} placeholder={activeTeacherEntry?.name || '导入后的题卡标题（留空沿用原标题）'} maxLength={100}/>
				<Alert type='info' message='导入后可在后台编辑全部内容（含标准答案、分值、题区、底图），确认无误后再审查发布。'/>
			</Space>
		</Modal>
	</>;
}
