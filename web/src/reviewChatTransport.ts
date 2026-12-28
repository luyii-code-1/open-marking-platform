import {send} from './api';
import {sendChatSignal} from './RealtimeStatus';

export type ReviewChatSetting = {
	enabled: boolean;
	text_enabled: boolean;
	voice_enabled: boolean;
	screen_share_enabled: boolean;
	force_webrtc: boolean;
};

export const DEFAULT_REVIEW_CHAT_SETTING: ReviewChatSetting = {
	enabled: true,
	text_enabled: true,
	voice_enabled: true,
	screen_share_enabled: true,
	force_webrtc: false,
};

export function normalizeReviewChatSetting(raw?: Partial<ReviewChatSetting> | null): ReviewChatSetting {
	return {
		enabled: raw?.enabled ?? true,
		text_enabled: raw?.text_enabled ?? true,
		voice_enabled: raw?.voice_enabled ?? true,
		screen_share_enabled: raw?.screen_share_enabled ?? true,
		force_webrtc: Boolean(raw?.force_webrtc),
	};
}

export type ChatMember = {
	client_id: string;
	user_id: string;
	user_name: string;
	status: string;
	completed_count: number;
	sharing: boolean;
	voice_joined: boolean;
	muted: boolean;
	speaking: boolean;
};

export type ChatAttachment = {
	task_id: string;
	question_label: string;
	score?: number | null;
	sub_scores?: Record<string, number> | null;
	comment?: string;
};

export type ChatMessage = {
	id: string;
	template_id: string;
	question_id: string;
	user_id: string;
	user_name: string;
	text: string;
	attachment?: ChatAttachment | null;
	created_at: number;
};

export type SharedCursorState = {
	rx: number;
	ry: number;
	visible: boolean;
	down: boolean;
};

export type SharedScreenState = {
	task_id: string | null;
	question_label?: string;
	zoom: number;
	pan: {x: number; y: number};
	ink_enhance: boolean;
	score_text: string;
	sub_scores_text?: Record<string, string>;
	completed_count: number;
	cursor?: SharedCursorState;
	ts: number;
};

export type WatchRequest = {
	kind: 'request' | 'invite';
	from_client_id: string;
	from_user_id: string;
	from_user_name: string;
};

type PeerEntry = {
	peerId: string;
	pc: RTCPeerConnection;
	dc: RTCDataChannel | null;
	audioEl: HTMLAudioElement | null;
	createdAt: number;
	makingOffer: boolean;
	polite: boolean;
	connectTimer: ReturnType<typeof setTimeout> | null;
	failedNotified: boolean;
	lastScreenErrorAt: number;
};

const ICE_CONFIG: RTCConfiguration = {
	iceServers: [
		{urls: 'stun:stun.l.google.com:19302'},
		{urls: 'stun:stun1.l.google.com:19302'},
	],
};

const PEER_CONNECT_TIMEOUT_MS = 8000;
const SCREEN_ERROR_THROTTLE_MS = 4000;

function bytesToBase64(bytes: Uint8Array): string {
	let binary = '';
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
	}

	return btoa(binary);
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
	const binary = atob(base64);
	const len = binary.length;
	const bytes = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		bytes[i] = binary.charCodeAt(i);
	}

	return bytes.buffer;
}

const RELAY_SAMPLE_RATE = 16000;
const RELAY_CHUNK_SAMPLES = 4000; // 250ms at 16kHz

function downsampleTo16kInt16(input: Float32Array, inputRate: number): Int16Array {
	if (inputRate <= RELAY_SAMPLE_RATE) {
		const out = new Int16Array(input.length);
		for (let i = 0; i < input.length; i++) {
			const s = Math.max(-1, Math.min(1, input[i]));
			out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7FFF);
		}

		return out;
	}

	const ratio = inputRate / RELAY_SAMPLE_RATE;
	const outLen = Math.floor(input.length / ratio);
	const out = new Int16Array(outLen);
	for (let i = 0; i < outLen; i++) {
		const start = Math.floor(i * ratio);
		const end = Math.min(input.length, Math.floor((i + 1) * ratio));
		let acc = 0;
		const count = Math.max(1, end - start);
		for (let j = start; j < end; j++) {
			acc += input[j];
		}

		const s = Math.max(-1, Math.min(1, acc / count));
		out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7FFF);
	}

	return out;
}

function encodeWav16kMono(samples: Int16Array): Uint8Array {
	const dataSize = samples.length * 2;
	const buffer = new ArrayBuffer(44 + dataSize);
	const view = new DataView(buffer);
	const writeStr = (offset: number, value: string) => {
		for (let i = 0; i < value.length; i++) {
			view.setUint8(offset + i, value.charCodeAt(i));
		}
	};

	writeStr(0, 'RIFF');
	view.setUint32(4, 36 + dataSize, true);
	writeStr(8, 'WAVE');
	writeStr(12, 'fmt ');
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, RELAY_SAMPLE_RATE, true);
	view.setUint32(28, RELAY_SAMPLE_RATE * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	writeStr(36, 'data');
	view.setUint32(40, dataSize, true);
	let offset = 44;
	for (let i = 0; i < samples.length; i++) {
		view.setInt16(offset, samples[i], true);
		offset += 2;
	}

	return new Uint8Array(buffer);
}

type PeerVoiceStream = {
	nextExpectedSeq: number | null;
	nextPlayTime: number;
	pending: Map<number, AudioBuffer>;
	gapTimer: ReturnType<typeof setTimeout> | null;
	startupTimer: ReturnType<typeof setTimeout> | null;
	started: boolean;
	fallbackSeq: number;
	lastReceivedAt: number;
};

function isPeerConnected(pc: RTCPeerConnection): boolean {
	return pc.connectionState === 'connected'
		|| pc.iceConnectionState === 'connected'
		|| pc.iceConnectionState === 'completed';
}

/**
 * Manages peer-to-peer WebRTC voice + DataChannel screen/cursor sync
 * with optional relay fallback when forceWebRtc is disabled.
 */
export class ReviewChatMesh {
	private selfClientId = '';
	private readonly templateId: string;
	private readonly questionId: string;
	private peers = new Map<string, PeerEntry>();
	private members = new Map<string, ChatMember>();
	private localStream: MediaStream | null = null;
	private speakerMuted = false;
	private micMuted = true;
	private voiceJoined = false;
	private voiceEnabled = true;
	private screenShareEnabled = true;
	private forceWebRtc = false;
	private approvedViewerIds = new Set<string>();
	private watchingPeerId = '';
	private audioCtx: AudioContext | null = null;
	private relaySource: MediaStreamAudioSourceNode | null = null;
	private relayProcessor: ScriptProcessorNode | null = null;
	private relayMuteGain: GainNode | null = null;
	private relayPendingSamples: number[] = [];
	private relayVoiceSeq = 0;
	private playbackCtx: AudioContext | null = null;
	private voiceStreams = new Map<string, PeerVoiceStream>();
	private speakingTimer: number | null = null;
	private lastSpeaking = false;
	private destroyed = false;

	constructor(
		scope: {templateId: string; questionId: string},
		private readonly callbacks: {
			onScreenState: (fromClientId: string, state: SharedScreenState) => void;
			onSpeakingChange: (speaking: boolean) => void;
			onTransportError?: (peerClientId: string, reason: string) => void;
			onPeerConnectionState?: (peerClientId: string, state: RTCPeerConnectionState | 'timeout') => void;
		},
		options?: {
			forceWebRtc?: boolean;
			voiceEnabled?: boolean;
			screenShareEnabled?: boolean;
		},
	) {
		this.templateId = scope.templateId;
		this.questionId = scope.questionId;
		this.forceWebRtc = Boolean(options?.forceWebRtc);
		this.voiceEnabled = options?.voiceEnabled ?? true;
		this.screenShareEnabled = options?.screenShareEnabled ?? true;
	}

	private postRtcSignal(targetClientId: string, signal: Record<string, unknown>) {
		if (this.destroyed || !this.selfClientId || !this.templateId || !this.questionId) {
			return;
		}

		void send('/review-chat/rtc-signal', {
			template_id: this.templateId,
			question_id: this.questionId,
			sender_client_id: this.selfClientId,
			target_client_id: targetClientId,
			signal,
		}).catch(() => {});
	}

	private postVoiceChunk(targetClientIds: string[], mime: string, data: string, seq: number) {
		if (
			this.destroyed
			|| this.forceWebRtc
			|| !this.voiceEnabled
			|| !this.selfClientId
			|| !this.templateId
			|| !this.questionId
			|| targetClientIds.length === 0
		) {
			return;
		}

		void send('/review-chat/voice-relay', {
			template_id: this.templateId,
			question_id: this.questionId,
			sender_client_id: this.selfClientId,
			target_client_ids: targetClientIds,
			mime,
			data,
			seq,
		}).catch(() => {});
	}

	private reportTransportError(peerId: string, reason: string) {
		if (this.destroyed || !this.forceWebRtc) {
			return;
		}

		this.callbacks.onTransportError?.(peerId, reason);
	}

	private clearConnectTimer(entry: PeerEntry) {
		if (entry.connectTimer !== null) {
			clearTimeout(entry.connectTimer);
			entry.connectTimer = null;
		}
	}

	private startConnectTimer(entry: PeerEntry) {
		this.clearConnectTimer(entry);
		if (this.destroyed || isPeerConnected(entry.pc)) {
			return;
		}

		entry.connectTimer = setTimeout(() => {
			entry.connectTimer = null;
			if (this.destroyed || this.peers.get(entry.peerId) !== entry) {
				return;
			}

			if (isPeerConnected(entry.pc)) {
				return;
			}

			this.callbacks.onPeerConnectionState?.(entry.peerId, 'timeout');
			if (this.forceWebRtc && !entry.failedNotified) {
				entry.failedNotified = true;
				this.reportTransportError(entry.peerId, '点对点连接超时');
			}
		}, PEER_CONNECT_TIMEOUT_MS);
	}

	setSelfClientId(id: string) {
		this.selfClientId = id;
	}

	setForceWebRtc(flag: boolean) {
		const next = Boolean(flag);
		const changed = next !== this.forceWebRtc;
		this.forceWebRtc = next;
		if (!next) {
			if (changed && this.voiceEnabled && this.voiceJoined && !this.micMuted) {
				this.startRelayRecorderIfNeeded();
			}

			return;
		}

		this.stopRelayRecorder();
		for (const stream of this.voiceStreams.values()) {
			this.clearVoiceStream(stream);
		}

		this.voiceStreams.clear();
		for (const entry of this.peers.values()) {
			if (isPeerConnected(entry.pc)) {
				continue;
			}

			if (entry.pc.connectionState === 'failed' || entry.pc.iceConnectionState === 'failed') {
				if (!entry.failedNotified) {
					entry.failedNotified = true;
					this.reportTransportError(entry.peerId, '点对点连接失败');
				}
			} else if (Date.now() - entry.createdAt >= PEER_CONNECT_TIMEOUT_MS) {
				if (!entry.failedNotified) {
					entry.failedNotified = true;
					this.reportTransportError(entry.peerId, '点对点连接超时');
				}
			} else if (entry.connectTimer === null) {
				this.startConnectTimer(entry);
			}
		}
	}

	setModuleFlags(voiceEnabled: boolean, screenShareEnabled: boolean) {
		this.voiceEnabled = Boolean(voiceEnabled);
		this.screenShareEnabled = Boolean(screenShareEnabled);
		if (!this.voiceEnabled) {
			this.disableMicrophone();
			this.setVoiceState(false, true, this.speakerMuted);
		}

		if (!this.screenShareEnabled) {
			this.approvedViewerIds.clear();
			this.watchingPeerId = '';
		}

		if (!this.voiceEnabled && !this.screenShareEnabled) {
			for (const peerId of [...this.peers.keys()]) {
				this.closePeer(peerId);
			}
		} else {
			this.syncRoster([...this.members.values()]);
		}
	}

	setShareScope(approvedViewerIds: string[]) {
		this.approvedViewerIds = this.screenShareEnabled ? new Set(approvedViewerIds) : new Set();
		if (this.selfClientId && this.screenShareEnabled && typeof RTCPeerConnection !== 'undefined') {
			for (const viewerId of this.approvedViewerIds) {
				if (viewerId !== this.selfClientId && this.members.has(viewerId) && !this.peers.has(viewerId)) {
					this.ensurePeer(viewerId, this.selfClientId < viewerId);
				}
			}
		}
	}

	setWatchingPeer(peerId: string) {
		this.watchingPeerId = this.screenShareEnabled ? peerId : '';
		if (
			this.watchingPeerId
			&& this.selfClientId
			&& this.watchingPeerId !== this.selfClientId
			&& this.members.has(this.watchingPeerId)
			&& typeof RTCPeerConnection !== 'undefined'
			&& !this.peers.has(this.watchingPeerId)
		) {
			this.ensurePeer(this.watchingPeerId, this.selfClientId < this.watchingPeerId);
		}
	}

	unlockPlayback() {
		if (this.destroyed || typeof AudioContext === 'undefined') {
			return;
		}

		try {
			if (!this.playbackCtx) {
				this.playbackCtx = new AudioContext();
			}

			if (this.playbackCtx.state === 'suspended') {
				void this.playbackCtx.resume().catch(() => {});
			}
		} catch {}
	}

	syncRoster(list: ChatMember[]) {
		if (this.destroyed) {
			return;
		}

		const nextMap = new Map<string, ChatMember>();
		for (const m of list) {
			nextMap.set(m.client_id, m);
		}

		this.members = nextMap;

		for (const peerId of [...this.peers.keys()]) {
			if (!nextMap.has(peerId)) {
				this.closePeer(peerId);
			}
		}

		if (!this.selfClientId || typeof RTCPeerConnection === 'undefined') {
			return;
		}

		for (const member of list) {
			if (member.client_id === this.selfClientId) {
				continue;
			}

			const needVoice = this.voiceEnabled && (this.voiceJoined || member.voice_joined);
			const needShare = this.screenShareEnabled && (
				this.approvedViewerIds.has(member.client_id)
				|| this.watchingPeerId === member.client_id
			);
			if ((needVoice || needShare) && !this.peers.has(member.client_id)) {
				this.ensurePeer(member.client_id, this.selfClientId < member.client_id);
			}
		}
	}

	setVoiceState(joined: boolean, muted: boolean, speakerMuted: boolean) {
		const effectiveJoined = Boolean(joined && this.voiceEnabled);
		const effectiveMuted = effectiveJoined ? Boolean(muted) : true;
		this.voiceJoined = effectiveJoined;
		this.micMuted = effectiveMuted;
		this.speakerMuted = Boolean(speakerMuted);
		for (const entry of this.peers.values()) {
			if (entry.audioEl) {
				entry.audioEl.muted = this.speakerMuted || !effectiveJoined;
			}
		}

		if (this.localStream) {
			for (const track of this.localStream.getAudioTracks()) {
				track.enabled = effectiveJoined && !effectiveMuted;
			}
		}

		if (effectiveJoined && !this.speakerMuted) {
			this.unlockPlayback();
		}

		if (effectiveJoined && !effectiveMuted && !this.forceWebRtc) {
			this.startRelayRecorderIfNeeded();
		} else {
			this.stopRelayRecorder();
			if ((!effectiveJoined || effectiveMuted) && this.lastSpeaking) {
				this.lastSpeaking = false;
				this.callbacks.onSpeakingChange(false);
			}
		}
	}

	async enableMicrophone(): Promise<void> {
		if (!this.voiceEnabled) {
			throw new Error('实时语音已关闭');
		}

		if (this.localStream) {
			for (const track of this.localStream.getAudioTracks()) {
				track.enabled = true;
			}

			this.startSpeakingMonitor();
			this.startRelayRecorderIfNeeded();
			return;
		}

		if (!navigator.mediaDevices?.getUserMedia) {
			throw new Error('当前浏览器不支持麦克风采集');
		}

		const stream = await navigator.mediaDevices.getUserMedia({
			audio: {
				echoCancellation: true,
				noiseSuppression: true,
				autoGainControl: true,
			},
			video: false,
		});
		if (this.destroyed || !this.voiceEnabled) {
			stream.getTracks().forEach(t => t.stop());
			return;
		}

		this.localStream = stream;
		for (const entry of this.peers.values()) {
			const senders = entry.pc.getSenders();
			for (const track of stream.getAudioTracks()) {
				if (!senders.some(s => s.track === track)) {
					entry.pc.addTrack(track, stream);
				}
			}
		}

		this.startSpeakingMonitor();
		this.startRelayRecorderIfNeeded();
	}

	disableMicrophone() {
		this.stopRelayRecorder();
		if (this.localStream) {
			for (const track of this.localStream.getAudioTracks()) {
				track.enabled = false;
			}
		}

		if (this.lastSpeaking) {
			this.lastSpeaking = false;
			this.callbacks.onSpeakingChange(false);
		}
	}

	private startSpeakingMonitor() {
		if (!this.localStream || this.speakingTimer !== null || typeof AudioContext === 'undefined') {
			return;
		}

		try {
			const ctx = this.audioCtx || new AudioContext();
			this.audioCtx = ctx;
			const source = ctx.createMediaStreamSource(this.localStream);
			const analyser = ctx.createAnalyser();
			analyser.fftSize = 256;
			source.connect(analyser);
			const data = new Uint8Array(analyser.frequencyBinCount);
			this.speakingTimer = window.setInterval(() => {
				if (!this.voiceEnabled || !this.voiceJoined || this.micMuted) {
					if (this.lastSpeaking) {
						this.lastSpeaking = false;
						this.callbacks.onSpeakingChange(false);
					}

					return;
				}

				analyser.getByteTimeDomainData(data);
				let peak = 0;
				for (let i = 0; i < data.length; i++) {
					const v = Math.abs(data[i] - 128);
					if (v > peak) {
						peak = v;
					}
				}

				const speaking = peak > 10;
				if (speaking !== this.lastSpeaking) {
					this.lastSpeaking = speaking;
					this.callbacks.onSpeakingChange(speaking);
				}
			}, 180);
		} catch {}
	}

	private peersNeedingVoiceRelay(): string[] {
		if (this.forceWebRtc || !this.voiceEnabled) {
			return [];
		}

		const now = Date.now();
		const fallbackIds: string[] = [];
		for (const member of this.members.values()) {
			if (member.client_id === this.selfClientId || !member.voice_joined) {
				continue;
			}

			const entry = this.peers.get(member.client_id);
			const connected = entry && isPeerConnected(entry.pc);
			if (!connected && (!entry || now - entry.createdAt > 3500 || entry.pc.connectionState === 'failed')) {
				fallbackIds.push(member.client_id);
			}
		}

		return fallbackIds;
	}

	private startRelayRecorderIfNeeded() {
		if (this.forceWebRtc || !this.voiceEnabled || this.relayProcessor || !this.localStream || typeof AudioContext === 'undefined') {
			return;
		}

		try {
			const ctx = this.audioCtx || new AudioContext();
			this.audioCtx = ctx;
			if (ctx.state === 'suspended') {
				void ctx.resume().catch(() => {});
			}

			const source = ctx.createMediaStreamSource(this.localStream);
			const processor = ctx.createScriptProcessor(4096, 1, 1);
			const muteGain = ctx.createGain();
			muteGain.gain.value = 0;
			this.relayPendingSamples = [];
			processor.onaudioprocess = event => {
				if (this.destroyed || this.forceWebRtc || !this.voiceEnabled || !this.voiceJoined || this.micMuted) {
					this.relayPendingSamples = [];
					return;
				}

				const targets = this.peersNeedingVoiceRelay();
				if (targets.length === 0) {
					this.relayPendingSamples = [];
					return;
				}

				const input = event.inputBuffer.getChannelData(0);
				const pcm16 = downsampleTo16kInt16(input, ctx.sampleRate || 48000);
				for (let i = 0; i < pcm16.length; i++) {
					this.relayPendingSamples.push(pcm16[i]);
				}

				while (this.relayPendingSamples.length >= RELAY_CHUNK_SAMPLES) {
					const slice = new Int16Array(this.relayPendingSamples.splice(0, RELAY_CHUNK_SAMPLES));
					const wavBytes = encodeWav16kMono(slice);
					this.postVoiceChunk(targets, 'audio/wav', bytesToBase64(wavBytes), ++this.relayVoiceSeq);
				}
			};

			source.connect(processor);
			processor.connect(muteGain);
			muteGain.connect(ctx.destination);
			this.relaySource = source;
			this.relayProcessor = processor;
			this.relayMuteGain = muteGain;
		} catch {}
	}

	private stopRelayRecorder() {
		this.relayPendingSamples = [];
		if (this.relayProcessor) {
			try {
				this.relayProcessor.onaudioprocess = null;
				this.relayProcessor.disconnect();
			} catch {}

			this.relayProcessor = null;
		}

		if (this.relaySource) {
			try {
				this.relaySource.disconnect();
			} catch {}

			this.relaySource = null;
		}

		if (this.relayMuteGain) {
			try {
				this.relayMuteGain.disconnect();
			} catch {}

			this.relayMuteGain = null;
		}
	}

	private clearVoiceStream(stream: PeerVoiceStream) {
		if (stream.gapTimer !== null) {
			clearTimeout(stream.gapTimer);
			stream.gapTimer = null;
		}

		if (stream.startupTimer !== null) {
			clearTimeout(stream.startupTimer);
			stream.startupTimer = null;
		}

		stream.pending.clear();
		stream.nextExpectedSeq = null;
		stream.nextPlayTime = 0;
		stream.started = false;
	}

	private getVoiceStream(peerKey: string): PeerVoiceStream {
		let stream = this.voiceStreams.get(peerKey);
		if (!stream) {
			stream = {
				nextExpectedSeq: null,
				nextPlayTime: 0,
				pending: new Map(),
				gapTimer: null,
				startupTimer: null,
				started: false,
				fallbackSeq: 0,
				lastReceivedAt: 0,
			};
			this.voiceStreams.set(peerKey, stream);
		}

		return stream;
	}

	private startBufferedVoiceStream(peerKey: string, ctx: AudioContext) {
		if (this.destroyed || this.forceWebRtc || !this.voiceEnabled || !this.voiceJoined || this.speakerMuted || this.playbackCtx !== ctx) {
			return;
		}

		const stream = this.voiceStreams.get(peerKey);
		if (!stream || stream.started || stream.pending.size === 0) {
			return;
		}

		if (stream.startupTimer !== null) {
			clearTimeout(stream.startupTimer);
			stream.startupTimer = null;
		}

		stream.started = true;
		stream.nextExpectedSeq = Math.min(...stream.pending.keys());
		this.flushVoiceStream(peerKey, ctx);
	}

	private flushVoiceStream(peerKey: string, ctx: AudioContext) {
		if (this.destroyed || this.forceWebRtc || !this.voiceEnabled || !this.voiceJoined || this.speakerMuted || this.playbackCtx !== ctx) {
			return;
		}

		const stream = this.voiceStreams.get(peerKey);
		if (!stream || stream.nextExpectedSeq === null) {
			return;
		}

		let expectedSeq = stream.nextExpectedSeq;
		while (stream.pending.has(expectedSeq)) {
			const audioBuffer = stream.pending.get(expectedSeq)!;
			stream.pending.delete(expectedSeq);
			expectedSeq += 1;
			stream.nextExpectedSeq = expectedSeq;

			const now = ctx.currentTime;
			const prevEnd = stream.nextPlayTime;
			const startAt = prevEnd > now + 0.005 && prevEnd < now + 2 ? prevEnd : now + 0.04;
			const source = ctx.createBufferSource();
			source.buffer = audioBuffer;
			source.connect(ctx.destination);
			source.start(startAt);
			stream.nextPlayTime = startAt + audioBuffer.duration;
		}

		if (stream.gapTimer !== null) {
			clearTimeout(stream.gapTimer);
			stream.gapTimer = null;
		}

		if (stream.pending.size > 0) {
			stream.gapTimer = setTimeout(() => {
				stream.gapTimer = null;
				if (
					this.destroyed
					|| this.forceWebRtc
					|| !this.voiceEnabled
					|| !this.voiceJoined
					|| this.speakerMuted
					|| this.playbackCtx !== ctx
					|| stream.pending.size === 0
				) {
					return;
				}

				const earliest = Math.min(...stream.pending.keys());
				if (stream.nextExpectedSeq === null || earliest > stream.nextExpectedSeq) {
					stream.nextExpectedSeq = earliest;
				}

				this.flushVoiceStream(peerKey, ctx);
			}, 180);
		}
	}

	playRelayedVoiceChunk(fromClientId: string, mime: string, base64: string, seq?: number) {
		if (this.destroyed || this.forceWebRtc || !this.voiceEnabled || !this.voiceJoined || this.speakerMuted) {
			return;
		}

		try {
			const arrayBuffer = base64ToArrayBuffer(base64);
			if (typeof AudioContext !== 'undefined') {
				if (!this.playbackCtx) {
					this.playbackCtx = new AudioContext();
				}

				const ctx = this.playbackCtx;
				if (ctx.state === 'suspended') {
					void ctx.resume().catch(() => {});
				}

				const peerKey = fromClientId || '_default';
				const stream = this.getVoiceStream(peerKey);
				const nowMs = Date.now();
				const hasExplicitSeq = typeof seq === 'number' && Number.isInteger(seq) && seq >= 0;
				const chunkSeq = hasExplicitSeq ? seq : ++stream.fallbackSeq;

				if (stream.lastReceivedAt > 0 && nowMs - stream.lastReceivedAt > 2000) {
					this.clearVoiceStream(stream);
				} else if (hasExplicitSeq && stream.nextExpectedSeq !== null && chunkSeq < stream.nextExpectedSeq && chunkSeq <= 2 && nowMs - stream.lastReceivedAt > 500) {
					this.clearVoiceStream(stream);
				}

				stream.lastReceivedAt = nowMs;
				if (stream.started && stream.nextExpectedSeq !== null && chunkSeq < stream.nextExpectedSeq) {
					return;
				}

				void ctx.decodeAudioData(arrayBuffer.slice(0)).then(audioBuffer => {
					if (
						this.destroyed
						|| this.forceWebRtc
						|| !this.voiceEnabled
						|| !this.voiceJoined
						|| this.speakerMuted
						|| this.playbackCtx !== ctx
					) {
						return;
					}

					if (stream.started && stream.nextExpectedSeq !== null && chunkSeq < stream.nextExpectedSeq) {
						return;
					}

					if (stream.pending.size > 32) {
						const oldest = Math.min(...stream.pending.keys());
						stream.pending.delete(oldest);
					}

					stream.pending.set(chunkSeq, audioBuffer);
					if (!stream.started) {
						// Start immediately when the initial chunk (0 or 1) or an unsequenced chunk arrives;
						// otherwise hold a short reorder window (120ms) so an out-of-order first chunk (e.g. 2,1,3) is not dropped.
						if (!hasExplicitSeq || chunkSeq <= 1) {
							this.startBufferedVoiceStream(peerKey, ctx);
						} else if (stream.startupTimer === null) {
							stream.startupTimer = setTimeout(() => {
								stream.startupTimer = null;
								this.startBufferedVoiceStream(peerKey, ctx);
							}, 120);
						}
					} else {
						this.flushVoiceStream(peerKey, ctx);
					}
				}).catch(() => {
					if (stream.started && stream.nextExpectedSeq === chunkSeq) {
						stream.nextExpectedSeq = chunkSeq + 1;
						this.flushVoiceStream(peerKey, ctx);
					}
				});
				return;
			}

			const blob = new Blob([arrayBuffer], {type: mime || 'audio/wav'});
			const url = URL.createObjectURL(blob);
			const audio = new Audio(url);
			audio.onended = () => URL.revokeObjectURL(url);
			audio.onerror = () => URL.revokeObjectURL(url);
			void audio.play().catch(() => URL.revokeObjectURL(url));
		} catch {}
	}

	private notifyScreenFallbackFailure(peerId: string) {
		const entry = this.peers.get(peerId);
		const now = Date.now();
		if (entry && now - entry.lastScreenErrorAt < SCREEN_ERROR_THROTTLE_MS) {
			return;
		}

		if (entry) {
			entry.lastScreenErrorAt = now;
		}

		this.reportTransportError(peerId, '点对点连接未建立，画面同步失败');
	}

	broadcastScreenState(state: SharedScreenState, targetClientId?: string) {
		if (this.destroyed || !this.screenShareEnabled) {
			return;
		}

		const canReceive = (peerId: string) => this.approvedViewerIds.has(peerId);
		const packet = JSON.stringify({kind: 'screen_state', state});
		if (targetClientId) {
			if (!canReceive(targetClientId)) {
				return;
			}

			const entry = this.peers.get(targetClientId);
			if (entry?.dc?.readyState === 'open') {
				try {
					entry.dc.send(packet);
					return;
				} catch {}
			}

			if (this.forceWebRtc) {
				this.notifyScreenFallbackFailure(targetClientId);
				return;
			}

			sendChatSignal({type: 'chat_screen_state', target_client_id: targetClientId, state});
			return;
		}

		const fallbackTargets: string[] = [];
		for (const member of this.members.values()) {
			if (member.client_id === this.selfClientId || !canReceive(member.client_id)) {
				continue;
			}

			const entry = this.peers.get(member.client_id);
			if (entry?.dc?.readyState === 'open') {
				try {
					entry.dc.send(packet);
					continue;
				} catch {}
			}

			fallbackTargets.push(member.client_id);
		}

		if (fallbackTargets.length === 0) {
			return;
		}

		if (this.forceWebRtc) {
			for (const viewerId of fallbackTargets) {
				this.notifyScreenFallbackFailure(viewerId);
			}

			return;
		}

		for (const viewerId of fallbackTargets) {
			sendChatSignal({type: 'chat_screen_state', target_client_id: viewerId, state});
		}
	}

	async handleRtcSignal(fromClientId: string, signal: Record<string, any>) {
		if (
			this.destroyed
			|| !this.selfClientId
			|| (!this.voiceEnabled && !this.screenShareEnabled)
			|| typeof RTCPeerConnection === 'undefined'
		) {
			return;
		}

		const entry = this.ensurePeer(fromClientId, false);
		const pc = entry.pc;
		try {
			if (signal.description) {
				const description = signal.description as RTCSessionDescriptionInit;
				const offerCollision = description.type === 'offer' && (entry.makingOffer || pc.signalingState !== 'stable');
				if (offerCollision && !entry.polite) {
					return;
				}

				await pc.setRemoteDescription(description);
				if (description.type === 'offer') {
					await pc.setLocalDescription();
					this.postRtcSignal(fromClientId, {description: pc.localDescription?.toJSON ? pc.localDescription.toJSON() : pc.localDescription});
				}
			} else if (signal.candidate) {
				await pc.addIceCandidate(signal.candidate as RTCIceCandidateInit);
			}
		} catch {}
	}

	private ensurePeer(peerId: string, createChannel: boolean): PeerEntry {
		const existing = this.peers.get(peerId);
		if (existing) {
			return existing;
		}

		const pc = new RTCPeerConnection(ICE_CONFIG);
		const polite = this.selfClientId > peerId;
		const entry: PeerEntry = {
			peerId,
			pc,
			dc: null,
			audioEl: null,
			createdAt: Date.now(),
			makingOffer: false,
			polite,
			connectTimer: null,
			failedNotified: false,
			lastScreenErrorAt: 0,
		};
		this.peers.set(peerId, entry);

		const handleStateUpdate = () => {
			if (this.destroyed || this.peers.get(peerId) !== entry) {
				return;
			}

			if (isPeerConnected(pc)) {
				this.clearConnectTimer(entry);
				entry.failedNotified = false;
				this.callbacks.onPeerConnectionState?.(peerId, 'connected');
				return;
			}

			if (pc.connectionState === 'failed' || pc.iceConnectionState === 'failed') {
				this.clearConnectTimer(entry);
				this.callbacks.onPeerConnectionState?.(peerId, 'failed');
				if (!entry.failedNotified) {
					entry.failedNotified = true;
					this.reportTransportError(peerId, '点对点连接失败');
				}
			}
		};

		pc.onconnectionstatechange = handleStateUpdate;
		pc.oniceconnectionstatechange = handleStateUpdate;

		const bindDataChannel = (dc: RTCDataChannel) => {
			entry.dc = dc;
			dc.onopen = () => {
				entry.failedNotified = false;
				entry.lastScreenErrorAt = 0;
			};

			dc.onmessage = event => {
				try {
					const parsed = JSON.parse(String(event.data));
					if (parsed?.kind === 'screen_state' && parsed.state) {
						this.callbacks.onScreenState(peerId, parsed.state as SharedScreenState);
					}
				} catch {}
			};
		};

		if (createChannel) {
			bindDataChannel(pc.createDataChannel('omp-review-chat', {ordered: false, maxRetransmits: 0}));
		} else {
			pc.ondatachannel = event => bindDataChannel(event.channel);
		}

		if (this.localStream && this.voiceEnabled) {
			for (const track of this.localStream.getAudioTracks()) {
				pc.addTrack(track, this.localStream);
			}
		}

		pc.ontrack = event => {
			const [stream] = event.streams;
			if (!stream) {
				return;
			}

			if (!entry.audioEl) {
				const audio = document.createElement('audio');
				audio.autoplay = true;
				audio.muted = this.speakerMuted || !this.voiceJoined;
				entry.audioEl = audio;
			}

			entry.audioEl.srcObject = stream;
			void entry.audioEl.play().catch(() => {});
		};

		pc.onicecandidate = event => {
			if (event.candidate) {
				this.postRtcSignal(peerId, {candidate: event.candidate.toJSON ? event.candidate.toJSON() : event.candidate});
			}
		};

		pc.onnegotiationneeded = async () => {
			try {
				entry.makingOffer = true;
				await pc.setLocalDescription();
				this.postRtcSignal(peerId, {description: pc.localDescription?.toJSON ? pc.localDescription.toJSON() : pc.localDescription});
			} catch {} finally {
				entry.makingOffer = false;
			}
		};

		this.startConnectTimer(entry);
		return entry;
	}

	private closePeer(peerId: string) {
		const entry = this.peers.get(peerId);
		if (!entry) {
			return;
		}

		this.clearConnectTimer(entry);
		this.peers.delete(peerId);
		try {
			entry.dc?.close();
		} catch {}

		try {
			entry.pc.close();
		} catch {}

		if (entry.audioEl) {
			entry.audioEl.srcObject = null;
			entry.audioEl = null;
		}
	}

	destroy() {
		this.destroyed = true;
		this.stopRelayRecorder();
		if (this.speakingTimer !== null) {
			window.clearInterval(this.speakingTimer);
			this.speakingTimer = null;
		}

		if (this.audioCtx) {
			void this.audioCtx.close().catch(() => {});
			this.audioCtx = null;
		}

		if (this.playbackCtx) {
			void this.playbackCtx.close().catch(() => {});
			this.playbackCtx = null;
		}

		for (const stream of this.voiceStreams.values()) {
			this.clearVoiceStream(stream);
		}

		this.voiceStreams.clear();

		if (this.localStream) {
			this.localStream.getTracks().forEach(t => t.stop());
			this.localStream = null;
		}

		for (const peerId of [...this.peers.keys()]) {
			this.closePeer(peerId);
		}

		this.members.clear();
	}
}
