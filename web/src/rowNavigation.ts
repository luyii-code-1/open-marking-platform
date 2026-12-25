import type {HTMLAttributes} from 'react';

export function rowNavigation(enter: () => void, label: string, extraClassName?: string): HTMLAttributes<HTMLElement> {
	return {
		tabIndex: 0, 'aria-label': `打开${label}`, className: ['navigable-row', extraClassName].filter(Boolean).join(' '),
		onClick: event => {
			// React portals bubble through the component tree, outside the table row's DOM.
			if (event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) {
				return;
			}

			if (!(event.target as Element).closest('a,button,input,select,textarea,label,[contenteditable="true"],.row-actions,.ant-table-selection-column,[role="button"],[role="menuitem"],.ant-dropdown-trigger') && !window.getSelection()?.toString()) {
				enter();
			}
		},
		onKeyDown: event => {
			if (!event.defaultPrevented && event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
				event.preventDefault();
				enter();
			}
		},
	};
}
