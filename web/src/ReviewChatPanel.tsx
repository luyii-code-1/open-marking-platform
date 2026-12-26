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
	DesktopOutlined,
	EyeOutlined,
	PaperClipOutlined,
	SendOutlined,
	SoundOutlined,
	TeamOutlined,
} from '@ant-design/icons';
import {request, send} from './api';
import {loadImageSheet, type ReviewSheet} from './reviewImages';
import {ReviewImage} from './ReviewImage';
import {sendChatSignal, subscribeChatSocket} from './RealtimeStatus';
import {
	ReviewChatMesh,
	type ChatAttachment,
	type ChatMember,
	type ChatMessage,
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

export function ReviewChatPanel({
	open,
	onClose,
	templateId,
	questionId,
	questionLabel,
	currentUserId,
	liveState,
	cursorRef,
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
	onBadgeChange: (info: {unread: number; onlineCount: number; sharing: boolean; voiceActive: boolean}) => void;
	onSharingChange: (sharing: boolean) => void;
}) {
	const {message} = App.useApp();
	const [tab, setTab] = useState<'chat' | 'online'>('chat');
	const [selfClientId, setSelfClientId] = useState('');
	const [members, setMembers] = useState<ChatMember[]>([]);
	const [messages, setMessages] = useState<ChatMessage[]>([]);
	const [loadingHistory, setLoadingHistory] = useState(false);
	const [draftText, setDraftText] = useState('');
	const [attachCurrent, setAttachCurrent] = useState(false);
	const [sending, setSending] = useState(false);
	const [unread, setUnread] = useState(0);

	// Voice & screen sharing state (publicSharing = whole room, approvedViewers = explicit one-to-one approvals)
	const [voiceJoined, setVoiceJoined] = useState(false);
	const [micMuted, setMicMuted] = useState(true);
	const [speakerMuted, setSpeakerMuted] = useState(false);
	const [speaking, setSpeaking] = useState(false);
	const [publicSharing, setPublicSharing] = useState(false);
	const [approvedViewers, setApprovedViewers] = useState<string[]>([]);
	const isStreaming = publicSharing || approvedViewers.length > 0;

	// Watch requests & live remote screen viewer
	const [incomingRequests, setIncomingRequests] = useState<WatchRequest[]>([]);
	const [watchingPeerId, setWatchingPeerId] = useState<string>('');
	const approvedByPeersRef = useRef<Set<string>>(new Set());
	const [remoteScreens, setRemoteScreens] = useState<Record<string, SharedScreenState>>({});
	const [watchedSheet, setWatchedSheet] = useState<ReviewSheet | null>(null);
	const [watchedSheetLoading, setWatchedSheetLoading] = useState(false);
	const [previewSheet, setPreviewSheet] = useState<ReviewSheet | null>(null);

	// Draggable positions for main panel & watch window
	const [panelPos, setPanelPos] = useState({right: 20, bottom: 78});
	const panelDragRef = useRef<{x: number; y: number; right: number; bottom: number} | null>(null);
	const [viewerPos, setViewerPos] = useState({left: 36, top: 68});
	const viewerDragRef = useRef<{x: number; y: number; left: number; top: number} | null>(null);
	const [viewerExpanded, setViewerExpanded] = useState(false);

	const openRef = useRef(open);
	openRef.current = open;
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;
	const liveStateRef = useRef(liveState);
	liveStateRef.current = liveState;
	const publicSharingRef = useRef(publicSharing);
	publicSharingRef.current = publicSharing;
	const isStreamingRef = useRef(isStreaming);
	isStreamingRef.current = isStreaming;
	const voiceStateRef = useRef({
		voiceJoined, micMuted, speakerMuted, speaking,
	});
	voiceStateRef.current = {
		voiceJoined, micMuted, speakerMuted, speaking,
	};

	const msgListRef = useRef<HTMLDivElement>(null);
	const meshRef = useRef<ReviewChatMesh | null>(null);

	// Report badge & sharing status back to Marking toolbar
	useEffect(() => {
		const uniqueUsers = new Set(members.map(m => m.user_id));
		onBadgeChange({
			unread,
			onlineCount: uniqueUsers.size,
			sharing: isStreaming,
			voiceActive: voiceJoined && !micMuted,
		});
	}, [unread, members, isStreaming, voiceJoined, micMuted, onBadgeChange]);

	useEffect(() => {
		onSharingChange(isStreaming);
	}, [isStreaming, onSharingChange]);

	useEffect(() => {
		meshRef.current?.setShareScope(publicSharing, approvedViewers);
	}, [publicSharing, approvedViewers]);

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

	// Initialize WebRTC + HTTP/WS fallback mesh once per question room
	useEffect(() => {
		const mesh = new ReviewChatMesh({templateId, questionId}, {
			onScreenState(fromClientId, state) {
				setRemoteScreens(prev => ({...prev, [fromClientId]: state}));
			},
			onSpeakingChange(nextSpeaking) {
				setSpeaking(nextSpeaking);
				sendChatSignal({type: 'chat_presence', speaking: nextSpeaking});
			},
		});
		meshRef.current = mesh;
		return () => {
			mesh.destroy();
			if (meshRef.current === mesh) {
				meshRef.current = null;
			}
		};
	}, [templateId, questionId]);

	// Load persisted message history for current question
	useEffect(() => {
		if (!templateId || !questionId) {
			return;
		}

		let cancelled = false;
		setLoadingHistory(true);
		setMessages([]);
		setMembers([]);
		setPublicSharing(false);
		setApprovedViewers([]);
		approvedByPeersRef.current.clear();
		setWatchingPeerId('');
		setRemoteScreens({});
		setIncomingRequests([]);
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
	}, [templateId, questionId]);

	// Join question room over WS & listen to chat events
	useEffect(() => {
		if (!templateId || !questionId) {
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
				sharing: publicSharingRef.current,
				current_task_id: isStreamingRef.current ? cur.taskId : null,
				voice_joined: vs.voiceJoined,
				muted: vs.micMuted,
			});
		}

		const unsub = subscribeChatSocket(event => {
			if (event.type === 'chat_joined' && event.template_id === templateId && event.question_id === questionId) {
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
				for (const peerId of [...approvedByPeersRef.current]) {
					if (!activeIds.has(peerId)) {
						approvedByPeersRef.current.delete(peerId);
					}
				}

				meshRef.current?.syncRoster(list);
				setWatchingPeerId(prev => {
					if (!prev) {
						return '';
					}

					const target = list.find(m => m.client_id === prev);
					if (!target) {
						return '';
					}

					return (target.sharing || approvedByPeersRef.current.has(prev)) ? prev : '';
				});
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
			} else if (event.type === 'chat_watch_request' && event.from_client_id) {
				const req: WatchRequest = {
					from_client_id: String(event.from_client_id),
					from_user_id: String(event.from_user_id || ''),
					from_user_name: String(event.from_user_name || '同事'),
				};
				setIncomingRequests(prev => prev.some(r => r.from_client_id === req.from_client_id) ? prev : [...prev, req]);
			} else if (event.type === 'chat_watch_response' && event.from_client_id) {
				const peerId = String(event.from_client_id);
				const name = String(event.from_user_name || '对方');
				if (event.accepted) {
					approvedByPeersRef.current.add(peerId);
					setWatchingPeerId(peerId);
					message.success(`${name} 已同意共享阅卷画面`);
				} else {
					approvedByPeersRef.current.delete(peerId);
					message.info(`${name} 暂未同意共享画面`);
				}
			} else if (event.type === 'chat_watch_revoked' && event.from_client_id) {
				const peerId = String(event.from_client_id);
				const name = String(event.from_user_name || '对方');
				approvedByPeersRef.current.delete(peerId);
				setWatchingPeerId(prev => {
					if (prev === peerId) {
						message.info(`${name} 已停止画面共享`);
						return '';
					}

					return prev;
				});
			} else if (event.type === 'chat_screen_state' && event.from_client_id && event.state) {
				setRemoteScreens(prev => ({...prev, [String(event.from_client_id)]: event.state as SharedScreenState}));
			} else if (event.type === 'chat_kicked' || event.type === 'chat_denied') {
				if (event.template_id && (event.template_id !== templateId || event.question_id !== questionId)) {
					return;
				}

				setSelfClientId('');
				setMembers([]);
				setPublicSharing(false);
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
	}, [templateId, questionId, currentUserId, message]);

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
			sharing: publicSharing,
			current_task_id: sharedTaskId,
			voice_joined: voiceJoined,
			muted: micMuted,
		});
	}, [selfClientId, liveState.status, liveState.completedCount, publicSharing, sharedTaskId, voiceJoined, micMuted]);

	// Auto-join voice listening when opening the chat panel for the first time
	useEffect(() => {
		if (open && !voiceJoined) {
			setVoiceJoined(true);
		}
	}, [open, voiceJoined]);

	useEffect(() => {
		meshRef.current?.setVoiceState(voiceJoined, micMuted, speakerMuted);
		if (selfClientId) {
			meshRef.current?.syncRoster(members);
		}
	}, [voiceJoined, micMuted, speakerMuted, selfClientId, members]);

	// Build & broadcast live screen + cursor snapshot while sharing is active
	const emitScreenSnapshot = useCallback((targetClientId?: string) => {
		if (!isStreamingRef.current) {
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
			completed_count: cur.completedCount,
			cursor: {...cursorRef.current},
			ts: Date.now(),
		};
		meshRef.current?.broadcastScreenState(payload, targetClientId);
	}, [cursorRef]);

	// Broadcast state immediately on task/zoom/pan/score change + ~20fps cursor heartbeat while sharing
	useEffect(() => {
		if (!isStreaming) {
			return;
		}

		emitScreenSnapshot();
	}, [
		isStreaming,
		publicSharing,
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

	async function toggleMic() {
		if (!voiceJoined) {
			setVoiceJoined(true);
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

	function toggleSharing() {
		if (isStreaming) {
			setPublicSharing(false);
			setApprovedViewers([]);
			sendChatSignal({
				type: 'chat_presence',
				sharing: false,
				revoke_viewers: true,
				current_task_id: null,
			});
			message.success('已停止画面共享');
			return;
		}

		setPublicSharing(true);
		message.success('已开启阅卷画面共享');
	}

	function respondWatchRequest(req: WatchRequest, accepted: boolean) {
		setIncomingRequests(prev => prev.filter(r => r.from_client_id !== req.from_client_id));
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

	function requestWatch(member: ChatMember) {
		if (member.sharing || approvedByPeersRef.current.has(member.client_id)) {
			setWatchingPeerId(member.client_id);
			return;
		}

		sendChatSignal({
			type: 'chat_watch_request',
			target_client_id: member.client_id,
		});
		message.info(`已向 ${member.user_name} 发起观看画面申请`);
	}

	async function sendMessage() {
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

	const watchedMember = members.find(m => m.client_id === watchingPeerId);
	const speakingMembers = members.filter(m => m.speaking);

	return (
		<>
			{incomingRequests.length > 0 && (
				<div className='rc-watch-toast' role='alert'>
					{incomingRequests.map(req => (
						<div key={req.from_client_id} className='rc-watch-toast-item'>
							<span><strong>{req.from_user_name}</strong> 申请查看你的阅卷画面</span>
							<Space size={6}>
								<Button size='small' type='primary' onClick={() => respondWatchRequest(req, true)}>同意</Button>
								<Button size='small' onClick={() => respondWatchRequest(req, false)}>暂不</Button>
							</Space>
						</div>
					))}
				</div>
			)}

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
							<strong>第 {questionLabel} 题聊天室</strong>
							<span className='rc-online-badge'>{new Set(members.map(m => m.user_id)).size} 人在线</span>
						</div>
						<Space size={2}>
							<Button
								size='small'
								type={isStreaming ? 'primary' : 'text'}
								icon={<DesktopOutlined />}
								onClick={toggleSharing}
							>
								{publicSharing ? '共享中' : approvedViewers.length > 0 ? `已授权 ${approvedViewers.length} 人` : '共享画面'}
							</Button>
							<Button size='small' type='text' aria-label='关闭聊天室' icon={<CloseOutlined />} onClick={onClose} />
						</Space>
					</header>

					<div className='rc-voice-bar'>
						<Space size={6}>
							<Button
								size='small'
								type={!micMuted ? 'primary' : 'default'}
								icon={micMuted ? <AudioMutedOutlined /> : <AudioOutlined />}
								onClick={() => void toggleMic()}
							>
								{micMuted ? '开麦说话' : '静音'}
							</Button>
							<Button
								size='small'
								type={speakerMuted ? 'default' : 'text'}
								icon={<SoundOutlined />}
								onClick={() => setSpeakerMuted(v => !v)}
							>
								{speakerMuted ? '已关声音' : '收听中'}
							</Button>
						</Space>
						<span className='rc-speaking-note'>
							{speakingMembers.length > 0
								? `${speakingMembers.map(m => m.user_name).slice(0, 2).join('、')} 正在发言`
								: (voiceJoined ? '语音已就绪' : '点击开麦加入语音')}
						</span>
					</div>

					<div className='rc-tabs'>
						<button type='button' className={`rc-tab${tab === 'chat' ? ' is-active' : ''}`} onClick={() => setTab('chat')}>
							讨论
						</button>
						<button type='button' className={`rc-tab${tab === 'online' ? ' is-active' : ''}`} onClick={() => setTab('online')}>
							<TeamOutlined /> 在线列表（{members.length}）
						</button>
					</div>

					{tab === 'chat'
						? (
							<>
								<div ref={msgListRef} className='rc-messages'>
									{loadingHistory
										? <div className='rc-center'><Spin size='small' /></div>
										: messages.length === 0
											? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description='暂无讨论，可发送文字或附加当前作答交流评分标准' />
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
											placeholder='输入讨论内容或评分意见，Enter 发送'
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
						)
						: (
							<div className='rc-roster'>
								{members.length === 0
									? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description='暂无其他在线教师' />
									: members.map(member => {
										const isSelf = member.client_id === selfClientId;
										const isWatching = watchingPeerId === member.client_id;
										return (
											<div key={member.client_id} className='rc-member-row'>
												<div className='rc-member-info'>
													<div className='rc-member-name'>
														<span className={`rc-member-dot${member.speaking ? ' is-speaking' : ''}`} />
														<strong>{member.user_name}{isSelf ? '（我）' : ''}</strong>
														{member.sharing && <Tag color='blue' style={{marginInlineEnd: 0}}>共享中</Tag>}
													</div>
													<div className='rc-member-sub'>
														<span>{memberStatusLabel(member.status)}</span>
														<span>已批 {member.completed_count} 份</span>
													</div>
												</div>
												<div className='rc-member-actions'>
													{!isSelf && (
														<Button
															size='small'
															type={isWatching || member.sharing ? 'primary' : 'default'}
															ghost={isWatching}
															icon={<EyeOutlined />}
															onClick={() => isWatching ? setWatchingPeerId('') : requestWatch(member)}
														>
															{isWatching ? '停止观看' : member.sharing ? '观看画面' : '申请观看'}
														</Button>
													)}
												</div>
											</div>
										);
									})}
							</div>
						)}
				</section>
			)}

			{watchingPeerId && watchedMember && (
				<section
					className={`rc-viewer${viewerExpanded ? ' is-expanded' : ''}`}
					aria-label={`同屏观看 ${watchedMember.user_name}`}
					style={{left: viewerPos.left, top: viewerPos.top}}
				>
					<header
						className='rc-viewer-head'
						onPointerDown={e => {
							if ((e.target as HTMLElement).closest('button')) {
								return;
							}

							viewerDragRef.current = {
								x: e.clientX, y: e.clientY, left: viewerPos.left, top: viewerPos.top,
							};
							e.currentTarget.setPointerCapture(e.pointerId);
						}}
						onPointerMove={e => {
							const d = viewerDragRef.current;
							if (!d) {
								return;
							}

							setViewerPos({
								left: Math.max(8, Math.min(window.innerWidth - 260, d.left + (e.clientX - d.x))),
								top: Math.max(8, Math.min(window.innerHeight - 160, d.top + (e.clientY - d.y))),
							});
						}}
						onPointerUp={() => {
							viewerDragRef.current = null;
						}}
					>
						<div className='rc-viewer-meta'>
							<strong>{watchedMember.user_name}</strong>
							<span>已批 {watchedScreen?.completed_count ?? watchedMember.completed_count} 份</span>
							{watchedScreen?.score_text && <Tag color='blue' style={{marginInlineEnd: 0}}>当前给分 {watchedScreen.score_text}</Tag>}
						</div>
						<Space size={2}>
							<Button size='small' type='text' onClick={() => setViewerExpanded(v => !v)}>
								{viewerExpanded ? '还原' : '放大'}
							</Button>
							<Button size='small' type='text' aria-label='关闭画面观看' icon={<CloseOutlined />} onClick={() => setWatchingPeerId('')} />
						</Space>
					</header>
					<div className='rc-viewer-stage'>
						{watchedSheetLoading && !watchedSheet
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
								: <Typography.Text type='secondary'>等待对方加载作答画面…</Typography.Text>}
						{watchedScreen?.cursor?.visible && (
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
				</section>
			)}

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
