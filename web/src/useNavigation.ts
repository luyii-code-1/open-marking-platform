import {useEffect, useRef, useState} from 'react';
import {readLocation} from './examNavigation';

const unsaved = new Set<symbol>();
const guards = new Set<symbol>();
export const hasUnsavedChanges = () => guards.size > 0;
export const confirmLeaving = () => !unsaved.size || window.confirm('当前页面有未保存修改，确认离开？');

export function useUnsavedChanges(dirty: boolean, unloadOnly = false) {
	useEffect(() => {
		if (!dirty) {
			return;
		}

		const id = Symbol();
		guards.add(id);
		if (!unloadOnly) {
			unsaved.add(id);
		}

		const beforeUnload = (event: BeforeUnloadEvent) => {
			event.preventDefault();
			event.returnValue = '有未保存的内容';
		};

		window.addEventListener('beforeunload', beforeUnload);
		return () => {
			guards.delete(id);
			unsaved.delete(id);
			window.removeEventListener('beforeunload', beforeUnload);
		};
	}, [dirty, unloadOnly]);
}

export function useNavigation() {
	const [location, setLocation] = useState(() => readLocation(window.location.hash));
	const previous = useRef(window.location.hash);
	useEffect(() => {
		const changed = () => {
			const next = window.location.hash;
			if (next === previous.current) {
				return;
			}

			if (!confirmLeaving()) {
				window.history.replaceState(null, '', previous.current || '#/dashboard');
				return;
			}

			previous.current = next;
			setLocation(readLocation(next));
		};

		window.addEventListener('hashchange', changed);
		return () => window.removeEventListener('hashchange', changed);
	}, []);
	function navigate(path: string, replace = false) {
		if (replace) {
			window.history.replaceState(null, '', path);
			previous.current = path;
			setLocation(readLocation(path));
		} else {
			window.location.hash = path;
		}
	}

	return {location, navigate};
}
