import {Fragment, useState} from 'react';
import {ArrowRightOutlined} from '@ant-design/icons';
import {
	Alert,
	App,
	Checkbox,
	Collapse,
	Form,
	Input,
	Modal,
	Select,
	Space,
	Switch,
	Tag,
	Typography,
} from 'antd';
import {Table} from './DataTable';
import {Button} from './Button';
import {AnswerEntry} from './AnswerEntry';
import {answersComplete, completeAnswerMap} from './answerEntryLogic';
import {ObjectiveRuleEditor} from './ObjectiveRuleEditor';
import {
	formatObjectiveAnswer,
	formatRuleSummary,
	isSingleAnomalyRule,
	type ObjectiveRule,
} from './objectiveScoring';
import {
	send,
	type Row,
	type Template,
	type Question,
	type QuestionNumber,
} from './api';
import {compareQuestionNumbers} from './questionNumbers';

type ScoringTemplate = Template & {scoring_revision?: number};
type Key = Pick<Question, 'id' | 'answer' | 'rule'>;
type ScoringPreview = {
	preview_sha: string;
	affected_submissions: number;
	changed_scores: number;
	changed_totals: number;
	question_changes: {id: string; number: QuestionNumber; before: Omit<Key, 'id'>; after: Omit<Key, 'id'>}[];
	rows: {id: string; candidate_number: string; before: number | null; after: number; score_changes: {number: QuestionNumber; before: number | null; after: number}[]}[];
};

function keyDescription({answer, rule}: Omit<Key, 'id'>) {
	return `${formatObjectiveAnswer(answer, rule) || '待录入'} · ${formatRuleSummary(rule)}`;
}

function scoringBase(template: ScoringTemplate) {
	const questions = template.questions.filter(q => q.type !== 'subjective')
		.map(q => ({id: q.id, answer: q.answer, rule: q.rule || {mode: 'exact'}}));
	return {revision: template.scoring_revision ?? 1, questions};
}

function scoringPatch(base: ReturnType<typeof scoringBase>, json: string) {
	const draft: Key[] = JSON.parse(json);
	if (!Array.isArray(draft)) {
		throw new Error('请用数组填写客观题答案与评分规则');
	}

	const original = new Map(base.questions.map(q => [q.id, q]));
	const questions: (Pick<Key, 'id'> & Partial<Key>)[] = [];
	for (const q of draft) {
		const old = original.get(q?.id);
		if (!old) {
			throw new Error('请检查题目编号是否存在或重复');
		}

		if (Object.keys(q).some(k => !['id', 'answer', 'rule'].includes(k))) {
			throw new Error('仅可修改客观题答案和评分规则');
		}

		original.delete(q.id);
		const change: Partial<Key> = {};
		if (q.answer !== undefined && JSON.stringify(q.answer) !== JSON.stringify(old.answer)) {
			change.answer = q.answer;
		}

		if (q.rule !== undefined && JSON.stringify(q.rule) !== JSON.stringify(old.rule)) {
			change.rule = q.rule;
		}

		if (Object.keys(change).length) {
			questions.push({id: q.id, ...change});
		}
	}

	if (!questions.length) {
		throw new Error('答案和评分规则没有变化');
	}

	return {expected_scoring_revision: base.revision, questions};
}

type Props = {template: ScoringTemplate; onSaved: () => Promise<void>; hideFillButton?: boolean};
export function ScoringChanges(props: Props) {
	return <ScoringDialog key={props.template.id} {...props}/>;
}

function ScoringDialog({template, onSaved, hideFillButton = false}: Props) {
	const [questionId, setQuestionId] = useState('');
	const [base, setBase] = useState<ReturnType<typeof scoringBase>>();
	const [json, setJson] = useState(''),
		[reason, setReason] = useState(''),
		[report, setReport] = useState<ScoringPreview>(),
		[confirmed, setConfirmed] = useState(false),
		[busy, setBusy] = useState(false),
		{message} = App.useApp();
	const missing = template.questions.filter(q => q.type !== 'subjective' && !q.answer?.length).sort((a, b) => compareQuestionNumbers(a.number, b.number));
	const [filling, setFilling] = useState(false),
		[keyQuestions, setKeyQuestions] = useState<Question[]>([]);
	async function saveKey() {
		setBusy(true);
		try {
			const keyed = missing.map(question => {
				const edited = keyQuestions.find(candidate => candidate.id === question.id);
				return {...question, answer: edited?.answer || [], rule: edited?.rule || question.rule};
			});
			const answers = completeAnswerMap(keyed);
			const rules: Record<string, ObjectiveRule> = {};
			for (const q of keyed) {
				const prevMode = String(missing.find(m => m.id === q.id)?.rule?.mode || 'exact');
				const nextMode = String(q.rule?.mode || 'exact');
				if (nextMode !== prevMode && q.rule) {
					rules[q.id] = q.rule as ObjectiveRule;
				}
			}

			await send(`/templates/${template.id}/answer-key`, {answers, ...(Object.keys(rules).length ? {rules} : {}), expected_scoring_revision: template.scoring_revision ?? 1}, 'PUT');
			setFilling(false);
			await onSaved();
			message.success('答案已保存，已扫描答卷已按答案计分');
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setBusy(false);
		}
	}

	let draft: Row[] = [];
	try {
		draft = JSON.parse(json);
	} catch {}

	const question = template.questions.find(q => q.id === questionId),
		entry = Array.isArray(draft) ? draft.find(q => q?.id === questionId) : undefined,
		rule = entry?.rule || {mode: 'exact'};
	function patch(value: object) {
		setJson(JSON.stringify(draft.map(q => q?.id === questionId ? {...q, ...value} : q), null, 2));
		setReport(undefined);
		setConfirmed(false);
	}

	function openReview() {
		const initial = scoringBase(template);
		setBase(initial);
		setJson(JSON.stringify(initial.questions, null, 2));
		setQuestionId(initial.questions[0]?.id || '');
		setReason('');
		setReport(undefined);
		setConfirmed(false);
	}

	async function run(apply = false) {
		if (!base || busy) {
			return;
		}

		setBusy(true);
		try {
			const body = scoringPatch(base, json);
			if (apply) {
				await send(`/templates/${template.id}/scoring`, {
					...body, reason, confirm: confirmed, preview_sha: report?.preview_sha,
				}, 'PUT');
				setBase(undefined);
				await onSaved();
				message.success('已重新计分，请核对后再次发布成绩');
			} else {
				const preview = await send<ScoringPreview>(`/templates/${template.id}/scoring-preview`, body);
				if (!Array.isArray(preview.question_changes)) {
					throw new Error('评分服务正在更新，请稍后重新预览');
				}

				setReport(preview);
				setConfirmed(false);
			}
		} catch (e) {
			message.error((e as Error).message);
			setReport(undefined);
		} finally {
			setBusy(false);
		}
	}

	return <>{!hideFillButton && missing.length > 0 && <Button type='primary' onClick={() => {
		setKeyQuestions(missing.map(question => ({...question, answer: []})));
		setFilling(true);
	}}>补录客观题答案（{missing.length}）</Button>}
	<Modal title='补录客观题答案' open={filling} onCancel={() => !busy && window.confirm('确定取消补录答案？本次修改将不会保存。') && setFilling(false)} onOk={saveKey} okText='保存并计分' confirmLoading={busy} okButtonProps={{disabled: !answersComplete(keyQuestions)}} width={620}>
		<Typography.Paragraph>逐题选择待补录的标准答案，填写完整后保存并计分。</Typography.Paragraph>
		<AnswerEntry active={filling} questions={keyQuestions} onChange={setKeyQuestions} readOnly={busy}/>
	</Modal>
	{template.status === 'published' && !missing.length && <Button disabled={busy || !template.questions.some(q => q.type !== 'subjective')} onClick={openReview}>调整答案与评分</Button>}
	<Modal width={850} title='答案与评分复核' open={!!base} onCancel={() => !busy && window.confirm('确定取消答案与评分复核？本次修改将不会保存。') && setBase(undefined)} footer={<Space><Button disabled={busy} onClick={() => window.confirm('确定取消答案与评分复核？本次修改将不会保存。') && setBase(undefined)}>取消</Button><Button loading={busy} onClick={() => run()}>预览影响</Button><Button type='primary' loading={busy} disabled={!report || !confirmed} onClick={() => run(true)}>确认复核并重新计分</Button></Space>}>
		<Space direction='vertical' size={20} style={{width: '100%'}}>
			<Typography.Paragraph>预览受影响的答卷及分数，确认后重新计分并进入待发布状态。</Typography.Paragraph>
			<Form layout='vertical' disabled={busy}><Form.Item label='题目'><Select value={questionId} onChange={setQuestionId} options={template.questions.filter(q => q.type !== 'subjective').map(q => ({value: q.id, label: `第 ${q.number} 题 · ${q.points} 分`}))}/></Form.Item>
				{entry && question && <>
					{question.type === 'single' && (
						<Form.Item label='单选题异常模式'>
							<Space wrap size={10} align='center'>
								<Switch
									checked={isSingleAnomalyRule(rule)}
									disabled={busy}
									onChange={checked => {
										const nextRule: ObjectiveRule = checked ? {mode: 'any_of'} : {mode: 'exact'};
										const nextAnswer = !checked && Array.isArray(entry.answer) && entry.answer.length > 1 ? entry.answer.slice(0, 1) : entry.answer;
										patch({rule: nextRule, answer: nextAnswer});
									}}
								/>
								<span>允许设置多个可接受答案，考生选涂任意一个即得满分</span>
								{isSingleAnomalyRule(rule) && <Tag color='orange' style={{marginInlineEnd: 0}}>异常多答已开启</Tag>}
							</Space>
						</Form.Item>
					)}
					<Form.Item label={question.type === 'single' && isSingleAnomalyRule(rule) ? '可接受标准答案（选涂任意一个即给满分）' : '标准答案'}>
						{question.type === 'single' && !isSingleAnomalyRule(rule)
							? (
								<Select
									value={(entry.answer || [])[0]}
									options={'ABCDEFG'.slice(0, question.options || 4).split('').map(value => ({label: value, value}))}
									onChange={val => patch({answer: val ? [val] : []})}
								/>
							)
							: (
								<Select
									mode='multiple'
									value={entry.answer}
									options={'ABCDEFG'.slice(0, question.options || 4).split('').map(value => ({label: value, value}))}
									onChange={answer => patch({answer: [...answer].sort()})}
								/>
							)}
					</Form.Item>
					<Form.Item
						label={
							<Space size={8}>
								<span>给分方式</span>
								{question.type === 'multiple' && template.questions.filter(q => q.type === 'multiple').length > 1 && (
									<Button
										size='small'
										type='link'
										style={{paddingInline: 0, height: 'auto'}}
										disabled={busy}
										onClick={() => {
											const multiIds = new Set(template.questions.filter(q => q.type === 'multiple').map(q => q.id));
											setJson(JSON.stringify(draft.map(q => multiIds.has(q?.id) ? {...q, rule: structuredClone(rule)} : q), null, 2));
											setReport(undefined);
											setConfirmed(false);
											message.success(`已将当前规则同步到全部 ${multiIds.size} 道多选题，请点击「预览影响」`);
										}}
									>
										应用到全部多选题
									</Button>
								)}
							</Space>
						}
					>
						<ObjectiveRuleEditor
							value={rule}
							points={question.points}
							optionsCount={question.options || 4}
							answer={entry.answer || []}
							questionType={question.type === 'multiple' ? 'multiple' : 'single'}
							readOnly={busy}
							onChange={nextRule => {
								const trimmed = question.type === 'single' && nextRule.mode !== 'any_of' && Array.isArray(entry.answer) && entry.answer.length > 1
									? entry.answer.slice(0, 1)
									: entry.answer;
								patch({rule: nextRule, answer: trimmed});
							}}
						/>
					</Form.Item>
				</>}
			</Form>
			<Collapse items={[{
				key: 'json', label: '高级 JSON', children: <Input.TextArea disabled={busy} value={json} rows={10} onChange={e => {
					setJson(e.target.value);
					setReport(undefined);
					setConfirmed(false);
				}} aria-label='答案与评分规则JSON'/>,
			}]}/>
			<Input.TextArea disabled={busy} value={reason} rows={2} onChange={e => setReason(e.target.value)} placeholder='调整说明（选填）'/>
			{report && <>
				<Alert type='warning' message={`共 ${report.affected_submissions} 份答卷，${report.changed_scores} 份的小题分有变化，其中 ${report.changed_totals} 份的合计分有变化。确认后需重新发布成绩。`}/>
				<Table rowKey='id' dataSource={report.question_changes} pagination={false} columnChooser={false} exportable={false} columns={[
					{title: '题号', dataIndex: 'number'},
					{title: '原答案与评分规则', dataIndex: 'before', render: keyDescription},
					{title: '新答案与评分规则', dataIndex: 'after', render: keyDescription},
				]}/>
				<Table rowKey='id' dataSource={report.rows} pagination={{defaultPageSize: 50}} columns={[
					{title: '考号', dataIndex: 'candidate_number'},
					{title: '小题分变化', render: (_, row) => row.score_changes.length ? row.score_changes.map((s, idx) => <Fragment key={`${s.number}-${idx}`}>{idx > 0 ? '，' : null}第 {s.number} 题 {s.before ?? '待计分'} <ArrowRightOutlined /> {s.after}</Fragment>) : '无'},
					{title: '原合计', dataIndex: 'before'},
					{title: '新合计', dataIndex: 'after'},
				]}/>
				<Checkbox disabled={busy} checked={confirmed} onChange={e => setConfirmed(e.target.checked)}>已核对影响范围，确认进入复核并重新计分</Checkbox>
			</>}
		</Space>
	</Modal></>;
}
