import type {Row} from './api';

export type TeacherAssignment = {class_id: string; subjects: string[]; homeroom: boolean};

export function readTeacherAssignments(classes: Row[], teacherId: string): TeacherAssignment[] {
	return classes.flatMap(cls => {
		const role = cls.teaching?.[teacherId];
		if (!role && !cls.teacher_ids?.includes(teacherId)) {
			return [];
		}

		return [{class_id: cls.id, subjects: [...(role?.subjects ?? [])], homeroom: !!role?.homeroom}];
	});
}

export function buildTeacherAssignments(
	classes: Row[], taught: string[], homerooms: string[], subjects: Record<string, string[]>,
): TeacherAssignment[] {
	const byId = new Map(classes.map(c => [c.id, c]));
	const teaching = new Set(taught);
	const heads = new Set(homerooms);
	return [...new Set([...teaching, ...heads])].map(id => {
		const cls = byId.get(id);
		if (!cls) {
			throw new Error('班级列表已更新，请刷新后重新编辑');
		}

		const selected = cls.class_type === 'teaching' ? [cls.subject] : subjects[id] || [];
		return {class_id: id, subjects: teaching.has(id) ? selected : [], homeroom: heads.has(id)};
	});
}
