export const teacherSections = [
  { text: '开始使用', items: [{ text: '登录与设备', link: '/teacher/login' }] },
  { text: '制作答题卡', items: [
    { text: '教师制卡流程', link: '/teacher/card-making' },
    { text: '纸张与版面', link: '/teacher/card-layout' },
    { text: '题目、答案与分值', link: '/teacher/card-questions' },
    { text: '检查、审核与修订', link: '/teacher/card-review' },
    { text: '制卡常见问题', link: '/teacher/card-faq' }
  ] },
  { text: '阅卷与成绩', items: [
    { text: '阅卷操作', link: '/teacher/marking' },
    { text: '成绩与讲评', link: '/teacher/scores' }
  ] }
];
export const teacherPages = teacherSections.flatMap(section => section.items);
