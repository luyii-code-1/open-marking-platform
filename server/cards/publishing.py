from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response

from .. import paper
from ..db import connect, find, put
from ..dependencies import admin, require
from ..identifiers import prepare_questions
from ..lifecycle import RESULTS_REVIEW_GUIDE
from ..template_snapshots import create_snapshot


router = APIRouter()


@router.put('/templates/{identifier}')
def edit_template(identifier:str,body:dict,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        old=require(db,identifier,'templates')
        if old.get('statistics_sheet') or body.get('statistics_sheet'):raise HTTPException(422,'请在统计项目中设计题卡')
        if old['status'] in ('published','superseded'): raise HTTPException(409,'已发布版式不能直接编辑，请先新建分支修改')
        if body.get('draft_version',0)!=old.get('draft_version',0):raise HTTPException(409,'草稿已更新，请重新载入后编辑')
        merged={**old,**body}
        body={**merged,'id':identifier,'group_id':old['group_id'],'status':'draft','revision':old['revision'],'layout_version':3 if 'external_sheet' in merged else 4,'draft_version':old.get('draft_version',0)+1}
        body['external_trials']=old.get('external_trials',{}) if 'external_sheet' in body else None
        if body['external_trials'] is None:body.pop('external_trials')
        body.pop('draft_request_id',None);body.pop('draft_signature',None)
        body.setdefault('notice_template','standard-v1')
        from ..sheet_style import defaults
        from ..richtext import sanitize_template_html
        defaults(body)
        prepare_questions(body)
        sanitize_template_html(body)
        from ..statistics_projects import set_template_mode
        group=require(db,old['group_id'],'groups')
        set_template_mode(db,group,body,previous=old)
        saved = put(db,'templates',body,current['id'])
        create_snapshot(db,scope='template',target_id=identifier,group_id=old['group_id'],definition=saved,trigger='save',actor=current,dedupe=True)
        return saved


@router.post('/templates/{identifier}/publish')
def publish(identifier:str,body:dict|None=None,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        template=require(db,identifier,'templates')
        group=require(db,template['group_id'],'groups')
        if body is not None and 'draft_version' in body:
            expected=body['draft_version']
            if type(expected) is not int or expected<0:raise HTTPException(422,'草稿版本无效')
            if expected!=template.get('draft_version',0):raise HTTPException(409,'草稿已更新，请核对最新内容后再发布')
        if template['status']!='published':
            if group.get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE + '也可以选择其他题卡。')
            if template['status']!='draft':raise HTTPException(409,'请选择草稿发布')
            if group.get('template_id')!=(body or {}).get('replace_id'):
                raise HTTPException(409,'当前正式版本已变化，请重新载入后确认替换')
            from ..templates import require_replaceable
            require_replaceable(db,group['id'])
        from ..template_checks import issues,asset_ids
        if template['status']=='draft' and not group.get('statistics_group'):
            from ..statistics_projects import set_template_mode
            set_template_mode(db,group,template)
        errors=issues(template,complete=True,require_answers=False)
        if errors:raise HTTPException(422,'；'.join(errors))
        if template['status']!='published' and template.get('external_sheet'):
            from ..compatible_templates import trials_current
            if not trials_current(template):raise HTTPException(422,'请对当前标定配置逐面试扫并核对识读结果')
        try:assets=asset_ids(template)
        except (ValueError,KeyError,TypeError) as error:raise HTTPException(422,str(error))
        from ..asset_access import authorized_assets
        authorized_assets(db, assets, current, for_template=True)
        if template['status']!='published':
            versions=find(db,'templates',group_id=group['id'])
            if group.get('template_id'):
                previous=require(db,group['template_id'],'templates')
                put(db,'templates',{**previous,'status':'superseded'},current['id'])
            template.update(status='published',revision=max((v.get('revision',0) for v in versions),default=0)+1)
            put(db,'templates',template,current['id'])
            group=require(db,template['group_id'],'groups')
            group['template_id']=identifier
            if group.get('statistics_group'):
                group.update(statistics_external_draft_id=None,statistics_draft=None)
            put(db,'groups',group,current['id'])
            create_snapshot(
                db,
                scope='template',
                target_id=identifier,
                group_id=group['id'],
                definition=template,
                trigger='publish',
                label=f"第 {template['revision']} 版正式发布",
                actor=current,
                dedupe=True,
            )
        return template


@router.get('/templates/{identifier}/pdf')
def print_template(identifier:str,inline:bool=False,current=Depends(admin)):
    with connect() as db:
        template=require(db,identifier,'templates')
        if not inline and (current.get('role') != 'admin' or template['status'] != 'published'):
            raise HTTPException(403,'仅管理员可导出已发布的正式题卡；其他状态请使用链接预览，并建议通知管理员操作以避免版本误差')
        if template['status']=='draft':
            from ..template_checks import issues
            from ..templates import check_assets
            if not paper.manual_binding(template):raise HTTPException(409,'请在制卡页保存当前版式后预览')
            errors=issues(template,complete=True,require_answers=False)
            if errors:raise HTTPException(422,'；'.join(errors))
            check_assets(template,current)
        elif template['status'] not in ('published','superseded'):
            raise HTTPException(409,'当前版式无法导出')
        from ..template_version_settings import finalize_export_stamp_for_pdf, prepare_export_stamp_for_pdf
        if template['status'] == 'published':
            status_label = f"正式版 R{template.get('revision') or 1}"
        elif template['status'] == 'superseded':
            status_label = f"历史版 R{template.get('revision') or 0}"
        else:
            status_label = '草稿(未发布)'
        stamp_text, prepared = prepare_export_stamp_for_pdf(
            db,
            scope='template',
            target_id=template['id'],
            group_id=template.get('group_id'),
            definition=template,
            status_label=status_label,
            actor=current,
        )
    stamp_info = prepared['stamp']
    from ..template_pdf import pdf as local_pdf
    try:
        content=local_pdf(template, export_stamp={'text': stamp_text, 'code': stamp_info['code']} if stamp_text else None)
    except ValueError as error:raise HTTPException(422,str(error))
    if not prepared.get('reused') and prepared.get('record_snapshot'):
        with connect() as db:
            db.execute('BEGIN IMMEDIATE')
            final_stamp_text, stamp_info, needs_rerender = finalize_export_stamp_for_pdf(db, prepared, current)
        if needs_rerender:
            try:
                content=local_pdf(template, export_stamp={'text': final_stamp_text, 'code': stamp_info['code']} if final_stamp_text else None)
            except ValueError as error:raise HTTPException(422,str(error))
    disposition = 'inline' if inline else 'attachment'
    headers={'Content-Disposition':f'{disposition}; filename=answer-sheet.pdf','Cache-Control':'private, no-store','X-OMP-Export-Code':stamp_info['code']}
    if stamp_info.get('snapshot_id'):
        headers['X-OMP-Snapshot-Id'] = stamp_info['snapshot_id']
    return Response(content,media_type='application/pdf',headers=headers)
