import {useEffect,useRef,useState,type ReactNode} from 'react'
import {Checkbox,Empty,Input,Pagination,Select,Tabs,Tag} from 'antd'
import {scannerCall} from './scanner-bridge'
import type {Paper} from './scannerRoomPages'
import {Button} from './Button'
import {ArrowDownOutlined,ArrowUpOutlined,ZoomInOutlined,ZoomOutOutlined} from '@ant-design/icons'

type Row=Record<string,any>&{id:string}
type Props={
  rows:Row[];papers:Paper[];total:number;page:number;onPage:(page:number)=>void
  selected?:Row|null;onSelect:(row:Row)=>void;capturing:boolean;syncing:boolean;processing:boolean;processingRemaining:number;needsReview:boolean;uploaded:boolean
  online?:boolean;openRoster?:boolean
  scope:ReactNode;stats:{label:string;value:number|string}[];context:ReactNode
  actions:ReactNode;settings:ReactNode;image:ReactNode;imageTools:ReactNode;editor:ReactNode
  pageActions:ReactNode;feedback:ReactNode;upload:ReactNode
}

export type PaperStageInfo={
  group:'blocked'|'pending'|'uploaded'|'excluded'
  label:string
  color:'orange'|'blue'|'green'|'default'
  actionHint:string
  detail?:string
  openPendingMatch?:boolean
}

export function formatScanTime(raw?:string){
  if(!raw)return ''
  const text=String(raw).trim()
  const match=text.match(/(\d{2}:\d{2}:\d{2})/)
  return match?match[1]:text.slice(-8)
}

export function describeScanPaper(paper:Paper,options:{online?:boolean;openRoster?:boolean}={}):PaperStageInfo{
  const sides=[paper.front,paper.back].filter((r):r is Row=>!!r)
  const activeSides=sides.filter(s=>s.status!=='excluded')
  const pageErrors=sides.map(s=>String(s.error||'').trim()).filter(Boolean)
  const batchFrozen=sides.some(s=>s.batch_status==='frozen')
  const batchError=sides.map(s=>String(s.batch_error||'').trim()).find(Boolean)||''
  const isOpen=options.openRoster??sides.some(s=>s.roster_mode==='open')
  const online=options.online!==false

  if(sides.some(s=>s.status==='blocked')||batchFrozen){
    const detail=pageErrors.join(' · ')||batchError||'请核对原图与考号'
    const serverRejected=detail.startsWith('同步被服务器拒绝')
    return {
      group:'blocked',
      label:'需人工核对',
      color:'orange',
      detail,
      actionHint:serverRejected?'核对考号或学生档案后可重传':'点击原图核对考号，或排除重扫',
    }
  }
  if(sides.length&&activeSides.length===0){
    return {group:'excluded',label:'已排除',color:'default',actionHint:'原图已保留，可整张重扫'}
  }
  if(paper.duplex&&(!paper.front||!paper.back)){
    return {
      group:'pending',
      label:paper.front?'待收背面':'待收正面',
      color:'orange',
      actionHint:'补扫缺失面或核对双面顺序',
    }
  }
  if(activeSides.some(s=>s.status==='pending'&&!s.recognized)){
    return {group:'pending',label:'正在识读',color:'blue',actionHint:'后台识读中，请稍候'}
  }
  if(!activeSides.length){
    return {group:'pending',label:'等待图像',color:'default',actionHint:'等待扫描仪返回图像'}
  }
  if(activeSides.every(s=>s.status==='uploaded'&&s.batch_status==='paired')){
    return {group:'uploaded',label:'服务端已确认',color:'green',actionHint:'已入库确认，无需操作'}
  }
  const front=paper.front
  const candidate=String(front?.candidate||'')
  const openPendingMatch=!!isOpen&&candidate.length>0&&!candidate.includes('?')&&front?.roster_matched===false
  if(activeSides.every(s=>s.status==='uploaded')){
    return {
      group:'pending',
      label:openPendingMatch?'已传待匹配确认':'已传待确认',
      color:'blue',
      actionHint:'等待服务端完成配页确认',
      openPendingMatch,
    }
  }
  if(openPendingMatch){
    return {
      group:'pending',
      label:'待上传匹配纳入',
      color:'blue',
      actionHint:online?'本地快照未收录，上传后由服务端按全校库匹配纳入':'离线暂待联网匹配，联网上传后自动收敛',
      openPendingMatch:true,
    }
  }
  return {
    group:'pending',
    label:'待上传',
    color:'blue',
    actionHint:online?'核对无误后点击上传':'已保存在本机，联网后上传',
  }
}

let thumbnailQueue=Promise.resolve()
function FacePreview({face,label,selected,onSelect}:{face?:Row;label:string;selected:boolean;onSelect:(row:Row)=>void}){
  const ref=useRef<HTMLButtonElement>(null)
  const [image,setImage]=useState('')
  useEffect(()=>{
    if(!face||!ref.current)return
    let live=true
    const observer=new IntersectionObserver(entries=>{
      if(!entries.some(entry=>entry.isIntersecting))return
      observer.disconnect()
      thumbnailQueue=thumbnailQueue.then(async()=>{
        if(!live)return
        const preview=await scannerCall<{url:string}>('preview',{batch_id:face.batch_id,page_id:face.id})
        if(live)setImage(preview.url)
      }).catch(()=>{})
    })
    observer.observe(ref.current)
    return ()=>{live=false;observer.disconnect()}
  },[face?.id,face?.batch_id])
  if(!face)return <div className="scan-face is-missing">{label}<small>尚未收到</small></div>
  return <button ref={ref} type="button" className={'scan-face '+(selected?'is-selected':'')} aria-pressed={selected} aria-label={'查看第 '+face.sheet_number+' 张'+label} onClick={()=>onSelect(face)}>
    {image&&<img src={image} alt=""/>}<span>{label}</span>
  </button>
}

export function ScanDesk(p:Props){
  const [search,setSearch]=useState(''),[status,setStatus]=useState('all'),[follow,setFollow]=useState(true),[zoom,setZoom]=useState(100)
  const select=useRef(p.onSelect);select.current=p.onSelect
  const last=useRef('')
  useEffect(()=>{
    const target=p.capturing&&follow?p.rows.at(-1):!p.selected?p.rows[0]:undefined
    if(target&&(!p.selected||target.id!==last.current)){last.current=target.id;select.current(target)}
  },[p.rows,p.capturing,follow,p.selected])
  useEffect(()=>{
    if(p.capturing&&follow&&p.total>p.page*50)p.onPage(Math.ceil(p.total/50))
  },[p.total,p.capturing,follow,p.page,p.onPage])

  const term=search.trim().toLocaleLowerCase()
  const items=p.papers.map(paper=>({
    paper,
    info:describeScanPaper(paper,{online:p.online,openRoster:p.openRoster}),
    time:formatScanTime(paper.front?.created_at||paper.back?.created_at),
  })).filter(({paper,info})=>{
    if(status!=='all'&&info.group!==status)return false
    if(!term)return true
    const sides=[paper.front,paper.back].filter((r):r is Row=>!!r)
    return [
      `第${paper.number}张`,
      paper.number,
      info.label,
      info.actionHint,
      info.detail,
      ...sides.flatMap(r=>[r.candidate,r.student_name,r.error,r.batch_error,r.side==='front'?'正面':'背面']),
    ].some(v=>String(v??'').toLocaleLowerCase().includes(term))
  })
  const rows=items.flatMap(({paper})=>[paper.front,paper.back].filter((r):r is Row=>!!r))
  const current=p.rows.findIndex(r=>r.id===p.selected?.id)
  function choose(row:Row){setFollow(false);last.current=row.id;p.onSelect(row)}
  const liveLabel=p.capturing?(p.total?'正在接收扫描图像':'等待扫描仪返回图像'):p.processing?'正在识别答卷 · 剩余 '+p.processingRemaining+' 面':p.syncing?'正在上传':p.needsReview?'需要核对':p.uploaded?'已扫答卷均已上传确认':p.total?'扫描完成，请核对并上传':'准备扫描'
  return <section className="scan-workspace">
    <div className="scan-workspace-header">
      <div className="scan-workspace-context">{p.context}<span className={'scan-live '+(p.capturing?'is-active':'')} title={liveLabel}>{liveLabel}</span></div>
      <div className="scan-stats" role="region" aria-label="本批统计">{p.stats.map(s=><div key={s.label} className="scan-stat-item"><span>{s.label}</span><strong>{s.value}</strong></div>)}</div>
    </div>
    <div className="scan-desk">
      <aside className="scan-paper-panel" aria-label="扫描纸张列表">
        <div className="scan-panel-heading"><h3>扫描记录</h3>{p.scope}</div>
        <div className="scan-paper-filters">
          <Input.Search value={search} allowClear placeholder="搜索张号、考号、姓名或状态" onChange={e=>setSearch(e.target.value)}/>
          <Select aria-label="纸张状态筛选" value={status} onChange={setStatus} options={[
            {value:'all',label:'全部状态'},
            {value:'blocked',label:'需人工核对'},
            {value:'pending',label:'待上传 / 待匹配'},
            {value:'uploaded',label:'服务端已确认'},
            {value:'excluded',label:'已排除'},
          ]}/>
          <Checkbox checked={follow} onChange={e=>setFollow(e.target.checked)}>跟随最新扫描</Checkbox>
        </div>
        <div className="scan-paper-list" role="list" onKeyDown={e=>{
          if(!['ArrowUp','ArrowDown'].includes(e.key))return
          e.preventDefault();const index=rows.findIndex(r=>r.id===p.selected?.id),next=rows[index+(e.key==='ArrowDown'?1:-1)];if(next)choose(next)
        }}>
          {items.length?items.map(({paper,info,time})=>{
            const isSelected=!!(p.selected&&(paper.front?.id===p.selected.id||paper.back?.id===p.selected.id))
            const candidate=paper.front?.candidate||''
            const studentName=paper.front?.student_name||''
            return <article role="listitem" key={paper.id} className={'scan-paper-pair'+(isSelected?' is-selected':'')+(info.group==='blocked'?' is-blocked':info.group==='uploaded'?' is-confirmed':'')}>
              <header>
                <div className="scan-paper-title"><strong>第 {paper.number} 张</strong>{time&&<time className="scan-paper-time">{time}</time>}</div>
                <Tag color={info.color} className="scan-paper-badge">{info.label}</Tag>
              </header>
              <div className="scan-paper-identity">
                <strong className="scan-paper-candidate">{candidate||'考号待识读'}</strong>
                {studentName?<span className="scan-paper-student">{studentName}</span>:info.openPendingMatch?<span className="scan-paper-open-tag">开放扫入</span>:null}
              </div>
              <div className="scan-paper-faces"><FacePreview key={paper.front?.id||'front'} label="正面" face={paper.front} selected={!!paper.front&&paper.front.id===p.selected?.id} onSelect={choose}/>{paper.duplex&&<FacePreview key={paper.back?.id||'back'} label="背面" face={paper.back} selected={!!paper.back&&paper.back.id===p.selected?.id} onSelect={choose}/>}</div>
              {info.detail&&<small className="scan-text-warning">{info.detail}</small>}
              <small className="scan-paper-hint">{info.actionHint}</small>
            </article>
          }):<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={search||status!=='all'?'本页没有匹配的纸张':'扫描后，纸张将逐张显示在这里'}/>}
        </div>
        <div className="scan-paper-footer"><span>共 {p.total} 张</span><Pagination simple={{readOnly:true}} current={p.page} pageSize={50} total={p.total} showSizeChanger={false} onChange={p.onPage}/></div>
      </aside>
      <section className="scan-image-panel" aria-label="答卷原图与核对">
        <div className="scan-image-toolbar"><div>{p.imageTools}</div><div className="scan-zoom"><Button type="text" icon={<ZoomOutOutlined/>} aria-label="缩小原图" disabled={!p.selected} onClick={()=>setZoom(n=>Math.max(50,n-25))}/><Button type="text" disabled={!p.selected} onClick={()=>setZoom(100)}>{zoom}%</Button><Button type="text" icon={<ZoomInOutlined/>} aria-label="放大原图" disabled={!p.selected} onClick={()=>setZoom(n=>Math.min(250,n+25))}/></div></div>
        <div className="scan-canvas"><div className="scan-image-content" style={{width:zoom+'%',height:zoom+'%'}}>{p.selected?p.image:<Empty description="选择左侧纸张，查看原图与识别结果"/>}</div></div>
        <div className="scan-editor">{p.editor}</div>
        <div className="scan-image-footer"><Button icon={<ArrowUpOutlined/>} disabled={current<=0} onClick={()=>choose(p.rows[current-1])}>上一面</Button><span>{p.selected?'第 '+(p.selected.sheet_number??p.selected.sequence)+' 张 · '+(p.selected.side==='front'?'正面':'背面'):'等待扫描'}</span><Button icon={<ArrowDownOutlined/>} disabled={current<0||current>=p.rows.length-1} onClick={()=>choose(p.rows[current+1])}>下一面</Button></div>
      </section>
      <aside className="scan-operations" aria-label="扫描及上传操作">
        <Tabs defaultActiveKey="operations" items={[
          {key:'operations',label:'扫描与上传',children:<div className="scan-operation-stack">
            <section className="scan-operation-card"><h3>放好答题卡后开始扫描</h3><div className="scan-operation-buttons">{p.actions}</div></section>
            <section className="scan-operation-card scan-upload-card"><h3>核对与上传</h3>{p.upload}</section>
            <section className="scan-operation-card"><h3>当前提示</h3><div role="status" aria-live="polite">{p.feedback}</div></section>
          </div>},
          {key:'page',label:'当前纸张',children:p.selected?<section className="scan-operation-card">{p.pageActions}</section>:<Empty description="选择一张纸后处理"/>}
        ]}/>
        <div className="scan-device-footer">{p.settings}</div>
      </aside>
    </div>
  </section>
}
