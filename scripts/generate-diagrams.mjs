import { writeFileSync } from 'node:fs';

const output = new URL('../docs/public/img/', import.meta.url);
const escape = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const text = (x, y, value, size = 15, weight = 400, fill = '#34465e', anchor = 'middle') =>
  `<text x="${x}" y="${y}" text-anchor="${anchor}" font-size="${size}" font-weight="${weight}" fill="${fill}">${escape(value)}</text>`;
const palette = {
  blue: ['#edf5ff', '#85b6f1'], amber: ['#fff8e8', '#e6bf68'],
  gray: ['#f4f6f9', '#b8c5d5'], green: ['#edf8f3', '#7dbfa2']
};
function box(x, y, w, h, title, description, color = 'blue') {
  const [fill, stroke] = palette[color];
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="${fill}" stroke="${stroke}"/>`
    + text(x + w / 2, y + h / 2 - 4, title, 19, 600, '#193653')
    + text(x + w / 2, y + h / 2 + 23, description, 13);
}
const arrow = (x1, y1, x2, y2, label = '') =>
  `<path d="M${x1} ${y1}L${x2} ${y2}" fill="none" stroke="#8193ab" stroke-width="2" marker-end="url(#arrow)"/>`
  + (label ? text((x1 + x2) / 2, (y1 + y2) / 2 - 12, label, 12) : '');
function save(name, title, height, body, description) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 ${height}" width="960" role="img" aria-labelledby="title desc"><title id="title">${escape(title)}</title><desc id="desc">${escape(description)}</desc><defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="#8193ab"/></marker></defs><rect x=".5" y=".5" width="959" height="${height - 1}" rx="16" fill="#fff" stroke="#dce5ef"/><g font-family="Microsoft YaHei,PingFang SC,Segoe UI,sans-serif">${text(32, 43, title, 23, 600, '#193653', 'start')}${body}</g></svg>`;
  writeFileSync(new URL(name, output), svg + '\n');
}

{
  const steps = [
    ['制作答题卡', '教师：题号、分值、作答区', 'blue'],
    ['审核与印发', '管理员与考务人员', 'amber'],
    ['扫描与分配', '扫描答卷、安排阅卷任务', 'gray'],
    ['评阅作答', '教师：评分、异常与仲裁', 'blue'],
    ['发布成绩', '负责人员核对并发布', 'green'],
    ['成绩与讲评', '教师：班级成绩、课堂讲评', 'blue']
  ];
  let body = '';
  steps.forEach(([title, desc, color], i) => {
    const x = 32 + (i % 3) * 316, y = i < 3 ? 83 : 231;
    body += box(x, y, 264, 92, title, desc, color);
    if (i % 3 < 2) body += arrow(x + 264, y + 46, x + 316, y + 46);
  });
  body += '<path d="M796 175V201H164V231" fill="none" stroke="#8193ab" stroke-width="2" marker-end="url(#arrow)"/>';
  body += text(480, 361, '阅卷中即可查看授权范围内的成绩与讲评；未发布成绩会随评分进度变化。', 14);
  save('workflow.svg', '一场考试的工作顺序', 386, body, '制作、审核印发、扫描分配、评阅、成绩发布与讲评；阅卷中可查看授权范围内成绩。');
}
{
  let body = '';
  const states = [
    ['草稿', '制作、保存、检查', 'blue'],
    ['待审核', '普通卡仍可更新推送', 'amber'],
    ['审核中', '创建副本继续修改', 'amber'],
    ['已采用', '考试版式另行维护', 'green']
  ];
  states.forEach(([title, desc, color], i) => {
    const x = 22 + i * 244;
    body += box(x, 83, 190, 90, title, desc, color);
    if (i < 3) body += arrow(x + 190, 128, x + 244, 128, ['推送', '开始审核', '采用'][i]);
  });
  body += box(510, 235, 190, 80, '已退回', '查看意见并修改', 'gray');
  body += arrow(605, 173, 605, 235);
  body += text(635, 210, '退回', 12, 400, '#34465e', 'start');
  body += '<path d="M510 275H361V173" fill="none" stroke="#8193ab" stroke-width="2" marker-end="url(#arrow)"/>';
  body += text(415, 300, '修改、保存后重新推送', 12);
  body += text(480, 359, '普通题卡的状态与后续操作；协作题卡按全员确认和共同修订流程处理。', 14);
  save('card-status.svg', '普通题卡的审核状态', 388, body, '草稿推送后为待审核，管理员开始审核后锁定；退回可修改，审核中或采用后创建副本。');
}
{
  let body = '';
  const steps = [
    ['领取作答', '选择被分配的题目'], ['阅读与给分', '按统一评分标准'],
    ['提交评分', '获得服务器确认'], ['进入下一份', '或回看评分记录']
  ];
  steps.forEach(([title, desc], i) => {
    const x = 22 + i * 244;
    body += box(x, 83, 190, 90, title, desc);
    if (i < 3) body += arrow(x + 190, 128, x + 244, 128);
  });
  body += box(32, 231, 280, 100, '图像或作答异常', '报告异常卷，等待管理人员核查', 'amber');
  body += box(340, 231, 280, 100, '双评分差达到阈值', '由具备仲裁分工的教师处理', 'gray');
  body += box(648, 231, 280, 100, '网络中断', '本机保留记录，联网后核对上传', 'green');
  body += text(480, 378, '成绩发布后锁定；需要更正时，由负责人员发起成绩复核。', 15);
  save('marking-flow.svg', '一份作答的评阅流程', 408, body, '领取、阅读给分、提交并确认、下一份；另外说明异常、仲裁、离线记录和发布锁定。');
}
{
  let body = '';
  ['考试', '年级', '班级', '题卡'].forEach((label, i) => {
    const x = 22 + i * 244;
    body += box(x, 83, 190, 83, label, '依次选择授权范围');
    if (i < 3) body += arrow(x + 190, 124, x + 244, 124);
  });
  const tasks = [['选择重点题', '原卷顺序 / 低得分率'], ['阅读统计', '得分率、选项与分数分布'], ['按需对比', '授权范围内的班级'], ['课堂讲解', '揭示答案、显示作答分布']];
  tasks.forEach(([label, desc], i) => {
    const x = 22 + i * 244;
    body += box(x, 224, 190, 90, label, desc, i === 3 ? 'green' : 'gray');
    if (i < 3) body += arrow(x + 190, 269, x + 244, 269);
  });
  body += text(480, 365, '未发布题卡也可讲评；切换题目或班级后，答案与作答分布恢复隐藏。', 14);
  save('lesson-workflow.svg', '从班级成绩进入试卷讲评', 394, body, '先选考试、年级、班级和题卡，再选择重点题、阅读统计、对比和课堂讲解。');
}
console.log('Updated 4 guide diagrams');
