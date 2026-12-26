import {useState} from 'react';
import {
	App,
	Card,
	Space,
	Switch,
	Tag,
	Typography,
} from 'antd';
import {send, useResource} from './api';
import {bjtDateTime} from './beijingTime';
import {ErrorNotice} from './ErrorNotice';

type ReviewChatSetting = {
	enabled: boolean;
	updated_at?: number | null;
	updated_by_name?: string;
};

const path = '/system/review-chat-setting';

export default function ReviewChatSettings() {
	const resource = useResource<ReviewChatSetting | null>(path, null, {live: false});
	const {message} = App.useApp();
	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState('');

	const data = resource.data;
	const enabled = data ? Boolean(data.enabled) : true;

	async function toggle(next: boolean) {
		if (saving || resource.loading) {
			return;
		}

		setSaving(true);
		setSaveError('');
		try {
			const saved = await send<ReviewChatSetting>(path, {enabled: next}, 'PUT');
			resource.setData(saved);
			message.success(saved.enabled ? '已开启阅卷聊天室' : '已关闭阅卷聊天室');
		} catch (error) {
			setSaveError((error as Error).message);
		} finally {
			setSaving(false);
		}
	}

	return (
		<Card
			title='阅卷聊天室'
			extra={data ? <Tag color={enabled ? 'green' : 'default'}>{enabled ? '已开启' : '已关闭'}</Tag> : null}
			loading={resource.loading}
		>
			<ErrorNotice error={resource.error || saveError} retry={resource.error ? resource.reload : undefined} />
			{data && !resource.error && (
				<Space direction='vertical' size={14} style={{width: '100%', maxWidth: 640}}>
					<div style={{
						display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16,
					}}>
						<div>
							<Typography.Text strong>启用阅卷聊天室</Typography.Text>
							<div>
								<Typography.Text type='secondary'>
									允许批阅同一道主观题的教师在阅卷页内进行实时文字与语音交流、附加匿名作答讨论并申请同屏查看批阅画面；题卡成绩发布锁定后，聊天记录将自动删除。
								</Typography.Text>
							</div>
						</div>
						<Switch checked={enabled} loading={saving} onChange={next => void toggle(next)} />
					</div>
					{data.updated_at && (
						<Typography.Text type='secondary' style={{fontSize: 12}}>
							最近更新：{bjtDateTime(data.updated_at * 1000)}{data.updated_by_name ? ` · ${data.updated_by_name}` : ''}
						</Typography.Text>
					)}
				</Space>
			)}
		</Card>
	);
}
