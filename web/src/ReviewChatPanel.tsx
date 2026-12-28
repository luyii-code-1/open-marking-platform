import {
	useCallback,
	useEffect,
	useRef,
	useState,
} from 'react';
import {
	App,
	Button,
	Checkbox,
	Dropdown,
	Empty,
	Input,
	Modal,
	Space,
	Spin,
	Tag,
	Typography,
} from 'antd';
import {
	AudioMutedOutlined,
	AudioOutlined,
	CloseOutlined,
	DownOutlined,
	EyeOutlined,
	PaperClipOutlined,
	PhoneOutlined,
	SendOutlined,
	SoundOutlined,
	StopOutlined,
	TeamOutlined,
} from '@ant-design/icons';
import {request, send, watchChanges} from './api';
import {loadImageSheet, type ReviewSheet} from './reviewImages';
import {ReviewImage} from './ReviewImage';
import {sendChatSignal, subscribeChatSocket} from './RealtimeStatus';
import {
	DEFAULT_REVIEW_CHAT_SETTING,
	normalizeReviewChatSetting,
	ReviewChatMesh,
	type ChatMember,
	type ChatMessage,
	type ReviewChatSetting,
	type SharedCursorState,
	type SharedScreenState,
	type WatchRequest,
} from './reviewChatTransport';
import './review-chat.css';

export type LocalMarkingLiveState = {
	taskId: string | null;
	questionLabel: string;
	status: 'marking' | 'reviewing' | 'idle';
	completedCount: number;
	zoom: number;
	pan: {x: number; y: number};
	inkEnhance: boolean;
	scoreText: string;
	scoreValue: number | null;
	subScores?: Record<string, number>;
	subScoresText?: Record<string, string>;
};

const sharedSheetCache = new Map<string, Promise<ReviewSheet>>();

function loadSharedTaskSheet(taskId: string): Promise<ReviewSheet> {
	const cached = sharedSheetCache.get(taskId);
	if (cached) {
		return cached;
	}

	const work = loadImageSheet(`/review-chat/tasks/${taskId}/image`).catch(error => {
		sharedSheetCache.delete(taskId);
		throw error;
	});
	sharedSheetCache.set(taskId, work);
	if (sharedSheetCache.size > 48) {
		const oldest = sharedSheetCache.keys().next().value;
		if (oldest) {
			sharedSheetCache.delete(oldest);
		}
	}

	return work;
}

function SharedAttachmentThumb({taskId, onPreview}: {taskId: string; onPreview: (sheet: ReviewSheet) => void}) {
	const [sheet, setSheet] = useState<ReviewSheet | null>(null);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		let cancelled = false;
		setFailed(false);
		void loadSharedTaskSheet(taskId).then(loaded => {
			if (!cancelled) {
				setSheet(loaded);
			}
		}).catch(() => {
			if (!cancelled) {
				setFailed(true);
			}
		});
		return () => {
			cancelled = true;
		};
	}, [taskId]);

	if (failed) {
		return <div className='rc-attach-thumb is-error'>作答图暂不可预览</div>;
	}

	if (!sheet) {
		return <div className='rc-attach-thumb is-loading'><Spin size='small' /></div>;
	}

	return (
		<button type='button' className='rc-attach-thumb' onClick={() => onPreview(sheet)} title='点击放大查看匿名作答'>
			<ReviewImage sheet={sheet} />
		</button>
	);
}

function formatClock(tsSec: number): string {
	const d = new Date(tsSec * 1000);
	const hh = String(d.getHours()).padStart(2, '0');
	const mm = String(d.getMinutes()).padStart(2, '0');
	return `${hh}:${mm}`;
}

function memberStatusLabel(status: string): string {
	if (status === 'reviewing') {
		return '回评中';
	}

	if (status === 'idle') {
		return '空闲';
	}

	return '批阅中';
}

function avatarInitial(name: string): string {
	const trimmed = name.trim();
	return trimmed ? trimmed.slice(0, 1).toUpperCase() : '?';
}

export function ReviewChatPanel({
	open,
	onClose,
	templateId,
	questionId,
	questionLabel,
	currentUserId,
	liveState,
	cursorRef,
	settings,
	onBadgeChange,
	onSharingChange,
}: {
	open: boolean;
	onClose: () => void;
	templateId: string;
	questionId: string;
	questionLabel: string;
	currentUserId: string;
	liveState: LocalMarkingLiveState;
	cursorRef: React.MutableRefObject<SharedCursorState>;
	settings?: Partial<ReviewChatSetting>;
	onBadgeChange: (info: {unread: number; onlineCount: number; sharing: boolean; voiceActive: boolean}) => void;
	onSharingChange: (sharing: boolean) => void;
}) {
	const {message} = App.useApp();
	const [fetchedSettings, setFetchedSettings] = useState<ReviewChatSetting>(DEFAULT_REVIEW_CHAT_SETTING);
	const [wsSettings, setWsSettings] = useState<ReviewChatSetting | null>(null);

	const effectiveSettings = wsSettings
		? wsSettings
		: (settings ? normalizeReviewChatSetting(settings) : fetchedSettings);

	const chatEnabled = effectiveSettings.enabled;
	const textEnabled = chatEnabled && effectiveSettings.text_enabled;
	const voiceEnabled = chatEnabled && effectiveSettings.voice_enabled;
	const screenShareEnabled = chatEnabled && effectiveSettings.screen_share_enabled;
	const forceWebRtc = effectiveSettings.force_webrtc;
	const anyModuleEnabled = textEnabled || voiceEnabled || screenShareEnabled;

	const [tab, setTab] = useState<'chat' | 'online'>('chat');
	const [selfClientId, setSelfClientId] = useState('');
	const [members, setMembers] = useState<ChatMember[]>([]);
	const [messages, setMessages] = useState<ChatMessage[]>([]);
	const [loadingHistory, setLoadingHistory] = useState(false);
	const [draftText, setDraftText] = useState('');
	const [attachCurrent, setAttachCurrent] = useState(false);
	const [sending, setSending] = useState(false);
	const [unread, setUnread] = useState(0);

	// Voice state (single channel per assigned question; explicit join/leave)
	const [voiceJoined, setVoiceJoined] = useState(false);
	const [micMuted, setMicMuted] = useState(true);
	const [speakerMuted, setSpeakerMuted] = useState(false);
	const [speaking, setSpeaking] = useState(false);
	const [transportError, setTransportError] = useState('');
	const [failedPeers, setFailedPeers] = useState<Record<string, string>>({});

	// Invite-only screen sharing state
	const [approvedViewers, setApprovedViewers] = useState<string[]>([]);
	const isStreaming = screenShareEnabled && approvedViewers.length > 0;
	const [incomingRequests, setIncomingRequests] = useState<WatchRequest[]>([]);
	const [watchingPeerId, setWatchingPeerId] = useState('');
	const approvedByPeersRef = useRef<Set<string>>(new Set());
	const [remoteScreens, setRemoteScreens] = useState<Record<string, SharedScreenState>>({});
	const [watchedSheet, setWatchedSheet] = useState<ReviewSheet | null>(null);
	const [watchedSheetLoading, setWatchedSheetLoading] = useState(false);
	const [viewerExpanded, setViewerExpanded] = useState(false);
	const [previewSheet, setPreviewSheet] = useState<ReviewSheet | null>(null);

	// Draggable panel position
	const [panelPos, setPanelPos] = useState({right: 20, bottom: 78});
	const panelDragRef = useRef<{x: number; y: number; right: number; bottom: number} | null>(null);

	const openRef = useRef(open);
	openRef.current = open;
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;
	const liveStateRef = useRef(liveState);
	liveStateRef.current = liveState;
	const isStreamingRef = useRef(isStreaming);
	isStreamingRef.current = isStreaming;
	const voiceEnabledRef = useRef(voiceEnabled);
	voiceEnabledRef.current = voiceEnabled;
	const screenShareEnabledRef = useRef(screenShareEnabled);
	screenShareEnabledRef.current = screenShareEnabled;
	const forceWebRtcRef = useRef(forceWebRtc);
	forceWebRtcRef.current = forceWebRtc;
	const voiceStateRef = useRef({
		voiceJoined, micMuted, speakerMuted, speaking,
	});
	voiceStateRef.current = {
		voiceJoined, micMuted, speakerMuted, speaking,
	};

	const msgListRef = useRef<HTMLDivElement>(null);
	const meshRef = useRef<ReviewChatMesh | null>(null);
	const hasSettingsProp = settings !== undefined;

	// Clear stale WS override whenever parent updates its settings prop
	useEffect(() => {
		setWsSettings(null);
	}, [
		settings?.enabled,
		settings?.text_enabled,
		settings?.voice_enabled,
		settings?.screen_share_enabled,
		settings?.force_webrtc,
	]);

	// Standalone fallback: fetch public settings and watch invalidations when prop is omitted
	useEffect(() => {
		if (hasSettingsProp) {
			return;
		}

		let cancelled = false;
		const loadSettings = () => {
			void request<Partial<ReviewChatSetting>>('/public/review-chat-setting').then(raw => {
				if (!cancelled && raw) {
					const next = normalizeReviewChatSetting(raw);
					setFetchedSettings(next);
					setWsSettings(null);
				}
			}).catch(() => {});
		};

		loadSettings();
		const unwatch = watchChanges(roots => {
			if (!roots || roots.includes('review-chat-setting')) {
				loadSettings();
			}
		});
		return () => {
			cancelled = true;
			unwatch();
		};
	}, [hasSettingsProp]);

	// Keep active tab valid when modules change
	useEffect(() => {
		if (!textEnabled && screenShareEnabled && tab === 'chat') {
			setTab('online');
		} else if (textEnabled && !screenShareEnabled && tab === 'online') {
			setTab('chat');
		}
	}, [textEnabled, screenShareEnabled, tab]);

	// Disconnect and close when all modules or master switch are disabled
	useEffect(() => {
		if (anyModuleEnabled) {
			return;
		}

		setVoiceJoined(false);
		setMicMuted(true);
		setSpeaking(false);
		setApprovedViewers([]);
		approvedByPeersRef.current.clear();
		setWatchingPeerId('');
		setIncomingRequests([]);
		setTransportError('');
		setFailedPeers({});
		meshRef.current?.disableMicrophone();
		onBadgeChange({
			unread: 0,
			onlineCount: 0,
			sharing: false,
			voiceActive: false,
		});
		onSharingChange(false);
		if (openRef.current) {
			onCloseRef.current();
		}
	}, [anyModuleEnabled, onBadgeChange, onSharingChange]);

	// Enforce voice disable immediately
	useEffect(() => {
		if (voiceEnabled) {
			return;
		}

		if (voiceJoined || !micMuted || speaking) {
			setVoiceJoined(false);
			setMicMuted(true);
			setSpeaking(false);
			meshRef.current?.disableMicrophone();
			if (selfClientId) {
				sendChatSignal({
					type: 'chat_presence',
					voice_joined: false,
					muted: true,
					speaking: false,
				});
			}
		}
	}, [voiceEnabled, voiceJoined, micMuted, speaking, selfClientId]);

	// Enforce screen sharing disable immediately
	useEffect(() => {
		if (screenShareEnabled) {
			return;
		}

		const hadShare = approvedViewers.length > 0 || Boolean(watchingPeerId) || incomingRequests.length > 0;
		if (hadShare) {
			setApprovedViewers([]);
			approvedByPeersRef.current.clear();
			setWatchingPeerId('');
			setIncomingRequests([]);
			setViewerExpanded(false);
			if (selfClientId) {
				sendChatSignal({
					type: 'chat_presence',
					revoke_viewers: true,
					current_task_id: null,
				});
			}
		}
	}, [screenShareEnabled, approvedViewers.length, watchingPeerId, incomingRequests.length, selfClientId]);

	// Clear WebRTC error banner when forceWebRtc is turned off
	useEffect(() => {
		if (!forceWebRtc) {
			setTransportError('');
			setFailedPeers({});
		}
	}, [forceWebRtc]);

	// Report badge & sharing status back to Marking toolbar
	useEffect(() => {
		if (!anyModuleEnabled) {
			return;
		}

		const uniqueUsers = new Set(members.map(m => m.user_id));
		onBadgeChange({
			unread: textEnabled ? unread : 0,
			onlineCount: uniqueUsers.size,
			sharing: isStreaming,
			voiceActive: voiceEnabled && voiceJoined && !micMuted,
		});
	}, [anyModuleEnabled, textEnabled, voiceEnabled, unread, members, isStreaming, voiceJoined, micMuted, onBadgeChange]);

	useEffect(() => {
		onSharingChange(isStreaming);
	}, [isStreaming, onSharingChange]);

	// Sync transport settings & scopes into live mesh
	useEffect(() => {
		meshRef.current?.setForceWebRtc(forceWebRtc);
	}, [forceWebRtc]);

	useEffect(() => {
		meshRef.current?.setModuleFlags(voiceEnabled, screenShareEnabled);
	}, [voiceEnabled, screenShareEnabled]);

	useEffect(() => {
		meshRef.current?.setShareScope(approvedViewers);
	}, [approvedViewers]);

	useEffect(() => {
		meshRef.current?.setWatchingPeer(watchingPeerId);
	}, [watchingPeerId]);

	useEffect(() => {
		if (open) {
			setUnread(0);
			requestAnimationFrame(() => {
				const el = msgListRef.current;
				if (el) {
					el.scrollTop = el.scrollHeight;
				}
			});
		}
	}, [open]);

	// Build & broadcast live screen + cursor snapshot while sharing with approved viewers
	const emitScreenSnapshot = useCallback((targetClientId?: string) => {
		if (!isStreamingRef.current || !screenShareEnabledRef.current) {
			return;
		}

		const cur = liveStateRef.current;
		const payload: SharedScreenState = {
			task_id: cur.taskId,
			question_label: cur.questionLabel,
			zoom: cur.zoom,
			pan: cur.pan,
			ink_enhance: cur.inkEnhance,
			score_text: cur.scoreText,
			sub_scores_text: cur.subScoresText,
			completed_count: cur.completedCount,
			cursor: {...cursorRef.current},
			ts: Date.now(),
		};
		meshRef.current?.broadcastScreenState(payload, targetClientId);
	}, [cursorRef]);

	// Initialize WebRTC mesh once per assigned question room (persists across answer sheets)
	useEffect(() => {
		if (!anyModuleEnabled || !templateId || !questionId) {
			return;
		}

		const mesh = new ReviewChatMesh(
			{templateId, questionId},
			{
				onScreenState(fromClientId, state) {
					setRemoteScreens(prev => ({...prev, [fromClientId]: state}));
				},
				onSpeakingChange(nextSpeaking) {
					setSpeaking(nextSpeaking);
					sendChatSignal({type: 'chat_presence', speaking: nextSpeaking});
				},
				onTransportError(peerClientId, reason) {
					if (!forceWebRtcRef.current) {
						return;
					}

					setFailedPeers(prev => ({...prev, [peerClientId]: reason}));
					setTransportError(reason);
				},
				onPeerConnectionState(peerClientId, state) {
					if (state === 'connected') {
						setFailedPeers(prev => {
							if (!(peerClientId in prev)) {
								return prev;
							}

							const next = {...prev};
							delete next[peerClientId];
							if (Object.keys(next).length === 0) {
								setTransportError('');
							}

							return next;
						});
					}
				},
			},
			{
				forceWebRtc: forceWebRtcRef.current,
				voiceEnabled: voiceEnabledRef.current,
				screenShareEnabled: screenShareEnabledRef.current,
			},
		);
		meshRef.current = mesh;
		return () => {
			mesh.destroy();
			if (meshRef.current === mesh) {
				meshRef.current = null;
			}
		};
	}, [anyModuleEnabled, templateId, questionId]);

	// Load persisted message history when text chat is active
	useEffect(() => {
		if (!textEnabled || !templateId || !questionId) {
			setMessages([]);
			setLoadingHistory(false);
			return;
		}

		let cancelled = false;
		setLoadingHistory(true);
		setMessages([]);
		setUnread(0);

		void request<{items: ChatMessage[]}>(`/review-chat/messages?template_id=${encodeURIComponent(templateId)}&question_id=${encodeURIComponent(questionId)}`).then(res => {
			if (!cancelled) {
				setMessages(Array.isArray(res?.items) ? res.items : []);
				requestAnimationFrame(() => {
					const el = msgListRef.current;
					if (el) {
						el.scrollTop = el.scrollHeight;
					}
				});
			}
		}).catch(() => {
			if (!cancelled) {
				setMessages([]);
			}
		}).finally(() => {
			if (!cancelled) {
				setLoadingHistory(false);
			}
		});
		return () => {
			cancelled = true;
		};
	}, [textEnabled, templateId, questionId]);

	// Reset room-scoped sharing/voice state when switching questions
	useEffect(() => {
		setMembers([]);
		setSelfClientId('');
		setApprovedViewers([]);
		approvedByPeersRef.current.clear();
		setWatchingPeerId('');
		setRemoteScreens({});
		setIncomingRequests([]);
		setViewerExpanded(false);
		setVoiceJoined(false);
		setMicMuted(true);
		setSpeaking(false);
		setTransportError('');
		setFailedPeers({});
		setUnread(0);
	}, [templateId, questionId]);

	// Join question room over WS & listen to chat events
	useEffect(() => {
		if (!anyModuleEnabled || !templateId || !questionId) {
			return;
		}

		function joinRoom() {
			const cur = liveStateRef.current;
			const vs = voiceStateRef.current;
			sendChatSignal({
				type: 'chat_join',
				template_id: templateId,
				question_id: questionId,
				status: cur.status,
				completed_count: cur.completedCount,
				voice_joined: voiceEnabledRef.current && vs.voiceJoined,
				muted: vs.micMuted,
			});
		}

		const unsub = subscribeChatSocket(event => {
			if (event.type === 'chat_settings_updated' && event.settings) {
				setWsSettings(normalizeReviewChatSetting(event.settings as Partial<ReviewChatSetting>));
			} else if (event.type === 'chat_joined' && event.template_id === templateId && event.question_id === questionId) {
				if (event.settings) {
					setWsSettings(normalizeReviewChatSetting(event.settings as Partial<ReviewChatSetting>));
				}

				const cid = String(event.client_id || '');
				setSelfClientId(cid);
				setApprovedViewers([]);
				meshRef.current?.setSelfClientId(cid);
				const list = Array.isArray(event.members) ? (event.members as ChatMember[]) : [];
				setMembers(list);
				meshRef.current?.syncRoster(list);
			} else if (event.type === 'chat_roster' && event.template_id === templateId && event.question_id === questionId) {
				const list = Array.isArray(event.members) ? (event.members as ChatMember[]) : [];
				const activeIds = new Set(list.map(m => m.client_id));
				setMembers(list);
				setApprovedViewers(prev => {
					const next = prev.filter(id => activeIds.has(id));
					return next.length === prev.length ? prev : next;
				});
				setIncomingRequests(prev => {
					const next = prev.filter(r => activeIds.has(r.from_client_id));
					return next.length === prev.length ? prev : next;
				});
				for (const peerId of [...approvedByPeersRef.current]) {
					if (!activeIds.has(peerId)) {
						approvedByPeersRef.current.delete(peerId);
					}
				}

				meshRef.current?.syncRoster(list);
				setWatchingPeerId(prev => (prev && activeIds.has(prev) && approvedByPeersRef.current.has(prev)) ? prev : '');
			} else if (event.type === 'chat_message' && event.data) {
				const incoming = event.data as ChatMessage;
				if (incoming.template_id !== templateId || incoming.question_id !== questionId) {
					return;
				}

				setMessages(prev => prev.some(m => m.id === incoming.id) ? prev : [...prev, incoming].slice(-200));
				if (!openRef.current && incoming.user_id !== currentUserId) {
					setUnread(n => n + 1);
				}

				requestAnimationFrame(() => {
					const el = msgListRef.current;
					if (el) {
						el.scrollTop = el.scrollHeight;
					}
				});
			} else if (event.type === 'chat_rtc_signal' && event.from_client_id && event.signal) {
				void meshRef.current?.handleRtcSignal(String(event.from_client_id), event.signal as Record<string, any>);
			} else if (event.type === 'chat_watch_request' && event.from_client_id && screenShareEnabledRef.current) {
				const req: WatchRequest = {
					kind: 'request',
					from_client_id: String(event.from_client_id),
					from_user_id: String(event.from_user_id || ''),
					from_user_name: String(event.from_user_name || '同事'),
				};
				setIncomingRequests(prev => prev.some(r => r.from_client_id === req.from_client_id && r.kind === req.kind) ? prev : [...prev, req]);
			} else if (event.type === 'chat_watch_invite' && event.from_client_id && screenShareEnabledRef.current) {
				const req: WatchRequest = {
					kind: 'invite',
					from_client_id: String(event.from_client_id),
					from_user_id: String(event.from_user_id || ''),
					from_user_name: String(event.from_user_name || '同事'),
				};
				setIncomingRequests(prev => prev.some(r => r.from_client_id === req.from_client_id && r.kind === req.kind) ? prev : [...prev, req]);
			} else if (event.type === 'chat_watch_response' && event.from_client_id) {
				const peerId = String(event.from_client_id);
				const name = String(event.from_user_name || '对方');
				if (event.accepted) {
					approvedByPeersRef.current.add(peerId);
					setWatchingPeerId(peerId);
					if (!event.from_invite) {
						message.success(`${name} 已同意共享阅卷画面`);
					}
				} else {
					approvedByPeersRef.current.delete(peerId);
					message.info(`${name} 暂未同意共享画面`);
				}
			} else if (event.type === 'chat_watch_invite_response' && event.from_client_id) {
				const peerId = String(event.from_client_id);
				const name = String(event.from_user_name || '对方');
				if (event.accepted) {
					setApprovedViewers(prev => prev.includes(peerId) ? prev : [...prev, peerId]);
					message.success(`${name} 已接受共享邀请`);
					window.setTimeout(() => emitScreenSnapshot(peerId), 120);
				} else {
					setApprovedViewers(prev => prev.filter(id => id !== peerId));
					message.info(`${name} 暂未接受共享邀请`);
				}
			} else if (event.type === 'chat_watch_revoked' && event.from_client_id) {
				const peerId = String(event.from_client_id);
				const name = String(event.from_user_name || '对方');
				if (event.reason === 'viewer_stopped') {
					setApprovedViewers(prev => prev.filter(id => id !== peerId));
					message.info(`${name} 已退出观看`);
				} else {
					approvedByPeersRef.current.delete(peerId);
					setWatchingPeerId(prev => {
						if (prev === peerId) {
							message.info(`${name} 已停止画面共享`);
							return '';
						}

						return prev;
					});
				}
			} else if (event.type === 'chat_screen_state' && event.from_client_id && event.state) {
				setRemoteScreens(prev => ({...prev, [String(event.from_client_id)]: event.state as SharedScreenState}));
			} else if (event.type === 'chat_screen_state_failed') {
				const reason = String(event.reason || '画面同步失败');
				setTransportError(reason);
			} else if (event.type === 'chat_voice_denied') {
				setVoiceJoined(false);
				setMicMuted(true);
				setSpeaking(false);
				meshRef.current?.disableMicrophone();
				message.warning(String(event.reason || '实时语音已关闭'));
			} else if (event.type === 'chat_kicked' || event.type === 'chat_denied') {
				if (event.template_id && (event.template_id !== templateId || event.question_id !== questionId)) {
					return;
				}

				setSelfClientId('');
				setMembers([]);
				setApprovedViewers([]);
				approvedByPeersRef.current.clear();
				setVoiceJoined(false);
				setMicMuted(true);
				setSpeaking(false);
				setWatchingPeerId('');
				setIncomingRequests([]);
				meshRef.current?.disableMicrophone();
				meshRef.current?.syncRoster([]);
				if (event.type === 'chat_kicked' && openRef.current) {
					message.info(String(event.reason || '当前已退出阅卷聊天室'));
					onCloseRef.current();
				}
			} else if (event.type === 'chat_voice_chunk' && event.data && event.mime) {
				const seq = typeof event.seq === 'number' && Number.isInteger(event.seq) ? event.seq : undefined;
				meshRef.current?.playRelayedVoiceChunk(String(event.from_client_id || ''), String(event.mime), String(event.data), seq);
			}
		}, connected => {
			if (connected) {
				joinRoom();
			}
		});

		return () => {
			unsub();
			sendChatSignal({type: 'chat_leave'});
		};
	}, [anyModuleEnabled, templateId, questionId, currentUserId, message, emitScreenSnapshot]);

	// Push presence updates when marking status / completed count / voice / sharing changes
	const sharedTaskId = isStreaming ? liveState.taskId : null;
	useEffect(() => {
		if (!selfClientId) {
			return;
		}

		sendChatSignal({
			type: 'chat_presence',
			status: liveState.status,
			completed_count: liveState.completedCount,
			current_task_id: sharedTaskId,
			voice_joined: voiceEnabled && voiceJoined,
			muted: voiceEnabled ? micMuted : true,
		});
	}, [selfClientId, liveState.status, liveState.completedCount, sharedTaskId, voiceEnabled, voiceJoined, micMuted]);

	useEffect(() => {
		meshRef.current?.setVoiceState(voiceEnabled && voiceJoined, micMuted, speakerMuted);
		if (selfClientId) {
			meshRef.current?.syncRoster(members);
		}
	}, [voiceEnabled, voiceJoined, micMuted, speakerMuted, selfClientId, members]);

	// Broadcast state immediately on task/zoom/pan/score change + cursor heartbeat while sharing
	useEffect(() => {
		if (!isStreaming) {
			return;
		}

		emitScreenSnapshot();
	}, [
		isStreaming,
		approvedViewers,
		liveState.taskId,
		liveState.zoom,
		liveState.pan.x,
		liveState.pan.y,
		liveState.inkEnhance,
		liveState.scoreText,
		liveState.completedCount,
		emitScreenSnapshot,
	]);

	useEffect(() => {
		if (!isStreaming) {
			return;
		}

		let lastSig = '';
		const timer = window.setInterval(() => {
			const c = cursorRef.current;
			const sig = `${c.rx.toFixed(3)},${c.ry.toFixed(3)},${c.visible ? 1 : 0},${c.down ? 1 : 0}`;
			if (sig !== lastSig) {
				lastSig = sig;
				emitScreenSnapshot();
			}
		}, 50);
		return () => window.clearInterval(timer);
	}, [isStreaming, cursorRef, emitScreenSnapshot]);

	// Load anonymous sheet image for the watched colleague's current task
	const watchedScreen = watchingPeerId ? remoteScreens[watchingPeerId] : undefined;
	const watchedTaskId = watchedScreen?.task_id || '';
	useEffect(() => {
		if (!watchedTaskId) {
			setWatchedSheet(null);
			setWatchedSheetLoading(false);
			return;
		}

		let cancelled = false;
		setWatchedSheetLoading(true);
		void loadSharedTaskSheet(watchedTaskId).then(sheet => {
			if (!cancelled) {
				setWatchedSheet(sheet);
			}
		}).catch(() => {
			if (!cancelled) {
				setWatchedSheet(null);
			}
		}).finally(() => {
			if (!cancelled) {
				setWatchedSheetLoading(false);
			}
		});
		return () => {
			cancelled = true;
		};
	}, [watchedTaskId]);

	function joinVoice() {
		if (!voiceEnabled) {
			return;
		}

		setVoiceJoined(true);
		setMicMuted(true);
		meshRef.current?.unlockPlayback();
	}

	function leaveVoice() {
		meshRef.current?.disableMicrophone();
		setVoiceJoined(false);
		setMicMuted(true);
		setSpeaking(false);
	}

	async function toggleMic() {
		if (!voiceEnabled || !voiceJoined) {
			return;
		}

		if (micMuted) {
			try {
				await meshRef.current?.enableMicrophone();
				setMicMuted(false);
			} catch (error) {
				message.error((error as Error).message || '无法访问麦克风，请检查浏览器权限');
			}
		} else {
			meshRef.current?.disableMicrophone();
			setMicMuted(true);
		}
	}

	function inviteMember(member: ChatMember) {
		if (!screenShareEnabled) {
			return;
		}

		if (approvedViewers.includes(member.client_id)) {
			message.info(`${member.user_name} 正在观看你的阅卷`);
			return;
		}

		sendChatSignal({
			type: 'chat_watch_invite',
			target_client_id: member.client_id,
			...(liveStateRef.current.taskId ? {current_task_id: liveStateRef.current.taskId} : {}),
		});
		message.info(`已邀请 ${member.user_name} 查看你的阅卷`);
	}

	function requestWatch(member: ChatMember) {
		if (!screenShareEnabled) {
			return;
		}

		if (approvedByPeersRef.current.has(member.client_id)) {
			setWatchingPeerId(member.client_id);
			return;
		}

		sendChatSignal({
			type: 'chat_watch_request',
			target_client_id: member.client_id,
		});
		message.info(`已向 ${member.user_name} 发起查看申请`);
	}

	function stopSharingWith(clientId: string) {
		setApprovedViewers(prev => prev.filter(id => id !== clientId));
		sendChatSignal({
			type: 'chat_watch_revoke',
			target_client_id: clientId,
		});
	}

	function stopAllSharing() {
		setApprovedViewers([]);
		sendChatSignal({type: 'chat_watch_revoke'});
		sendChatSignal({
			type: 'chat_presence',
			revoke_viewers: true,
			current_task_id: null,
		});
		message.success('已停止全部画面共享');
	}

	function stopWatching() {
		const peerId = watchingPeerId;
		if (!peerId) {
			return;
		}

		approvedByPeersRef.current.delete(peerId);
		setWatchingPeerId('');
		setViewerExpanded(false);
		sendChatSignal({
			type: 'chat_watch_stop',
			target_client_id: peerId,
		});
	}

	function respondIncoming(req: WatchRequest, accepted: boolean) {
		setIncomingRequests(prev => prev.filter(r => !(r.from_client_id === req.from_client_id && r.kind === req.kind)));
		if (req.kind === 'invite') {
			sendChatSignal({
				type: 'chat_watch_invite_response',
				target_client_id: req.from_client_id,
				accepted,
			});
			if (accepted) {
				approvedByPeersRef.current.add(req.from_client_id);
				setWatchingPeerId(req.from_client_id);
			}

			return;
		}

		if (accepted) {
			setApprovedViewers(prev => prev.includes(req.from_client_id) ? prev : [...prev, req.from_client_id]);
		}

		sendChatSignal({
			type: 'chat_watch_response',
			target_client_id: req.from_client_id,
			accepted,
			...(accepted ? {current_task_id: liveStateRef.current.taskId} : {}),
		});
		if (accepted) {
			window.setTimeout(() => emitScreenSnapshot(req.from_client_id), 120);
		}
	}

	async function sendMessage() {
		if (!textEnabled) {
			return;
		}

		const text = draftText.trim();
		const hasAttach = attachCurrent && Boolean(liveState.taskId);
		if (!text && !hasAttach) {
			return;
		}

		setSending(true);
		try {
			const attachment = hasAttach
				? {
					task_id: liveState.taskId!,
					score: liveState.scoreValue,
					sub_scores: liveState.subScores,
					comment: text.slice(0, 300),
				}
				: undefined;
			const created = await send<ChatMessage>('/review-chat/messages', {
				template_id: templateId,
				question_id: questionId,
				text,
				...(attachment ? {attachment} : {}),
			});
			setMessages(prev => prev.some(m => m.id === created.id) ? prev : [...prev, created].slice(-200));
			setDraftText('');
			setAttachCurrent(false);
			requestAnimationFrame(() => {
				const el = msgListRef.current;
				if (el) {
					el.scrollTop = el.scrollHeight;
				}
			});
		} catch (error) {
			message.error((error as Error).message || '消息发送失败');
		} finally {
			setSending(false);
		}
	}

	if (!anyModuleEnabled) {
		return null;
	}

	const watchedMember = members.find(m => m.client_id === watchingPeerId);
	const voiceMembers = members.filter(m => m.voice_joined);
	const viewerNames = approvedViewers
		.map(id => members.find(m => m.client_id === id)?.user_name)
		.filter((name): name is string => Boolean(name));
	const activeRequest = incomingRequests[0] || null;
	const showTabs = textEnabled && screenShareEnabled;
	const activeView: 'chat' | 'online' | 'voiceOnly' = showTabs
		? tab
		: (textEnabled ? 'chat' : (screenShareEnabled ? 'online' : 'voiceOnly'));
	const watchedError = watchedMember ? failedPeers[watchedMember.client_id] : '';
	const watchedSubScores = watchedScreen?.sub_scores_text ? Object.entries(watchedScreen.sub_scores_text).filter(([, v]) => v !== '') : [];

	return (
		<>
			{open && (
				<section
					className='rc-panel'
					aria-label='阅卷聊天室'
					style={{right: panelPos.right, bottom: panelPos.bottom}}
				>
					<header
						className='rc-header'
						onPointerDown={e => {
							if ((e.target as HTMLElement).closest('button')) {
								return;
							}

							panelDragRef.current = {
								x: e.clientX, y: e.clientY, right: panelPos.right, bottom: panelPos.bottom,
							};
							e.currentTarget.setPointerCapture(e.pointerId);
						}}
						onPointerMove={e => {
							const d = panelDragRef.current;
							if (!d) {
								return;
							}

							setPanelPos({
								right: Math.max(8, Math.min(window.innerWidth - 260, d.right - (e.clientX - d.x))),
								bottom: Math.max(8, Math.min(window.innerHeight - 160, d.bottom - (e.clientY - d.y))),
							});
						}}
						onPointerUp={() => {
							panelDragRef.current = null;
						}}
					>
						<div className='rc-title'>
							<strong>第 {questionLabel} 题</strong>
							<span className='rc-online-badge'>{new Set(members.map(m => m.user_id)).size} 人在线</span>
						</div>
						<Button size='small' type='text' aria-label='关闭聊天室' icon={<CloseOutlined />} onClick={onClose} />
					</header>

					{voiceEnabled && (
						<div className='rc-voice-card'>
							<div className='rc-voice-head'>
								<div className='rc-voice-title'>
									<span className={`rc-voice-dot${voiceJoined ? ' is-joined' : ''}`} />
									<span>语音频道</span>
									{voiceMembers.length > 0 && <span className='rc-voice-count'>{voiceMembers.length} 人</span>}
								</div>
								{voiceJoined
									? (
										<Button size='small' danger type='text' icon={<StopOutlined />} onClick={leaveVoice}>
											退出语音
										</Button>
									)
									: (
										<Button size='small' type='primary' icon={<PhoneOutlined />} onClick={joinVoice}>
											加入语音
										</Button>
									)}
							</div>

							{voiceMembers.length > 0
								? (
									<div className='rc-voice-members'>
										{voiceMembers.map(member => (
											<div
												key={member.client_id}
												className={`rc-voice-chip${member.speaking ? ' is-speaking' : ''}`}
												title={member.user_name}
											>
												<span className='rc-voice-avatar'>{avatarInitial(member.user_name)}</span>
												<span className='rc-voice-name'>{member.user_name}</span>
												{member.muted && <AudioMutedOutlined className='rc-voice-muted' />}
											</div>
										))}
									</div>
								)
								: <span className='rc-voice-empty'>当前无人在语音频道</span>}

							{voiceJoined && (
								<div className='rc-voice-controls'>
									<Button
										size='small'
										type={micMuted ? 'default' : 'primary'}
										icon={micMuted ? <AudioMutedOutlined /> : <AudioOutlined />}
										onClick={() => void toggleMic()}
									>
										{micMuted ? '开麦' : '闭麦'}
									</Button>
									<Button
										size='small'
										type={speakerMuted ? 'default' : 'text'}
										icon={<SoundOutlined />}
										onClick={() => setSpeakerMuted(v => !v)}
									>
										{speakerMuted ? '取消静音' : '静音'}
									</Button>
								</div>
							)}
						</div>
					)}

					{screenShareEnabled && approvedViewers.length > 0 && (
						<div className='rc-sharing-bar'>
							<span>正在向 {viewerNames.length > 0 ? viewerNames.join('、') : `${approvedViewers.length} 位同事`} 共享</span>
							<Button size='small' type='link' danger onClick={stopAllSharing} style={{paddingInline: 4}}>
								停止共享
							</Button>
						</div>
					)}

					{transportError && (
						<div className='rc-transport-alert' role='alert'>
							<span>{transportError}</span>
							<Button size='small' type='text' aria-label='关闭提示' icon={<CloseOutlined />} onClick={() => setTransportError('')} />
						</div>
					)}

					{showTabs && (
						<div className='rc-tabs'>
							<button type='button' className={`rc-tab${tab === 'chat' ? ' is-active' : ''}`} onClick={() => setTab('chat')}>
								讨论
							</button>
							<button type='button' className={`rc-tab${tab === 'online' ? ' is-active' : ''}`} onClick={() => setTab('online')}>
								<TeamOutlined /> 在线（{members.length}）
							</button>
						</div>
					)}

					{activeView === 'chat' && (
						<>
							<div ref={msgListRef} className='rc-messages'>
								{loadingHistory
									? <div className='rc-center'><Spin size='small' /></div>
									: messages.length === 0
										? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description='暂无讨论，可发送文字或附加当前作答交流' />
										: messages.map(msg => {
											const mine = msg.user_id === currentUserId;
											return (
												<div key={msg.id} className={`rc-msg${mine ? ' is-mine' : ''}`}>
													<div className='rc-msg-meta'>
														<span>{msg.user_name}</span>
														<span>{formatClock(msg.created_at)}</span>
													</div>
													<div className='rc-msg-bubble'>
														{msg.attachment && (
															<div className='rc-attach-card'>
																<div className='rc-attach-head'>
																	<span>第 {msg.attachment.question_label} 题作答</span>
																	{typeof msg.attachment.score === 'number' && (
																		<Tag color='blue' style={{marginInlineEnd: 0}}>{msg.attachment.score} 分</Tag>
																	)}
																</div>
																<SharedAttachmentThumb taskId={msg.attachment.task_id} onPreview={setPreviewSheet} />
															</div>
														)}
														{msg.text && <div className='rc-msg-text'>{msg.text}</div>}
													</div>
												</div>
											);
										})}
							</div>
							<div className='rc-composer'>
								<div className='rc-composer-bar'>
									<Checkbox
										checked={attachCurrent}
										disabled={!liveState.taskId}
										onChange={e => setAttachCurrent(e.target.checked)}
									>
										<PaperClipOutlined /> 附加当前作答
										{attachCurrent && liveState.scoreValue !== null ? `（${liveState.scoreValue} 分）` : ''}
									</Checkbox>
								</div>
								<div className='rc-composer-row'>
									<Input
										placeholder='输入讨论内容，Enter 发送'
										value={draftText}
										maxLength={500}
										onChange={e => setDraftText(e.target.value)}
										onPressEnter={e => {
											if (!e.nativeEvent.isComposing) {
												e.preventDefault();
												void sendMessage();
											}
										}}
									/>
									<Button type='primary' icon={<SendOutlined />} loading={sending} onClick={() => void sendMessage()}>
										发送
									</Button>
								</div>
							</div>
						</>
					)}

					{activeView === 'online' && (
						<div className='rc-roster'>
							{members.length === 0
								? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description='暂无其他在线教师' />
								: members.map(member => {
									const isSelf = member.client_id === selfClientId;
									const isViewerOfMe = approvedViewers.includes(member.client_id);
									const isWatching = watchingPeerId === member.client_id;
									return (
										<div key={member.client_id} className='rc-member-row'>
											<div className='rc-member-info'>
												<div className='rc-member-name'>
													<span className={`rc-member-dot${member.speaking ? ' is-speaking' : ''}`} />
													<strong>{member.user_name}{isSelf ? '（我）' : ''}</strong>
												</div>
												<div className='rc-member-sub'>
													<span>{memberStatusLabel(member.status)}</span>
													<span>已批 {member.completed_count} 份</span>
												</div>
											</div>
											<div className='rc-member-actions'>
												{!isSelf && screenShareEnabled && (
													isViewerOfMe
														? (
															<Button size='small' danger onClick={() => stopSharingWith(member.client_id)}>
																停止共享
															</Button>
														)
														: isWatching
															? (
																<Button size='small' onClick={stopWatching}>
																	退出观看
																</Button>
															)
															: (
																<Dropdown
																	trigger={['click']}
																	menu={{
																		items: [
																			{key: 'invite', label: '邀请查看我的阅卷'},
																			{key: 'request', label: '申请查看对方阅卷'},
																		],
																		onClick: ({key}) => {
																			if (key === 'invite') {
																				inviteMember(member);
																			} else {
																				requestWatch(member);
																			}
																		},
																	}}
																>
																	<Button size='small' icon={<EyeOutlined />}>
																		共享 <DownOutlined />
																	</Button>
																</Dropdown>
															)
												)}
											</div>
										</div>
									);
								})}
						</div>
					)}

					{activeView === 'voiceOnly' && (
						<div className='rc-only-voice-note'>
							<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description='切换答卷时语音保持连接' />
						</div>
					)}
				</section>
			)}

			<Modal
				open={Boolean(activeRequest)}
				centered
				width={420}
				maskClosable={false}
				closable={false}
				title={activeRequest?.kind === 'invite' ? '阅卷画面共享邀请' : '查看阅卷画面申请'}
				okText='接受'
				cancelText='拒绝'
				onOk={() => activeRequest && respondIncoming(activeRequest, true)}
				onCancel={() => activeRequest && respondIncoming(activeRequest, false)}
			>
				{activeRequest && (
					<Space direction='vertical' size={6}>
						<Typography.Text>
							{activeRequest.kind === 'invite'
								? `${activeRequest.from_user_name} 邀请你实时查看 TA 的第 ${questionLabel} 题阅卷画面。`
								: `${activeRequest.from_user_name} 申请实时查看你的第 ${questionLabel} 题阅卷画面。`}
						</Typography.Text>
						{incomingRequests.length > 1 && (
							<Typography.Text type='secondary' style={{fontSize: 12}}>
								另有 {incomingRequests.length - 1} 条待处理
							</Typography.Text>
						)}
					</Space>
				)}
			</Modal>

			<Modal
				open={Boolean(watchingPeerId && watchedMember)}
				centered
				closable={false}
				footer={null}
				width={viewerExpanded ? 'min(1120px, 94vw)' : 760}
				onCancel={stopWatching}
				title={watchedMember
					? (
						<div className='rc-viewer-modal-head'>
							<div className='rc-viewer-modal-meta'>
								<strong>{watchedMember.user_name} 的实时阅卷</strong>
								<span>已批 {watchedScreen?.completed_count ?? watchedMember.completed_count} 份</span>
								{watchedScreen?.score_text && <Tag color='blue' style={{marginInlineEnd: 0}}>给分 {watchedScreen.score_text}</Tag>}
							</div>
							<Space size={6}>
								<Button size='small' onClick={() => setViewerExpanded(v => !v)}>
									{viewerExpanded ? '还原' : '放大'}
								</Button>
								<Button size='small' type='primary' danger onClick={stopWatching}>
									退出观看
								</Button>
							</Space>
						</div>
					)
					: null}
			>
				{watchedSubScores.length > 0 && (
					<div className='rc-viewer-subscores'>
						{watchedSubScores.map(([key, val]) => (
							<span key={key}>{key}：{val}</span>
						))}
					</div>
				)}
				<div className={`rc-viewer-stage${viewerExpanded ? ' is-expanded' : ''}`}>
					{watchedError && !watchedSheet
						? <Typography.Text type='danger'>{watchedError}</Typography.Text>
						: watchedSheetLoading && !watchedSheet
							? <Spin />
							: watchedSheet
								? (
									<ReviewImage
										sheet={watchedSheet}
										style={{
											transform: `translate(${watchedScreen?.pan?.x ?? 0}px,${watchedScreen?.pan?.y ?? 0}px) scale(${watchedScreen?.zoom ?? 1})`,
											filter: watchedScreen?.ink_enhance ? 'url(#omp-ink-enhance)' : undefined,
										}}
									/>
								)
								: <Typography.Text type='secondary'>等待对方同步阅卷画面…</Typography.Text>}
					{watchedScreen?.cursor?.visible && watchedMember && (
						<div
							className={`rc-remote-cursor${watchedScreen.cursor.down ? ' is-down' : ''}`}
							style={{
								left: `${Math.max(0, Math.min(1, watchedScreen.cursor.rx)) * 100}%`,
								top: `${Math.max(0, Math.min(1, watchedScreen.cursor.ry)) * 100}%`,
							}}
						>
							<svg width='16' height='16' viewBox='0 0 16 16' aria-hidden='true'>
								<path d='M2 1.5L13.5 8.5L8.2 9.7L6.2 14.5L2 1.5Z' fill='#0866ff' stroke='#fff' strokeWidth='1.2' />
							</svg>
							<span>{watchedMember.user_name}</span>
						</div>
					)}
				</div>
			</Modal>

			<Modal
				open={Boolean(previewSheet)}
				title='作答详情（匿名）'
				footer={null}
				width={760}
				onCancel={() => setPreviewSheet(null)}
			>
				{previewSheet && (
					<div className='rc-preview-box'>
						<ReviewImage sheet={previewSheet} />
					</div>
				)}
			</Modal>
		</>
	);
}
