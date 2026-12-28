import {useState} from 'react';
import {
	App,
	Card,
	Divider,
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
	text_enabled: boolean;
	voice_enabled: boolean;
	screen_share_enabled: boolean;
	force_webrtc: boolean;
	updated_at?: number | null;
	updated_by_name?: string;
};

type ToggleKey = 'enabled' | 'text_enabled' | 'voice_enabled' | 'screen_share_enabled' | 'force_webrtc';

const path = '/system/review-chat-setting';

function normalizeSetting(raw: ReviewChatSetting): ReviewChatSetting {
	return {
		...raw,
		enabled: Boolean(raw.enabled),
		text_enabled: raw.text_enabled ?? true,
		voice_enabled: raw.voice_enabled ?? true,
		screen_share_enabled: raw.screen_share_enabled ?? true,
		force_webrtc: Boolean(raw.force_webrtc),
	};
}

export default function ReviewChatSettings() {
	const resource = useResource<ReviewChatSetting | null>(path, null, {live: false});
	const {message} = App.useApp();
	const [savingKey, setSavingKey] = useState<ToggleKey | null>(null);
	const [saveError, setSaveError] = useState('');

	const data = resource.data ? normalizeSetting(resource.data) : null;
	const enabled = data ? data.enabled : true;
	const hasAnyModule = data ? (data.enabled && (data.text_enabled || data.voice_enabled || data.screen_share_enabled)) : true;
	const tagText = !enabled ? '已关闭' : hasAnyModule ? '已开启' : '未启用功能';
	const tagColor = hasAnyModule ? 'green' : 'default';

	async function updateField(key: ToggleKey, next: boolean) {
		if (!data || savingKey || resource.loading) {
			return;
		}

		setSavingKey(key);
		setSaveError('');
		const payload = {
			enabled: data.enabled,
			text_enabled: data.text_enabled,
			voice_enabled: data.voice_enabled,
			screen_share_enabled: data.screen_share_enabled,
			force_webrtc: data.force_webrtc,
			[key]: next,
		};
		try {
			const saved = normalizeSetting(await send<ReviewChatSetting>(path, payload, 'PUT'));
			resource.setData(saved);
			message.success('已保存阅卷聊天室设置');
		} catch (error) {
			setSaveError((error as Error).message);
		} finally {
			setSavingKey(null);
		}
	}

	const rowStyle: React.CSSProperties = {
		display: 'flex',
		justifyContent: 'space-between',
		alignItems: 'center',
		gap: 16,
	};

	const childDisabled = !enabled;

	return (
		<Card
			title='阅卷聊天室'
			extra={data ? <Tag color={tagColor}>{tagText}</Tag> : null}
			loading={resource.loading}
		>
			<ErrorNotice error={resource.error || saveError} retry={resource.error ? resource.reload : undefined} />
			{data && !resource.error && (
				<Space direction='vertical' size={14} style={{width: '100%', maxWidth: 640}}>
					<div style={rowStyle}>
						<div>
							<Typography.Text strong>启用阅卷聊天室</Typography.Text>
							<div>
								<Typography.Text type='secondary'>
									批阅同一道主观题的教师可在阅卷页内协作讨论；题卡成绩锁定后，聊天记录将自动清理。
								</Typography.Text>
							</div>
						</div>
						<Switch
							checked={data.enabled}
							loading={savingKey === 'enabled'}
							disabled={Boolean(savingKey && savingKey !== 'enabled')}
							onChange={next => void updateField('enabled', next)}
						/>
					</div>

					<Divider style={{margin: '2px 0'}} />

					<div style={rowStyle}>
						<div>
							<Typography.Text strong={enabled} type={childDisabled ? 'secondary' : undefined}>文字聊天</Typography.Text>
							<div>
								<Typography.Text type='secondary'>
									发送文字消息并附加匿名作答图交流评分标准。
								</Typography.Text>
							</div>
						</div>
						<Switch
							checked={data.text_enabled}
							loading={savingKey === 'text_enabled'}
							disabled={childDisabled || Boolean(savingKey && savingKey !== 'text_enabled')}
							onChange={next => void updateField('text_enabled', next)}
						/>
					</div>

					<div style={rowStyle}>
						<div>
							<Typography.Text strong={enabled} type={childDisabled ? 'secondary' : undefined}>实时语音</Typography.Text>
							<div>
								<Typography.Text type='secondary'>
									每道分配题提供一个公共语音频道，教师可自主加入或退出。
								</Typography.Text>
							</div>
						</div>
						<Switch
							checked={data.voice_enabled}
							loading={savingKey === 'voice_enabled'}
							disabled={childDisabled || Boolean(savingKey && savingKey !== 'voice_enabled')}
							onChange={next => void updateField('voice_enabled', next)}
						/>
					</div>

					<div style={rowStyle}>
						<div>
							<Typography.Text strong={enabled} type={childDisabled ? 'secondary' : undefined}>阅卷共享</Typography.Text>
							<div>
								<Typography.Text type='secondary'>
									通过在线列表向同事发起共享邀请或查看申请，双方同意后弹窗同步批阅画面。
								</Typography.Text>
							</div>
						</div>
						<Switch
							checked={data.screen_share_enabled}
							loading={savingKey === 'screen_share_enabled'}
							disabled={childDisabled || Boolean(savingKey && savingKey !== 'screen_share_enabled')}
							onChange={next => void updateField('screen_share_enabled', next)}
						/>
					</div>

					<Divider style={{margin: '2px 0'}} />

					<div style={rowStyle}>
						<div>
							<Typography.Text strong={enabled} type={childDisabled ? 'secondary' : undefined}>强制 WebRTC</Typography.Text>
							<div>
								<Typography.Text type='secondary'>
									开启后语音与共享画面仅使用点对点直连，连接失败时直接提示，不使用服务器中转。
								</Typography.Text>
							</div>
						</div>
						<Switch
							checked={data.force_webrtc}
							loading={savingKey === 'force_webrtc'}
							disabled={childDisabled || Boolean(savingKey && savingKey !== 'force_webrtc')}
							onChange={next => void updateField('force_webrtc', next)}
						/>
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
