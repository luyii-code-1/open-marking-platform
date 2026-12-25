import {bjtDateTime} from './beijingTime';
import {useEffect, useRef, useState} from 'react';
import {
	App,
	Card,
	Form,
	Input,
	Modal,
	Segmented,
	Space,
	Tag,
	Typography,
} from 'antd';
import {Table} from './DataTable';
import {Button} from './Button';
import {ErrorNotice} from './EntityTable';
import {
	send,
	useResource,
	type Row,
	type User,
} from './api';
import {registerPasskey} from './passkeys';
import {useAction} from './useAction';
import {useThemeMode, type ThemeMode} from './themeMode';
import {useWorkspaceNotifications} from './WorkspaceNotifications';

export function Account({user, section, onProfile, onLogout}: {user: User; section?: string; onProfile: (user: User) => void; onLogout: () => void}) {
	const [password, setPassword] = useState(''),
		[codes, setCodes] = useState<string[]>([]);
	const {mode: themeMode, setMode: setThemeMode} = useThemeMode();
	const teaching = useResource<Row[]>(user.role === 'teacher' ? '/teaching/mine' : null, []);
	const myPermissions = useResource<{school_tags: string[]; permission_tags: Row[]}>(user.role === 'teacher' ? '/teaching/my-permissions' : null, {school_tags: [], permission_tags: []});
	const passkeys = useResource<Row[]>('/auth/passkeys', []),
		profileAction = useAction(),
		passwordAction = useAction(),
		action = useAction(),
		{message} = App.useApp();
	const {dismissPasskeyAdvice} = useWorkspaceNotifications();
	const passwordCard = useRef<HTMLDivElement>(null);
	const passkeysCard = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const target = section === 'password' ? passwordCard.current : section === 'passkeys' ? passkeysCard.current : null;
		target?.scrollIntoView({block: 'start'});
	}, [section]);
	async function act(key: string, callback: () => Promise<void>) {
		const owner = key === 'profile' ? profileAction : key === 'password' ? passwordAction : action;
		await owner.run(key, async () => {
			try {
				await callback();
			} catch (e) {
				message.error((e as Error).message);
			}
		});
	}

	return <div className='account-grid'>
		<Card title='个人资料'><Form layout='vertical' disabled={profileAction.busy || passwordAction.busy} initialValues={{name: user.name}} onFinish={values => act('profile', async () => {
			const current = await send<User>('/auth/profile', values, 'PUT');
			onProfile(current);
			message.success('姓名已更新');
		})}>
			{user.role === 'manager' && <Form.Item label='成绩权限'>管理教师 · 全校成绩只读</Form.Item>}
			<Form.Item name='name' label='姓名' rules={[{required: true}]}><Input maxLength={100}/></Form.Item>
			<Button htmlType='submit' loading={profileAction.pending === 'profile'}>保存资料</Button>
		</Form><div style={{marginTop: 16, paddingTop: 12, borderTop: '1px solid var(--border-subtle, #e8e8e8)'}}><Typography.Text type='secondary' style={{display: 'block', marginBottom: 8}}>界面外观</Typography.Text><Segmented value={themeMode} onChange={value => setThemeMode(value as ThemeMode)} options={[{label: '浅色模式', value: 'light'}, {label: '深色模式', value: 'dark'}, {label: '跟随系统', value: 'system'}]}/></div></Card>
		{user.role === 'teacher' && <Card title='我的任教关系与权限标签'><ErrorNotice error={teaching.error || myPermissions.error} retry={() => Promise.all([teaching.reload(), myPermissions.reload()])}/>
			{(myPermissions.data.school_tags.length > 0 || myPermissions.data.permission_tags.length > 0) && <Space direction='vertical' size={6} style={{marginBottom: 12}}>
				{myPermissions.data.school_tags.length > 0 && <Space wrap size={6}><Typography.Text type='secondary'>所属学校：</Typography.Text>{myPermissions.data.school_tags.map(s => <Tag key={s} color='geekblue'>{s}</Tag>)}</Space>}
				{myPermissions.data.permission_tags.length > 0 && <Space wrap size={6}><Typography.Text type='secondary'>权限标签：</Typography.Text>{myPermissions.data.permission_tags.map(t => <Tag key={t.id} color={t.color || 'cyan'}>{t.name}（{t.summary}）</Tag>)}</Space>}
			</Space>}
			<Table rowKey={r => r.class_id} dataSource={teaching.data} loading={teaching.loading} columns={[{title: '年级', dataIndex: 'grade'}, {title: '班级', dataIndex: 'class_name'}, {title: '任教学科', render: (_, r) => (r.subject_labels ?? r.subjects)?.join('、') || (r.homeroom ? '—' : '待补全')}, {title: '班主任', render: (_, r) => r.homeroom ? '是' : '—'}]}/></Card>}
		<Card ref={passwordCard} title='账号安全'><Form layout='vertical' disabled={passwordAction.busy || action.busy} onFinish={values => act('password', async () => {
			await send('/auth/password', values);
			message.success('密码已修改，请重新登录');
			onLogout();
		})}>
			<Form.Item name='password' label='当前密码' rules={[{required: true}]}><Input.Password autoComplete='current-password'/></Form.Item>
			<Form.Item name='new_password' label='新密码' rules={[{required: true, min: 10}]}><Input.Password autoComplete='new-password'/></Form.Item>
			<Button htmlType='submit' loading={passwordAction.pending === 'password'}>修改密码并退出旧会话</Button>
		</Form></Card>
		<Card ref={passkeysCard} title='通行密钥与恢复码' extra={<Button onClick={passkeys.reload} loading={passkeys.loading}>刷新</Button>}>
			<ErrorNotice error={passkeys.error} retry={passkeys.reload}/>
			<Typography.Paragraph>使用设备上的通行密钥登录。恢复码用于“忘记密码”中的密码重置，每个恢复码仅可使用一次。</Typography.Paragraph>
			<Input.Password aria-label='验证当前密码' placeholder='先输入当前密码以管理密钥和恢复码' disabled={action.busy || passwordAction.busy} value={password} onChange={e => setPassword(e.target.value)} style={{maxWidth: 400, marginBottom: 12}}/>
			<Space wrap style={{marginBottom: 12}}>
				<Button disabled={!password.trim() || action.busy || passwordAction.busy} loading={action.pending === 'passkey'} onClick={() => act('passkey', async () => {
					await registerPasskey(password, '我的通行密钥');
					dismissPasskeyAdvice();
					await passkeys.reload();
					message.success('通行密钥已添加');
				})}>添加通行密钥</Button>
				<Button disabled={!password.trim() || action.busy || passwordAction.busy} loading={action.pending === 'recovery'} onClick={() => Modal.confirm({
					title: '重新生成恢复码？', content: '此前的恢复码将全部失效。', onOk: () => act('recovery', async () => {
						const response = await send<{codes: string[]}>('/auth/recovery-codes', {password});
						setCodes(response.codes);
					}),
				})}>生成恢复码</Button>
			</Space>
			<Table rowKey='id' dataSource={passkeys.data} loading={passkeys.loading} columns={[
				{title: '名称', dataIndex: 'name'},
				{title: '创建时间', dataIndex: 'created_at', render: value => bjtDateTime(value * 1000, {}, 'milliseconds')},
				{
					title: '操作', width: 100, render: (_, row) => <Button danger disabled={!password.trim() || action.busy || passwordAction.busy} loading={action.pending === `revoke:${row.id}`} onClick={() => act(`revoke:${row.id}`, async () => {
						await send(`/auth/passkeys/${row.id}/revoke`, {password});
						await passkeys.reload();
						message.success('密钥已撤销');
					})}>撤销</Button>,
				},
			]}/>
		</Card>
		<Modal title='保存恢复码' open={!!codes.length} onCancel={() => setCodes([])} footer={<Button onClick={() => setCodes([])}>已保存，关闭</Button>}>
			<Typography.Paragraph>这些恢复码只在此时展示，请保存到你可以安全取用的位置。</Typography.Paragraph><Input.TextArea readOnly rows={8} value={codes.join('\n')}/>
		</Modal>
	</div>;
}
