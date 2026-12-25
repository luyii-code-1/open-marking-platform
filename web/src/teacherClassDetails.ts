import {useState} from 'react';
import {useResource} from './api';
import type {TeacherClassItem, TeacherWorkspaceData} from './TeacherWorkspacePanel';

export type ClassStudent = {
	id: string;
	name: string;
	candidate_number: string;
	class_name: string;
};

export type ClassTab = 'students' | 'exams';

export function classTitle(cls: {grade?: string; name: string}) {
	return cls.grade && !cls.name.startsWith(cls.grade) ? `${cls.grade} · ${cls.name}` : cls.name;
}

export function studentCountLabel(cls: TeacherClassItem, scoped: boolean) {
	if (scoped) {
		return `覆盖 ${cls.student_count} 人`;
	}

	if (cls.class_type === 'teaching' && !cls.student_count) {
		return '尚未分配走班学生';
	}

	return `${cls.student_count} 名学生`;
}

export function useTeacherClassDetails(data: TeacherWorkspaceData) {
	const [classId, setClassId] = useState<string | null>(null);
	const [tab, setTab] = useState<ClassTab>('students');
	const [examQuery, setExamQuery] = useState('');
	const activeClass = data.classes.find(cls => cls.id === classId)
		?? data.scoped_classes?.find(cls => cls.id === classId);

	function openClass(cls: TeacherClassItem, target: ClassTab = cls.exam_count ? 'exams' : 'students') {
		setClassId(cls.id);
		setTab(target);
		setExamQuery('');
	}

	const q = examQuery.trim().toLowerCase();
	const exams = activeClass?.exams ?? [];
	const filteredExams = q
		? exams.filter(exam =>
			exam.project_name.toLowerCase().includes(q) || exam.project_id.toLowerCase().includes(q)
			|| exam.cards.some(card => `${card.subject} ${card.name}`.toLowerCase().includes(q)),
		)
		: exams;
	return {
		activeClass, openClass, closeClass: () => setClassId(null), tab, setTab, examQuery, setExamQuery, filteredExams,
	};
}

export function useClassStudents(cls: TeacherClassItem) {
	const {data, loaded, loading, error, reload} = useResource<ClassStudent[]>(
		`/teaching/my-workspace/classes/${encodeURIComponent(cls.id)}/students`, [],
	);
	const [query, setQuery] = useState('');
	const q = query.trim().toLowerCase();
	const students = q
		? data.filter(student =>
			student.name.toLowerCase().includes(q) || student.candidate_number.toLowerCase().includes(q),
		)
		: data;
	const emptyText = data.length
		? '没有匹配的学生'
		: cls.class_type === 'teaching' ? '尚未分配走班学生' : '该班级暂无学生';
	const pending = !loaded || (loading && !data.length);
	return {
		students, query, setQuery, emptyText, total: data.length, pending, loading, error, reload,
	};
}
