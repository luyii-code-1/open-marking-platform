import { Button } from './Button'
import { useEffect, useState } from 'react'
import { Alert, App, Card, Descriptions, Form, Input, InputNumber, Modal, Select, Space, Spin, Switch, Tabs, Tag, Typography } from 'antd'
import { Table } from './DataTable'
import { TagPicker } from './TagPicker'
import { download, send, useResource, type Row } from './api'
import { AssetImage } from './components'
import { ErrorNotice } from './EntityTable'
import { cardScopeLabel, examPath, unassignedGrade } from './examNavigation'
import { HierarchyPicker } from './HierarchyPicker'
import { ObjectiveReview } from './ObjectiveReview'

const kinds:Record<string,string>={automatic:'自动检查',recognition:'定位识别失败',wrong_paper:'混卷或正反面不符',scan_quality:'扫描页面质量',exception:'教师报告'}
const rules:Record<string,string>={blank_answers:'客观题留空数量',same_answer_run:'连续相同选项',invalid_single:'单选题多选'}

export function Exceptions({
  groupId,
  initialTab = 'anomalies',
  initialGroupId,
  onTabChange,
}: {
  groupId?: string
  initialTab?: 'anomalies' | 'objective'
  initialGroupId?: string
  onTabChange?: (tab: 'anomalies' | 'objective') => void
}) {
  const [tab, setTab] = useState<'anomalies' | 'objective'>(initialTab)
  useEffect(() => {
    setTab(initialTab)
  }, [initialTab])

  const [selectedGroup,setGroup]=useState(groupId || ''),group=groupId || selectedGroup,[schoolTag,setSchoolTag]=useState(''),[status,setStatus]=useState<string|undefined>('open'),[selected,setSelected]=useState<string[]>([]),[detailId,setDetailId]=useState(''),[resolution,setResolution]=useState(''),[bulk,setBulk]=useState(false),[busy,setBusy]=useState(false),[savingRules,setSavingRules]=useState(false),[form]=Form.useForm()
  const projects=useResource<Row[]>('/projects',[]),subjects=useResource<Row[]>('/subjects',[]),groups=useResource<Row[]>('/groups',[]),schoolTags=useResource<Row[]>('/tags?category=school',[])
  const schoolOptions=[...new Set([...schoolTags.data.filter(t=>t.category==='school').map(t=>String(t.name)),...projects.data.flatMap(p=>Array.isArray(p.school_tags)?p.school_tags.map(String):[])].filter(Boolean))].sort().map(s=>({value:s,label:s}))
  const queryParams=new URLSearchParams({...group?{group_id:group}:{},...status?{status}:{},...schoolTag?{school_tag:schoolTag}:{}})
  const list=useResource<Row[]>(`/exceptions?${queryParams}`,[])
  const configuration=useResource<Record<string,any>>(group?`/groups/${group}/anomaly-rules`:null,{},{live:false})
  const details=useResource<any>(detailId?`/exceptions/${detailId}`:null,null)
  const {message}=App.useApp()
  useEffect(()=>{form.resetFields();if(group)form.setFieldsValue(configuration.data)},[configuration.data,group,form])
  async function resolve(ids:string[]) {
    if(!resolution.trim()){message.warning('请填写核查结论');return}
    setBusy(true)
    try{await send('/exceptions/resolve',{ids,resolution});setDetailId('');setBulk(false);setSelected([]);await list.reload();message.success('核查结论已保存')}catch(e){message.error((e as Error).message)}finally{setBusy(false)}
  }
  const item=details.data?.exception,scope=details.data?.context
  const currentGroupObj=groups.data.find(g=>g.id===(scope?.group_id||group))
  const currentProjectObj=projects.data.find(p=>p.id===subjects.data.find(s=>s.id===currentGroupObj?.subject_id)?.project_id)
  const statistics=Boolean(currentGroupObj?.statistics_mode || currentProjectObj?.category==='statistics')
  const correctionPath=scope?.project_id&&scope.subject_id&&scope.group_id?examPath({projectId:scope.project_id,subjectId:scope.subject_id,gradeId:scope.grade_id||unassignedGrade,groupId:scope.group_id,section:'scans',scanTab:'correct',correction:{batchId:scope.batch_id,pageId:scope.page_id,submissionId:scope.submission_id}}):undefined
  const anomalyView=<Space direction="vertical" size={16} style={{width:'100%'}}>
    <Card title="异常卷" extra={<Button onClick={list.reload} loading={list.loading}>刷新</Button>}>
      <Space wrap style={{marginBottom:16}}>{!groupId && schoolOptions.length > 0 && <Select allowClear placeholder="全部学校" style={{minWidth:140}} value={schoolTag||undefined} options={schoolOptions} onChange={value=>{setSchoolTag(value||'');setSelected([])}}/>}{!groupId && <HierarchyPicker allowClear statisticsUnits placeholder="全部题卡" value={group} onChange={value=>{setGroup(value);setSelected([])}}/>}<TagPicker compact allowClear clearLabel="全部状态" value={status} options={[{label:'待核查',value:'open',color:'orange'},{label:'已处理',value:'resolved',color:'green'}]} onChange={value=>{setStatus(value);setSelected([])}}/><Button onClick={()=>download(`/exports/exceptions?${queryParams}`,'异常核查.csv').catch(e=>message.error(e.message))}>导出</Button><Button disabled={!selected.length} onClick={()=>{setBulk(true);setResolution('')}}>批量处理（{selected.length}）</Button></Space>
      <ErrorNotice error={list.error||projects.error||subjects.error||groups.error} retry={list.reload}/>
      <Table rowKey="id" loading={list.loading} dataSource={list.data} rowSelection={{selectedRowKeys:selected,onChange:keys=>setSelected(keys.map(String))}} columns={[
        {title:'类型',dataIndex:'kind',render:value=>kinds[value]||value},
        ...!groupId?[{title:'题卡',dataIndex:'group_id',render:(id:string)=>{
          const g=groups.data.find(item=>item.id===id),s=subjects.data.find(item=>item.id===g?.subject_id)
          const label=cardScopeLabel(g,subjects.data,projects.data)
          return g&&s?<a href={examPath({projectId:s.project_id,subjectId:s.id,gradeId:g.grade_id||unassignedGrade,groupId:g.id,section:'exceptions'})}>{label}</a>:label
        }}]:[],
        {title:'学校',render:(_:unknown,row:Row)=>{
          const g=groups.data.find(item=>item.id===row.group_id),s=subjects.data.find(item=>item.id===g?.subject_id),p=projects.data.find(item=>item.id===s?.project_id)
          const schools:string[]=(Array.isArray(row.school_tags)&&row.school_tags.length?row.school_tags:p?.school_tags)||[]
          return schools.length?<Space size={4} wrap>{schools.map(name=><Tag key={name} color="blue">{name}</Tag>)}</Space>:'—'
        }},
        {title:'准考证号',dataIndex:'candidate_number',render:v=>v||'—'},
        {title:'说明',dataIndex:'reason',render:v=>v||'—'},
        {title:'状态',dataIndex:'status',render:value=><Tag color={value==='open'?'orange':'green'}>{value==='open'?'待核查':'已处理'}</Tag>},
        {title:'操作',render:(_,row)=><Button onClick={()=>{setDetailId(row.id);setResolution(row.resolution||'')}}>查看与处理</Button>},
      ]}/>
    </Card>
    {group&&<Card title="自动检查规则">
      <Typography.Paragraph type="secondary">规则用于提示人工核查，不修改识读结果或分数。保存后重新检查本题卡已有答卷；关闭规则会结束该规则仍待核查的事项。</Typography.Paragraph>
      <ErrorNotice error={configuration.error} retry={configuration.reload}/>
      <Form form={form} layout="vertical" onFinish={async value=>{setSavingRules(true);try{const result=await send<{checked_submissions:number}>(`/groups/${group}/anomaly-rules`,value,'PUT');await configuration.reload();await list.reload();message.success(`已检查 ${result.checked_submissions} 份答卷`)}catch(e){message.error((e as Error).message)}finally{setSavingRules(false)}}}>
        {Object.entries(rules).map(([key,label])=><Space key={key} align="start" wrap><Form.Item name={[key,'enabled']} label={label} valuePropName="checked"><Switch/></Form.Item>{key!=='invalid_single'&&<Form.Item name={[key,key==='blank_answers'?'min_count':'min_run']} label="达到此数量时提示" rules={[{required:true}]}><InputNumber min={key==='blank_answers'?1:2} max={10000}/></Form.Item>}</Space>)}
        <Button type="primary" htmlType="submit" loading={savingRules} disabled={configuration.loading || savingRules}>保存并重新检查</Button>
      </Form>
    </Card>}
    <Modal width={1000} title="查看与核查" open={!!detailId} onCancel={()=>setDetailId('')} confirmLoading={busy} okButtonProps={{disabled:!resolution.trim()||details.loading||!!details.error}} onOk={()=>resolve([detailId])} okText="记录核查结论">
      <ErrorNotice error={details.error} retry={details.reload}/>
      {details.loading&&<div className="workspace-loading"><Spin/></div>}
      {!details.loading&&details.data&&<Space direction="vertical" style={{width:'100%'}}>
        <Descriptions column={2} items={Object.entries({考试:details.data.context.project,科目:details.data.context.subject,题卡:details.data.context.group,...(!statistics?{考场备注:details.data.context.room}:{}),准考证号:details.data.context.candidate_number,姓名:details.data.context.student_name,类型:kinds[item.kind]||item.kind,说明:item.reason,原核查结论:item.resolution}).map(([label,value])=>({label,children:String(value||'—')}))}/>
        {item.evidence&&<Alert type="info" message="触发依据" description={<pre style={{whiteSpace:'pre-wrap'}}>{JSON.stringify(item.evidence,null,2)}</pre>}/>}
        {details.data.answer_image_url&&<AssetImage src={details.data.answer_image_url}/>}
        <Tabs items={details.data.pages.map((page:Row)=>({key:page.id,label:`${page.side==='front'?'正面':'背面'} · 序号 ${page.sequence}`,children:<><Typography.Paragraph>识读选项：{Object.entries(page.selections).map(([number,answer])=>`第${number}题 ${(answer as string[]).join('、')||'空白'}`).join('；')||'无客观题记录'}</Typography.Paragraph><AssetImage src={page.image_url}/></>}))}/>
        <Typography.Paragraph type="secondary">需更正考号、选项或答题区域时，在「扫描与补扫 / 纠正与补扫」中保存，随后回到这里记录核查结论。 {correctionPath&&<a href={correctionPath} target="_blank" rel="noopener noreferrer">在新标签页核对关联记录</a>}</Typography.Paragraph>
      </Space>}
      <Input.TextArea rows={3} value={resolution} onChange={e=>setResolution(e.target.value)} placeholder="填写核查结论与处理结果"/>
    </Modal>
    <Modal title={`批量处理 ${selected.length} 条事项`} open={bulk} onCancel={()=>setBulk(false)} confirmLoading={busy} okButtonProps={{disabled:!resolution.trim()}} onOk={()=>resolve(selected)}><Typography.Paragraph>为所选记录保存同一份核查结论。识读数据和分数需要在对应工作台另行更正。</Typography.Paragraph><Input.TextArea rows={4} value={resolution} onChange={e=>setResolution(e.target.value)} placeholder="填写共同的核查结论"/></Modal>
  </Space>

  if (groupId && statistics) return anomalyView

  return <Tabs
    activeKey={tab}
    onChange={key => {
      const next = key === 'objective' ? 'objective' : 'anomalies'
      setTab(next)
      onTabChange?.(next)
    }}
    items={[
      { key: 'anomalies', label: '异常卷核查', children: anomalyView },
      { key: 'objective', label: '客观题核查与重批', children: <ObjectiveReview fixedGroupId={groupId} initialGroupId={initialGroupId} /> },
    ]}
  />
}
