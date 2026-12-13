import { ExpandOutlined, CompressOutlined, ZoomInOutlined, ZoomOutOutlined } from '@ant-design/icons'
import { useEffect, useRef, useState } from 'react'
import { Alert, App, Modal, Space, Tag, Typography } from 'antd'
import { Button } from './Button'
import { requestBlob, type ImageBox, type PrintNote, type Region, type Template } from './api'
import { RichEditor } from './RichEditor'
import { choiceCenters, compactChoice } from './objectiveLayout'
import { SHEET_BODY_BOTTOM, forbiddenRegion, forbiddenConflict, subjectiveRegion, noteRegion, intersects, sheetBodyTop } from './sheetRegions'
import { promptForRegion, type TextTarget } from './sheetEditing'

export type { TextTarget } from './sheetEditing'
export type RegionUpdate={id:string;index:number;region:Region}
type GroupItem={qid:string;index:number;region:Region}
type Drag = { x:number;y:number;qid:string;index?:number;region?:Region;forbidden?:boolean;note?:boolean;resize?:boolean;marquee?:boolean;shift?:boolean;group?:GroupItem[];qImage?:{region:Region;box:ImageBox};bgImage?:{box:ImageBox} }
function defaultQuestionImageBox(r:Region,imageHeight?:number):ImageBox{
  const h=Math.max(8,Math.min(Math.max(8,r.height-12),imageHeight??25))
  const w=Math.max(8,r.width-6)
  return {x:3,y:Math.max(9,r.height-3-h),width:w,height:h}
}
const roundBox=(b:ImageBox):ImageBox=>({x:Math.round(b.x*100)/100,y:Math.round(b.y*100)/100,width:Math.round(b.width*100)/100,height:Math.round(b.height*100)/100})
export function Paper({value,page,selected,draw,answerMode=false,forbiddenMode=false,readOnly=false,noteMode=false,bgMode=false,selectedNote,editing,onEdit,onTextChange,onApplyMeta,onNoteSelect,onNoteRegion,onSelect,onRegion,onBatchRegions,onAnswer,onForbidden,onQuestionImageBox,onBackgroundBox}:{value:Template;page:number;selected?:string;draw:boolean;answerMode?:boolean;forbiddenMode?:boolean;readOnly?:boolean;noteMode?:boolean;bgMode?:boolean;selectedNote?:string;editing?:TextTarget|null;onEdit?:(target:TextTarget|null)=>void;onTextChange?:(target:TextTarget,html:string)=>void;onApplyMeta?:(target:TextTarget,meta:{lines?:number;points?:number})=>void;onNoteSelect?:(id:string)=>void;onNoteRegion?:(region:Region,id?:string)=>void;onSelect:(id:string,page?:number)=>void;onRegion:(id:string,region:Region,index?:number)=>void;onBatchRegions?:(updates:RegionUpdate[])=>void;onAnswer?:(id:string,letter:string)=>void;onForbidden?:(regions:Region[])=>void;onQuestionImageBox?:(id:string,box:ImageBox)=>void;onBackgroundBox?:(page:number,box:ImageBox)=>void}) {
  const width=value.paper==='A3'?420:210,height=297,svg=useRef<SVGSVGElement>(null),start=useRef<Drag|null>(null)
  const [toolsHost,setToolsHost]=useState<HTMLDivElement|null>(null)
  const [expandedToolsHost,setExpandedToolsHost]=useState<HTMLDivElement|null>(null)
  const [expandedEditor,setExpandedEditor]=useState(false)
  useEffect(()=>{if(!editing)setExpandedEditor(false)},[editing])
  const editQ=editing?.kind==='question'?value.questions.find(q=>q.id===editing.id):undefined
  const editNote=editing?.kind==='note'?value.print_notes?.find(n=>n.id===editing.id):undefined
  const editRegion=editNote??editQ?.regions[editing?.index??0]
  const prompt=editQ&&editing?promptForRegion(editQ,editing.index):undefined
  const promptLabel=prompt?.print_label??editQ?.print_label??`第 ${editRegion?.part_number??editQ?.number} 题`
  const inset=editNote?0:3
  const editorBox=editing&&editRegion?.page===page&&!readOnly?{
    x:editRegion.x+inset,y:editRegion.y+(editNote?0:9),w:editRegion.width-2*inset,
    h:Math.max(3,editRegion.height-(editNote?0:12)-(prompt?.image_asset_id?Math.min(editRegion.height-12,prompt.image_height??25):0)),
  }:null
  function editAt(e:React.MouseEvent){
    if(readOnly||forbiddenMode||!onEdit)return
    const box=svg.current!.getBoundingClientRect()
    const x=(e.clientX-box.left)*width/box.width,y=(e.clientY-box.top)*height/box.height
    const hit=(r:Region)=>r.page===page&&x>=r.x&&x<=r.x+r.width&&y>=r.y&&y<=r.y+r.height
    const n=value.print_notes?.find(hit)
    if(n){onNoteSelect?.(n.id);onEdit?.({kind:'note',id:n.id,index:0});return}
    for(const q of value.questions){
      if(q.type!=='subjective')continue
      const index=q.regions.findIndex(hit)
      if(index>=0){onSelect(q.id);onEdit?.({kind:'question',id:q.id,index});return}
    }
  }
  const [zoom,setZoom]=useState<number|null>(null), scroll=useRef<HTMLDivElement>(null)
  const [fit,setFit]=useState(100)
  useEffect(()=>{
    const box=scroll.current
    if(!box)return
    function measure(){
      if(!box)return
      const css=getComputedStyle(box), w=box.clientWidth-parseFloat(css.paddingLeft)-parseFloat(css.paddingRight)
      const viewHeight=window.visualViewport?.height??window.innerHeight
      const top=Math.max(0,box.getBoundingClientRect().top)
      const remaining=top>=viewHeight?viewHeight*.65:viewHeight-top-48
      const available=Math.max(1,Math.min(window.innerHeight*.68,remaining)-parseFloat(css.paddingTop)-parseFloat(css.paddingBottom))
      if(w>0)setFit(Math.max(1,Math.min(100,Math.floor(available*width/(height*w)*100))))
    }
    const observer=new ResizeObserver(measure)
    observer.observe(box);if(box.parentElement)observer.observe(box.parentElement)
    measure();window.addEventListener('resize',measure);window.addEventListener('scroll',measure,true)
    window.visualViewport?.addEventListener('resize',measure)
    return ()=>{observer.disconnect();window.removeEventListener('resize',measure);window.removeEventListener('scroll',measure,true);window.visualViewport?.removeEventListener('resize',measure)}
  },[width,height])
  const scale=zoom??fit
  const [selectedForbidden,setSelectedForbidden]=useState<number|null>(null),{message}=App.useApp()
  const [multiIds,setMultiIds]=useState<string[]>([])
  const [groupOffset,setGroupOffset]=useState<{dx:number;dy:number}|null>(null)
  const [draft,setDraft]=useState<Region|null>(null),[preview,setPreview]=useState<{url:string;paper:string;page:number;key:string}|null>(null),[error,setError]=useState(''),[retry,setRetry]=useState(0)
  const previewCache=useRef<Map<string,string>>(new Map())
  const payload=JSON.stringify({...value,questions:value.questions.map(q=>({...q,answer:[]}))}),key=`${page}:${payload}`
  useEffect(()=>{
    const cached=previewCache.current.get(key)
    if(cached){
      previewCache.current.delete(key)
      previewCache.current.set(key,cached)
      setError('')
      setPreview({url:cached,paper:value.paper,page,key})
      return
    }
    const abort=new AbortController();let cancelled=false
    setError('')
    const delay=preview&&preview.paper===value.paper&&preview.page===page?220:30
    const timer=setTimeout(async()=>{
      try{
        const blob=await requestBlob(`/templates/preview?page=${page}`,{method:'POST',body:payload,signal:abort.signal})
        if(cancelled)return
        const url=URL.createObjectURL(blob)
        const map=previewCache.current
        map.set(key,url)
        while(map.size>20){
          const oldest=map.keys().next().value
          if(!oldest)break
          const oldUrl=map.get(oldest)
          map.delete(oldest)
          if(oldUrl&&oldUrl!==url)URL.revokeObjectURL(oldUrl)
        }
        setPreview({url,paper:value.paper,page,key})
      }catch(e){if(!cancelled)setError((e as Error).message)}
    },delay)
    return()=>{cancelled=true;clearTimeout(timer);abort.abort()}
  },[payload,page,key,retry,value.paper])
  useEffect(()=>()=>{for(const url of previewCache.current.values())URL.revokeObjectURL(url);previewCache.current.clear()},[])
  useEffect(()=>{start.current=null;setDraft(null);setGroupOffset(null);setMultiIds([]);setSelectedForbidden(null)},[page,value.id,forbiddenMode,noteMode,draw,answerMode,readOnly])
  useEffect(()=>{if(answerMode&&selected)svg.current?.querySelector(`[data-question-id="${selected}"]`)?.scrollIntoView({block:'nearest',inline:'nearest'})},[selected,page,answerMode])
  const objective=value.questions.filter(q=>q.type!=='subjective').sort((a,b)=>a.number-b.number)
  function answerKey(event:React.KeyboardEvent){
    if(!answerMode||readOnly||event.ctrlKey||event.metaKey||event.altKey)return
    const index=Math.max(0,objective.findIndex(q=>q.id===selected)),q=objective[index];if(!q)return
    const letter=/^[1-7]$/.test(event.key)?'ABCDEFG'[Number(event.key)-1]:/^[a-g]$/i.test(event.key)?event.key.toUpperCase():''
    if(letter&&'ABCDEFG'.slice(0,q.options).includes(letter)){event.preventDefault();onAnswer?.(q.id,letter)}
    else if(['Enter','8','ArrowRight','ArrowLeft'].includes(event.key)||(event.key==='6'&&q.options<=5)){event.preventDefault();const next=objective[Math.max(0,Math.min(objective.length-1,index+(event.key==='ArrowLeft'?-1:1)))];onSelect(next.id,next.regions[0]?.page)}
  }
  const visible=preview?.paper===value.paper&&preview.page===page?preview:null,pending=preview?.key!==key
  function minimumY(x:number){const panels=value.paper==='A3'?(value.sheet_columns||2):1,panelWidth=(width-24-(panels-1)*8)/panels;return sheetBodyTop(value,page,x<12+panelWidth?0:1)}
  function point(event:React.PointerEvent){const rect=svg.current!.getBoundingClientRect(),x=Math.max(0,Math.min(width,(event.clientX-rect.left)/rect.width*width));return{x,y:Math.max(0,Math.min(height,(event.clientY-rect.top)/rect.height*height))}}
  function computeImageBox(p:{x:number;y:number},s:Drag,maxW:number,maxH:number,base:ImageBox):ImageBox{
    if(s.resize){
      const w=Math.max(8,Math.min(maxW-base.x,base.width+(p.x-s.x)))
      const h=Math.max(8,Math.min(maxH-base.y,base.height+(p.y-s.y)))
      return {x:base.x,y:base.y,width:w,height:h}
    }
    const nx=Math.max(0,Math.min(maxW-base.width,base.x+(p.x-s.x)))
    const ny=Math.max(0,Math.min(maxH-base.height,base.y+(p.y-s.y)))
    return {x:nx,y:ny,width:base.width,height:base.height}
  }
  function regionAt(p:{x:number;y:number},s:Drag):Region{
    if(s.bgImage){const b=computeImageBox(p,s,width,height,s.bgImage.box);return {page,x:b.x,y:b.y,width:b.width,height:b.height}}
    if(s.qImage){const r=s.qImage.region,b=computeImageBox(p,s,r.width,r.height,s.qImage.box);return {page,x:r.x+b.x,y:r.y+b.y,width:b.width,height:b.height}}
    if(s.note)return noteRegion(value,page,s,p,s.region,s.resize);if(!s.forbidden&&value.questions.find(q=>q.id===s.qid)?.type==='subjective')return subjectiveRegion(value,page,s,p,s.region,s.resize);if(s.forbidden)return forbiddenRegion(value,page,s,p,s.region,s.resize);const bottom=value.print_style==='standard-v2'?SHEET_BODY_BOTTOM:height-8,x=s.region?Math.max(0,Math.min(width-8-s.region.width,s.region.x+p.x-s.x)):Math.min(s.x,p.x);return s.region?{...s.region,x,y:Math.max(minimumY(x),Math.min(bottom-s.region.height,s.region.y+p.y-s.y))}:{page,x,y:Math.max(minimumY(x),Math.min(s.y,p.y)),width:Math.abs(s.x-p.x),height:Math.abs(Math.min(s.y,bottom)-Math.min(p.y,bottom))}
  }
  function clampGroupDelta(items:GroupItem[],dx:number,dy:number){
    const bottom=value.print_style==='standard-v2'?SHEET_BODY_BOTTOM:height-8
    let minDx=-Infinity,maxDx=Infinity,minDy=-Infinity,maxDy=Infinity
    for(const {region:r} of items){
      minDx=Math.max(minDx,-r.x)
      maxDx=Math.min(maxDx,width-8-r.x-r.width)
      minDy=Math.max(minDy,8-r.y)
      maxDy=Math.min(maxDy,bottom-r.y-r.height)
    }
    return {dx:Math.max(minDx,Math.min(maxDx,dx)),dy:Math.max(minDy,Math.min(maxDy,dy))}
  }
  function finish(event:React.PointerEvent){
    const s=start.current
    start.current=null
    setDraft(null)
    setGroupOffset(null)
    if(!s||readOnly)return
    const p=point(event)
    if(s.marquee){
      const box:Region={page,x:Math.min(s.x,p.x),y:Math.min(s.y,p.y),width:Math.abs(p.x-s.x),height:Math.abs(p.y-s.y)}
      if(box.width<1&&box.height<1){
        if(!s.shift)setMultiIds([])
        return
      }
      const hits=value.questions.filter(q=>q.regions.some(r=>r.page===page&&intersects(r,box))).map(q=>q.id)
      const next=s.shift?[...new Set([...multiIds,...hits])]:hits
      setMultiIds(next)
      if(hits.length)onSelect(hits[0])
      return
    }
    if(s.group){
      if(Math.abs(p.x-s.x)+Math.abs(p.y-s.y)<.5)return
      const {dx,dy}=clampGroupDelta(s.group,p.x-s.x,p.y-s.y)
      const movedSet=new Set(s.group.map(item=>`${item.qid}:${item.index}`))
      const updates:RegionUpdate[]=s.group.map(item=>({
        id:item.qid,
        index:item.index,
        region:{
          ...item.region,
          x:Math.round((item.region.x+dx)*1000)/1000,
          y:Math.round((item.region.y+dy)*1000)/1000,
        },
      }))
      const occupied=[...(value.forbidden_regions||[]),...(value.print_notes||[]),...value.questions.flatMap(q=>q.regions.filter((_,i)=>!movedSet.has(`${q.id}:${i}`)))]
      if(updates.some(u=>occupied.some(r=>intersects(r,u.region)))){
        message.warning('整体移动后与其它区域重叠，请重新调整位置')
        return
      }
      if(onBatchRegions)onBatchRegions(updates)
      else for(const u of updates)onRegion(u.id,u.region,u.index)
      return
    }
    if((s.region||s.qImage||s.bgImage) && Math.abs(p.x-s.x)+Math.abs(p.y-s.y)<.5)return
    if(s.bgImage){
      const b=roundBox(computeImageBox(p,s,width,height,s.bgImage.box))
      onBackgroundBox?.(page,b)
      return
    }
    if(s.qImage){
      const r=s.qImage.region
      const b=roundBox(computeImageBox(p,s,r.width,r.height,s.qImage.box))
      onQuestionImageBox?.(s.qid,b)
      return
    }
    const next=regionAt(p,s)
    if(s.note){
      const protectedRegions=[...value.questions.filter(q=>q.type!=='subjective').flatMap(q=>q.regions),...(value.forbidden_regions||[])]
      if(protectedRegions.some(r=>intersects(r,next)))message.warning('文字位置与选择题或禁答区重叠')
      else onNoteRegion?.(next,s.region?s.qid:undefined)
    }else if(s.forbidden){
      const error=forbiddenConflict(value,next,s.index)
      if(error){message.warning(error);return}
      const areas=[...(value.forbidden_regions||[])]
      if(s.index===undefined){areas.push(next);setSelectedForbidden(areas.length-1)}else areas[s.index]=next
      onForbidden?.(areas)
    }else if(next.width>2&&next.height>2){
      const rounded=Object.fromEntries(Object.entries(next).map(([k,v])=>[k,Math.round(v*1000)/1000])) as Region
      const reflow=value.auto_subjective_layout&&value.questions.find(q=>q.id===s.qid)?.type==='subjective'
      const occupied=value.questions.filter(q=>!reflow||q.type!=='subjective').flatMap(q=>q.regions.filter((_,i)=>q.id!==s.qid||i!==s.index))
      occupied.push(...(value.forbidden_regions||[]))
      occupied.push(...(value.print_notes||[]))
      if(!reflow&&occupied.some(r=>intersects(r,rounded)))message.warning('答题区域重叠，请重新选取')
      else onRegion(s.qid,rounded,s.index)
    }
  }
  function dragNote(e:React.PointerEvent,note:PrintNote,resize=false){
    e.stopPropagation()
    onNoteSelect?.(note.id)
    if(readOnly)return
    if(editorBox){onEdit?.(null);return}
    start.current={...point(e),qid:note.id,note:true,region:note,resize}
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const editorTextStyle={fontFamily:'OMP Sans',fontSize:(value.font_size??9)+'pt',lineHeight:(value.leading??13)+'pt'}
  const activeHtml=editNote?.html??prompt?.content_html??''
  const editorMetaHandler=editing&&onApplyMeta&&editing.kind==='question'?((meta:{lines?:number;points?:number})=>onApplyMeta(editing,meta)):undefined
  return <Space direction="vertical" style={{width:'100%'}}>
    <Space size={8} wrap><Button size="small" icon={<ZoomOutOutlined />} disabled={scale<=10} onClick={()=>setZoom(Math.max(10,scale-10))}>缩小</Button><Button size="small" type={zoom===null?'primary':'default'} onClick={()=>setZoom(null)}>适合屏幕</Button><Button size="small" title="恢复 100%" onClick={()=>setZoom(100)}>{scale}%</Button><Button size="small" icon={<ZoomInOutlined />} disabled={scale>=300} onClick={()=>setZoom(Math.min(300,scale+10))}>放大</Button>{multiIds.length>1&&<><Tag color="blue" style={{marginInlineEnd:0}}>已框选 {multiIds.length} 题（拖动任意选中题可整体移动）</Tag><Button size="small" type="text" onClick={()=>setMultiIds([])}>取消多选</Button></>}</Space>
    {editorBox&&<div className="paper-edit-bar">
      <div className="paper-edit-bar-head">
        <div className="paper-edit-bar-title">
          <strong>{editNote?'版面文字':`${promptLabel}题干`}</strong>
          <span className="paper-edit-meta">宽 {Math.round(editorBox.w*10)/10} mm · 可用高 {Math.round(editorBox.h*10)/10} mm</span>
        </div>
        <Space size={6}>
          <Button size="small" icon={expandedEditor?<CompressOutlined/>:<ExpandOutlined/>} onClick={()=>setExpandedEditor(v=>!v)}>
            {expandedEditor?'回到画布':'放大编辑'}
          </Button>
          <Button size="small" type="primary" onClick={()=>{setExpandedEditor(false);onEdit?.(null)}}>完成</Button>
        </Space>
      </div>
      {!expandedEditor&&<div ref={setToolsHost}/>}
    </div>}
    {forbiddenMode&&<Space wrap><Typography.Text type="secondary">拖动空白处添加禁答区；拖动区域移动，拖动右下角调整大小。</Typography.Text><Button size="small" danger disabled={readOnly||selectedForbidden===null} onClick={()=>{onForbidden?.((value.forbidden_regions||[]).filter((_,i)=>i!==selectedForbidden));setSelectedForbidden(null)}}>删除选中禁答区</Button></Space>}
    {error?<Alert type="warning" showIcon message="打印预览尚未更新" description={error} action={<Button size="small" onClick={()=>setRetry(v=>v+1)}>重试</Button>}/>:<Typography.Text type="secondary" role="status">{pending?'正在更新打印预览…':'预览已更新'}{pending&&visible?'，下方暂显示上次生成的打印稿。':''}{value.status!=='published'&&value.status!=='superseded'?' · 草稿预览，发布后可导出打印稿。':''}</Typography.Text>}
    <div ref={scroll} className="paper-scroll"><svg ref={svg} tabIndex={answerMode?0:undefined} onDoubleClick={editAt} onKeyDown={e=>{if(!editorBox)answerKey(e)}} style={{width:`${scale}%`,minWidth:0,marginInline:'auto'}} className={`paper-svg ${draw||forbiddenMode||noteMode?'drawing':''}`} viewBox={`0 0 ${width} ${height}`} aria-label={answerMode?'点击选项或使用数字键设置标准答案':'题卡打印预览与答题区域编辑'} onPointerDown={e=>{if(editorBox){return}if(answerMode){e.currentTarget.focus();return}if(readOnly)return;if(!noteMode&&!forbiddenMode&&!draw){start.current={...point(e),qid:'',marquee:true,shift:e.shiftKey};setDraft(null);setGroupOffset(null);e.currentTarget.setPointerCapture(e.pointerId);return}if(!noteMode&&!forbiddenMode&&(!draw||!selected))return;start.current={...point(e),qid:selected||'',forbidden:forbiddenMode,note:noteMode};setDraft(null);e.currentTarget.setPointerCapture(e.pointerId)}} onPointerMove={e=>{const s=start.current;if(!s)return;const p=point(e);if(s.marquee){setDraft({page,x:Math.min(s.x,p.x),y:Math.min(s.y,p.y),width:Math.abs(p.x-s.x),height:Math.abs(p.y-s.y)});return}if(s.group){setGroupOffset(clampGroupDelta(s.group,p.x-s.x,p.y-s.y));return}setDraft(regionAt(p,s))}} onPointerUp={finish} onPointerCancel={()=>{start.current=null;setDraft(null);setGroupOffset(null)}}>
      <rect width={width} height={height} fill="white"/>
      {visible&&<image href={visible.url} x={0} y={0} width={width} height={height} preserveAspectRatio="none" pointerEvents="none"/>}
      {bgMode&&!readOnly&&!forbiddenMode&&!noteMode&&!editorBox&&value.background_assets?.[String(page)]&&(()=>{
        const box=value.background_boxes?.[String(page)]||{x:0,y:0,width,height}
        return <g>
          <rect x={box.x} y={box.y} width={box.width} height={box.height} fill="#0866ff0d" stroke="#0866ff" strokeWidth={.5} strokeDasharray="3 1.5" style={{cursor:'move'}} onPointerDown={e=>{e.stopPropagation();start.current={...point(e),qid:'',bgImage:{box}};svg.current!.setPointerCapture(e.pointerId)}}><title>拖动移动底图位置</title></rect>
          <rect aria-label="缩放当前面底图" x={box.x+box.width-3} y={box.y+box.height-3} width={6} height={6} rx={.8} fill="#0866ff" style={{cursor:'nwse-resize'}} onPointerDown={e=>{e.stopPropagation();start.current={...point(e),qid:'',bgImage:{box},resize:true};svg.current!.setPointerCapture(e.pointerId)}}><title>拖动右下角自由缩放底图</title></rect>
        </g>
      })()}
      {value.questions.flatMap(q=>q.regions.map((r,index)=>r.page!==page?null:<g key={`${q.id}-${index}`} pointerEvents={forbiddenMode||noteMode||draw&&!readOnly?'none':undefined}>
        <rect data-question-id={q.id} x={r.x} y={r.y} width={r.width} height={r.height} fill={multiIds.includes(q.id)?'#0866ff1c':selected===q.id?'#0866ff12':'transparent'} stroke={multiIds.includes(q.id)||selected===q.id?'#0866ff':'transparent'} strokeWidth={multiIds.includes(q.id)?.55:.4} style={!readOnly&&!draw&&!answerMode&&!editorBox?{cursor:'move'}:undefined} onPointerDown={e=>{e.stopPropagation();svg.current?.focus();if(!editorBox&&!readOnly&&!draw&&!answerMode){if(e.shiftKey){setMultiIds(prev=>{const base=prev.length?prev:(selected?[selected]:[]);return base.includes(q.id)?base.filter(id=>id!==q.id):[...base,q.id]});onSelect(q.id);return}if(multiIds.length>1&&multiIds.includes(q.id)){const items:GroupItem[]=value.questions.filter(item=>multiIds.includes(item.id)).flatMap(item=>item.regions.map((reg,idx)=>reg.page===page?{qid:item.id,index:idx,region:reg}:null).filter((x):x is GroupItem=>!!x));start.current={...point(e),qid:q.id,group:items};setGroupOffset({dx:0,dy:0});svg.current!.setPointerCapture(e.pointerId);return}setMultiIds([]);onSelect(q.id);start.current={...point(e),qid:q.id,index,region:r};svg.current!.setPointerCapture(e.pointerId);return}onSelect(q.id)}}><title>第{q.number}题 · 区域{index+1}</title></rect>
        {selected===q.id&&q.type==='subjective'&&!readOnly&&!draw&&!answerMode&&!editorBox&&<rect aria-label={`调整第${q.number}题区域高度`} x={r.x+r.width/2-8} y={r.y+r.height-1.5} width={16} height={3} rx={1} fill="#0866ff" style={{cursor:'ns-resize'}} onPointerDown={event=>{event.stopPropagation();start.current={...point(event),qid:q.id,index,region:r,resize:true};svg.current!.setPointerCapture(event.pointerId)}}><title>上下拖动调整题区高度</title></rect>}
        {selected===q.id&&q.type==='subjective'&&q.image_asset_id&&!readOnly&&!draw&&!answerMode&&!editorBox&&(()=>{
          const box=q.image_box||defaultQuestionImageBox(r,q.image_height)
          return <>
            <rect aria-label={`移动第${q.number}题插图`} x={r.x+box.x} y={r.y+box.y} width={box.width} height={box.height} fill="#722ed112" stroke="#722ed1" strokeWidth={.45} strokeDasharray="2 1" style={{cursor:'move'}} onPointerDown={event=>{event.stopPropagation();start.current={...point(event),qid:q.id,index,qImage:{region:r,box}};svg.current!.setPointerCapture(event.pointerId)}}><title>拖动移动插图位置</title></rect>
            <rect aria-label={`缩放第${q.number}题插图`} x={r.x+box.x+box.width-2.5} y={r.y+box.y+box.height-2.5} width={5} height={5} rx={.6} fill="#722ed1" style={{cursor:'nwse-resize'}} onPointerDown={event=>{event.stopPropagation();start.current={...point(event),qid:q.id,index,qImage:{region:r,box},resize:true};svg.current!.setPointerCapture(event.pointerId)}}><title>拖动右下角自由缩放插图</title></rect>
          </>
        })()}
        {answerMode&&q.type!=='subjective'&&choiceCenters(q,r).map(({letter,x,y})=><rect key={letter} role="button" aria-label={`第${q.number}题选项${letter}`} aria-pressed={q.answer.includes(letter)} x={x-(q.choice_style==='bracket'?4:2)} y={y-1.5} width={q.choice_style==='bracket'?8:compactChoice.width} height={3} rx={.4} fill={q.answer.includes(letter)?'#0866ff35':'transparent'} stroke={q.answer.includes(letter)?'#0866ff':'transparent'} strokeWidth={.3} style={{cursor:readOnly?'default':'pointer'}} onPointerDown={e=>{e.stopPropagation();svg.current?.focus()}} onClick={()=>{if(!readOnly)onAnswer?.(q.id,letter)}}><title>第{q.number}题 · {letter}</title></rect>)}
      </g>))}
      {noteMode&&<>
        <defs><pattern id="note-grid" width={2} height={2} patternUnits="userSpaceOnUse"><circle cx={0.2} cy={0.2} r={0.17} fill="#8594aa"/></pattern></defs>
        <rect width={width} height={height} fill="url(#note-grid)" pointerEvents="none"/>
        {(value.print_notes||[]).filter(note=>note.page===page).map(note=><g key={note.id}>
          <rect x={note.x} y={note.y} width={note.width} height={note.height} fill="transparent" stroke={selectedNote===note.id?'#0866ff':'#789'} strokeWidth={.35} strokeDasharray="1 1" style={{cursor:'move'}} onPointerDown={e=>dragNote(e,note)}><title>移动版面文字</title></rect>
          {selectedNote===note.id&&!readOnly&&<rect aria-label="调整文字框大小" x={note.x+note.width-1.5} y={note.y+note.height-1.5} width={3} height={3} fill="#0866ff" style={{cursor:'nwse-resize'}} onPointerDown={e=>dragNote(e,note,true)}><title>调整文字框大小</title></rect>}
        </g>)}
      </>}
      {forbiddenMode&&(value.forbidden_regions||[]).map((r,index)=>r.page!==page?null:<g key={`forbidden-${index}`}>
        <rect x={r.x} y={r.y} width={r.width} height={r.height} fill="#0866ff10" stroke={selectedForbidden===index?'#0866ff':'#888'} strokeWidth={.4} style={{cursor:readOnly?'default':'move'}} onPointerDown={e=>{e.stopPropagation();setSelectedForbidden(index);if(readOnly)return;start.current={...point(e),qid:'',forbidden:true,index,region:r};svg.current!.setPointerCapture(e.pointerId)}}><title>禁答区 {index+1}</title></rect>
        {selectedForbidden===index&&!readOnly&&<rect x={r.x+r.width-2} y={r.y+r.height-2} width={4} height={4} fill="#0866ff" style={{cursor:'nwse-resize'}} onPointerDown={e=>{e.stopPropagation();start.current={...point(e),qid:'',forbidden:true,index,region:r,resize:true};svg.current!.setPointerCapture(e.pointerId)}}><title>调整禁答区大小</title></rect>}
      </g>)}
      {editorBox&&editing&&!expandedEditor&&<foreignObject key={editing.kind+editing.id+editing.index} x={editorBox.x} y={editorBox.y} width={editorBox.w} height={editorBox.h}
        onPointerDown={e=>e.stopPropagation()} onDoubleClick={e=>e.stopPropagation()} onKeyDown={e=>{e.stopPropagation()}}>
        <div className="paper-text-editor" style={{width:editorBox.w*96/25.4,height:editorBox.h*96/25.4,transform:'scale('+25.4/96+')'}}>
          <RichEditor textStyle={editorTextStyle} availableWidthMm={editorBox.w} availableHeightMm={editorBox.h} autoFocus toolbarHost={toolsHost} value={activeHtml} onChange={html=>onTextChange?.(editing,html)} onApplyMeta={editorMetaHandler} onRequestClose={()=>onEdit?.(null)}/>
        </div>
      </foreignObject>}
      {groupOffset&&start.current?.group&&start.current.group.map(item=><rect key={`ghost-${item.qid}-${item.index}`} x={item.region.x+groupOffset.dx} y={item.region.y+groupOffset.dy} width={item.region.width} height={item.region.height} stroke="#0866ff" fill="#0866ff24" strokeDasharray="2 1" strokeWidth={.6} pointerEvents="none"/>)}
      {draft&&<rect x={draft.x} y={draft.y} width={draft.width} height={draft.height} stroke="#0866ff" fill="#0866ff20" strokeDasharray="2 1" strokeWidth={.6} pointerEvents="none"/>}
    </svg></div>
    {editorBox&&editing&&expandedEditor&&<Modal
      open
      title={editNote?'放大编辑版面文字':`放大编辑 · ${promptLabel}题干`}
      width={Math.min(960,Math.max(680,Math.round(editorBox.w*96/25.4+120)))}
      onCancel={()=>setExpandedEditor(false)}
      footer={<Space><Button onClick={()=>setExpandedEditor(false)}>回到画布继续</Button><Button type="primary" onClick={()=>{setExpandedEditor(false);onEdit?.(null)}}>完成编辑</Button></Space>}
      destroyOnClose
    >
      <div className="paper-expanded-wrap">
        <div className="paper-expanded-toolbar" ref={setExpandedToolsHost}/>
        <div className="paper-expanded-stage">
          <div className="paper-expanded-sheet" style={{width:Math.round(editorBox.w*96/25.4+28),maxWidth:'100%'}}>
            <div className="paper-expanded-ruler">
              <span>打印宽度参考：{Math.round(editorBox.w*10)/10} mm（1:1 真实字号与换行比例）</span>
              <span>可用高度：{Math.round(editorBox.h*10)/10} mm{value.auto_subjective_layout&&editing.kind==='question'?'（已开启自动顺排）':''}</span>
            </div>
            <RichEditor
              key={`expanded-${editing.kind}-${editing.id}-${editing.index}`}
              textStyle={editorTextStyle}
              availableWidthMm={editorBox.w}
              availableHeightMm={editorBox.h}
              autoFocus
              toolbarHost={expandedToolsHost}
              value={activeHtml}
              onChange={html=>onTextChange?.(editing,html)}
              onApplyMeta={editorMetaHandler}
              onRequestClose={()=>setExpandedEditor(false)}
            />
          </div>
        </div>
      </div>
    </Modal>}
  </Space>
}
