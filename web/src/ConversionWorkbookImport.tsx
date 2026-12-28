import {useState} from 'react';
import {
	Alert,
	App,
	Checkbox,
	Collapse,
	Input,
	InputNumber,
	Modal,
	Select,
	Space,
	Typography,
	Upload,
} from 'antd';
import {Button} from './Button';
import {Table} from './DataTable';
import {request, useResource, type Row} from './api';

type Workbook = {sheets: string[]; sheet: string; header_row: number; headers: string[]; converted_column: number; sample: string[][]; row_count: number};
type Mapping = {raw_column: number; converted_column: number; name: string; enabled: boolean};
type Preview = {preview_sha: string; schemes: {config: Row; row_count: number; skipped: number; duplicates: number; sample: Row[]}[]};

export function ConversionWorkbookImport({open, projectId, onClose, onSaved}: {
	open: boolean; projectId?: string; onClose: () => void; onSaved: () => Promise<unknown>;
}) {
	const {message} = App.useApp();
	const projects = useResource<Row[]>(open ? '/projects' : null, []);
	const [file, setFile] = useState<File>();
	const [importKey] = useState(() => crypto.randomUUID());
	const [book, setBook] = useState<Workbook | null>(null);
	const [sheet, setSheet] = useState('');
	const [header, setHeader] = useState(0);
	const [project, setProject] = useState(projectId || '');
	const [showArchived, setShowArchived] = useState(false);
	const [mappings, setMappings] = useState<Mapping[]>([]);
	const [match, setMatch] = useState<'exact' | 'up' | 'down'>('down');
	const [bounds, setBounds] = useState<'error' | 'clamp'>('clamp');
	const [preview, setPreview] = useState<Preview | null>(null);
	const [busy, setBusy] = useState('');
	const [error, setError] = useState('');
	const invalidate = () => {
		setPreview(null);
		setError('');
	};

	async function inspect(next: File, nextSheet = '', nextHeader = 0) {
		setFile(next);
		setBusy('inspect');
		setError('');
		setPreview(null);
		try {
			const data = new FormData();
			data.append('file', next);
			data.append('sheet', nextSheet);
			data.append('header_row', String(nextHeader));
			const result = await request<Workbook>('/score-conversions/workbook-columns', {method: 'POST', body: data});
			setBook(result);
			setSheet(result.sheet);
			setHeader(result.header_row);
			setMappings(result.headers.map((name, index) => ({
				raw_column: index,
				converted_column: result.converted_column, name,
				enabled: index !== result.converted_column && result.sample.some(row => /^\d+(?:\.\d+)?$/.test(row[index] || '')),
			})).filter(row => row.raw_column !== result.converted_column));
		} catch (failure) {
			setBook(null);
			setMappings([]);
			setError((failure as Error).message);
		} finally {
			setBusy('');
		}
	}

	async function submit(action: 'preview' | 'import') {
		if (!file || !book || busy) {
			return;
		}

		const chosen = mappings.filter(row => row.enabled);
		if (!chosen.length) {
			setError('请至少选择一个科目列');
			return;
		}

		if (!match) {
			setError('请先确认这份表使用原始分下限、上限还是精确匹配');
			return;
		}

		setBusy(action);
		setError('');
		try {
			const data = new FormData();
			data.append('file', file);
			data.append('sheet', sheet);
			data.append('header_row', String(header));
			data.append('project_id', project);
			data.append('mappings', JSON.stringify(chosen));
			data.append('match', match);
			data.append('bounds', bounds);
			data.append('action', action);
			data.append('import_key', importKey);
			if (preview) {
				data.append('preview_sha', preview.preview_sha);
			}

			const result = await request<Preview & {created: number}>('/score-conversions/workbook-import', {method: 'POST', body: data, timeoutMs: 30000});
			if (action === 'preview') {
				setPreview(result);
			} else {
				message.success(`已建立 ${result.created} 个科目赋分方案，可在考试科目中选择绑定`);
				await onSaved();
				onClose();
			}
		} catch (failure) {
			setError((failure as Error).message);
		} finally {
			setBusy('');
		}
	}

	const columns = book?.headers.map((name, value) => ({value, label: `${value + 1} · ${name}`})) || [];
	return <Modal title='批量导入科目赋分表' open={open} width={1000} onCancel={() => !busy && onClose()}
		maskClosable={!busy} destroyOnHidden styles={{body: {maxHeight: '72vh', overflow: 'auto'}}}
		footer={<Space><Button disabled={!!busy} onClick={onClose}>取消</Button>
			<Button disabled={!book || !!busy} loading={busy === 'preview'} onClick={() => void submit('preview')}>校验并预览</Button>
			<Button type='primary' disabled={!preview || !!busy} loading={busy === 'import'} onClick={() => void submit('import')}>导入所选方案</Button></Space>}>
		<Space direction='vertical' size={16} style={{width: '100%'}}>
			<Typography.Text>左侧为赋分，各科列为对应原始分。支持 Excel、CSV、TSV，保留原始分小数；空白与“—”跳过。</Typography.Text>
			<Space wrap>
				<Upload accept='.xlsx,.csv,.tsv' showUploadList={false} disabled={!!busy} beforeUpload={next => {
					void inspect(next);
					return false;
				}}>
					<Button loading={busy === 'inspect'}>选择赋分大表</Button>
				</Upload>
				<Typography.Text>{file?.name}</Typography.Text>
				<Select
					aria-label='来源考试'
					placeholder='选择来源考试'
					value={project || undefined}
					allowClear
					disabled={!!busy}
					style={{minWidth: 240}}
					options={projects.data
						.filter(p => p.category !== 'statistics' && (showArchived || p.exam_status !== 'archived' || p.id === projectId || p.id === project))
						.map(p => ({value: p.id, label: p.exam_status === 'archived' ? `${p.name}（已归档）` : p.name}))}
					onChange={value => {
						setProject(value || '');
						invalidate();
					}}
				/>
				{(projects.data.some(p => p.category !== 'statistics' && p.exam_status === 'archived' && p.id !== projectId) || showArchived) && (
					<Checkbox
						checked={showArchived}
						disabled={!!busy}
						onChange={e => {
							const next = e.target.checked;
							setShowArchived(next);
							if (!next && project && project !== projectId && projects.data.find(p => p.id === project)?.exam_status === 'archived') {
								setProject('');
								invalidate();
							}
						}}
					>
						显示已归档
					</Checkbox>
				)}
			</Space>
			{error && <Alert type='error' showIcon message={error} />}
			{book && <>
				<Space wrap>
					<Select aria-label='工作表' value={sheet} options={book.sheets.map(value => ({value, label: value}))} disabled={!!busy}
						style={{minWidth: 180}} onChange={value => {
							setSheet(value);
							invalidate();
							if (file) {
								void inspect(file, value, 0);
							}
						}} />
					<span>表头行</span><InputNumber aria-label='表头行' min={1} max={100} value={header} disabled={!!busy}
						onChange={value => {
							setHeader(value || 1);
							invalidate();
						}} />
					<Button disabled={!file || !!busy} onClick={() => file && void inspect(file, sheet, header)}>重新读取表头</Button>
					<Typography.Text type='secondary'>{book.row_count} 行数据</Typography.Text>
				</Space>
				<Space wrap>
					<span>匹配规则</span><Select aria-label='赋分匹配规则' placeholder='请选择匹配规则' value={match} disabled={!!busy} style={{minWidth: 250}}
						options={[{value: 'exact', label: '原始分精确匹配'}, {value: 'down', label: '按原始分下限向下匹配'}, {value: 'up', label: '按原始分上限向上匹配'}]}
						onChange={value => {
							setMatch(value);
							invalidate();
						}} />
					<Select aria-label='赋分表上下界' value={bounds} disabled={!!busy} style={{minWidth: 230}}
						options={[{value: 'error', label: '超出表范围时提示补齐'}, {value: 'clamp', label: '超出范围取最低或最高赋分'}]}
						onChange={value => {
							setBounds(value);
							invalidate();
						}} />
				</Space>
				<Table<Mapping> rowKey='raw_column' dataSource={mappings} pagination={false} exportable={false} columnChooser={false} query=''
					columns={[
						{
							title: '导入', render: (_, row) => <Checkbox checked={row.enabled} disabled={!!busy} onChange={e => {
								setMappings(old => old.map(r => r.raw_column === row.raw_column ? {...r, enabled: e.target.checked} : r));
								invalidate();
							}} />,
						},
						{title: '原始分列', render: (_, row) => book.headers[row.raw_column]},
						{
							title: '方案名称', render: (_, row) => <Input value={row.name} disabled={!!busy} onChange={e => {
								setMappings(old => old.map(r => r.raw_column === row.raw_column ? {...r, name: e.target.value} : r));
								invalidate();
							}} />,
						},
						{
							title: '对应赋分列', render: (_, row) => <Select aria-label={`${row.name}对应赋分列`} value={row.converted_column} options={columns} disabled={!!busy} style={{minWidth: 180}}
								onChange={value => {
									setMappings(old => old.map(r => r.raw_column === row.raw_column ? {...r, converted_column: value} : r));
									invalidate();
								}} />,
						},
					]} />
				<Collapse items={[{
					key: 'source', label: '查看原表样例', children: <Table<Row> pagination={false} exportable={false} query='' columnChooser={false}
						rowKey='id' dataSource={book.sample.map((row, index) => ({id: String(index), ...Object.fromEntries(row.map((value, i) => [String(i), value]))}))}
						columns={book.headers.map((title, i) => ({title, dataIndex: String(i)}))} />,
				}]} />
			</>}
			{preview && <Collapse defaultActiveKey={['0']} items={preview.schemes.map((entry, index) => ({
				key: String(index),
				label: `${entry.config.name} · ${entry.row_count} 个原始分阈值 · 跳过 ${entry.skipped} 个空档`,
				children: <Table<Row> rowKey='raw' dataSource={entry.sample} pagination={false} exportable={false} columnChooser={false} query=''
					columns={[{title: '原始分', dataIndex: 'raw'}, {title: '赋分', dataIndex: 'converted'}]} />,
			}))} />}
		</Space>
	</Modal>;
}
