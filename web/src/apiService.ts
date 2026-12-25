const CARD_API = '/api/card/v1';
const CORE_API = '/api/v1';

export function apiService(path: string, method = 'GET') {
	const route = path.split('?', 1)[0];
	if (['teacher-templates', 'template-library'].includes(route.split('/', 2)[1])) {
		return CARD_API;
	}

	if (/^\/groups\/[^/]+\/(?:drafts\/[^/]+|compatible\/(?:reference|anchor|reextract-anchors|rectify|ai-sessions(?:\/.*)?)|paper-ai-sessions)$/.test(route)) {
		return CARD_API;
	}

	if (/^\/subjects\/[^/]+\/default-group$/.test(route)) {
		return CARD_API;
	}

	if (/^\/templates\/(versions|check|subjective-layout|objective-preview|preview)$/.test(route)) {
		return CARD_API;
	}

	if (/^\/templates\/[^/]+\/(?:publish|pdf|save-to-library|compatible\/trial)$/.test(route)) {
		return CARD_API;
	}

	if (route === '/templates' && method === 'POST') {
		return CARD_API;
	}

	if (/^\/templates\/[^/]+$/.test(route) && ['PUT', 'DELETE'].includes(method)) {
		return CARD_API;
	}

	return CORE_API;
}
