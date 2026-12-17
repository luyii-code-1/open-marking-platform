"""Preview and audit corrections to the official card's objective scoring."""
from copy import deepcopy
import hashlib
import json
import time
from fastapi import APIRouter, Depends, HTTPException
from .db import connect, find, put
from .dependencies import grade_admin, require, operation_note, system_admin


from .lifecycle import RESULTS_REVIEW_GUIDE
from .review import objective_selections, result_for
from .template_checks import issues

router=APIRouter(prefix='/api/v1')


@router.get('/groups/{identifier}/scoring-template')
def scoring_template(identifier:str,current=Depends(grade_admin)):
    with connect() as db:
        group = require(db, identifier, 'groups')
        return require(db, group.get('template_id'), 'templates')


def _key(question):
    return {'answer': question.get('answer') or [], 'rule': question.get('rule') or {'mode': 'exact'}}


def preview(db,identifier,body):
    template=require(db,identifier,'templates');group=require(db,template['group_id'],'groups')
    if template.get('status')!='published' or group.get('template_id')!=identifier:raise HTTPException(409,'请选择该题卡的正式版式')
    changes=body.get('questions')
    if not isinstance(changes,list) or not changes:raise HTTPException(422,'请选择需要调整的客观题')
    updated=deepcopy(template);by_id={q['id']:q for q in updated['questions']};seen=set()
    for change in changes:
        if not isinstance(change,dict) or set(change)-{'id','answer','rule'}:raise HTTPException(422,'仅可修改客观题答案和评分规则')
        q=by_id.get(change['id']) if isinstance(change.get('id'),str) else None
        if not q or q['type']=='subjective' or q['id'] in seen:raise HTTPException(422,'题目无效或重复')
        seen.add(q['id']);q.update(change)
    expected = body.get('expected_scoring_revision')
    if type(expected) is not int or expected != template.get('scoring_revision', 1):
        raise HTTPException(409, '答案或评分规则已更新，请刷新题卡后重新调整')
    errors=issues(updated,complete=True)
    if errors:raise HTTPException(422,'；'.join(errors))
    pairs = [(old, by_id[old['id']]) for old in template['questions']
             if old['id'] in seen and _key(old) != _key(by_id[old['id']])]
    changed = [old['id'] for old, _ in pairs]
    if not changed:raise HTTPException(422,'答案和评分规则没有变化')
    question_changes = [{'id': old['id'], 'number': old['number'], 'before': _key(old), 'after': _key(new)}
                        for old, new in pairs]
    rows=[]
    for submission in find(db,'submissions',group_id=group['id']):
        if submission['template_id']!=identifier:continue
        overrides = submission.get('objective_overrides', {})
        read_pages = submission['status'] != 'absent' and any(qid not in overrides for qid in changed)
        selections = objective_selections(db, submission) if read_pages else {}
        prior = [result_for(db, submission, old, selections=selections) for old, _ in pairs]
        revised = [result_for(db, submission, new, selections=selections) for _, new in pairs]
        differences = [{'number': old['number'], 'before': a / 100 if a is not None else None, 'after': b / 100}
                       for (old, _), a, b in zip(pairs, prior, revised) if a != b]
        rows.append({'id': submission['id'], 'candidate_number': submission['candidate_number'],
                     'before': sum(prior) / 100 if None not in prior else None, 'after': sum(revised) / 100,
                     'score_changes': differences})
    digest=hashlib.sha256(json.dumps({'template':template,'changes':changes,'rows':rows,'frozen':group.get('frozen',False),'result_snapshot_id':group.get('result_snapshot_id'),'published_at':group.get('published_at')},sort_keys=True).encode()).hexdigest()
    return template, updated, group, {
        'preview_sha': digest, 'questions': changed, 'question_changes': question_changes,
        'affected_submissions': len(rows), 'changed_scores': sum(bool(r['score_changes']) for r in rows),
        'changed_totals': sum(r['before'] != r['after'] for r in rows),
        'rows': rows, 'published': bool(group.get('frozen')),
    }


@router.put('/templates/{identifier}/answer-key')
def fill_answer_key(identifier:str,body:dict,current=Depends(system_admin)):
    defer = body.get('defer') is True
    explicit_undefer = 'defer' in body and body.get('defer') is False
    answers = body.get('answers')
    rules = body.get('rules')
    has_answers = isinstance(answers,dict) and bool(answers)
    has_rules = isinstance(rules,dict) and bool(rules)
    if not defer and not explicit_undefer and not has_answers and not has_rules:
        raise HTTPException(422,'请填写客观题答案或选择暂不设置')
    if rules is not None and not isinstance(rules,dict):
        raise HTTPException(422,'评分规则参数无效')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        template=require(db,identifier,'templates')
        group=require(db,template['group_id'],'groups')
        if group.get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        is_draft = template['status'] == 'draft'
        if template['status'] not in ('draft','published','superseded'):
            raise HTTPException(409,'当前题卡状态不支持设置答案')
        expected_draft = body.get('expected_draft_version')
        if is_draft:
            if type(expected_draft) is not int or expected_draft != template.get('draft_version', 0):
                raise HTTPException(409, '草稿已在其他窗口更新，请刷新核对后再保存')
        expected_rev = body.get('expected_scoring_revision')
        if not is_draft:
            if type(expected_rev) is not int or expected_rev != template.get('scoring_revision', 1):
                raise HTTPException(409, '答案配置已在其他窗口更新，请刷新后再保存')
        questions={q['id']:q for q in template['questions'] if q['type']!='subjective'}
        initially_unanswered={qid for qid,q in questions.items() if not q.get('answer')}
        added={}
        updated_existing={}
        updated_rules={}
        if has_rules:
            for qid,rule_val in rules.items():
                if qid not in questions or not isinstance(rule_val,dict):
                    raise HTTPException(422,'题目或评分规则无效')
                if (questions[qid].get('rule') or {'mode':'exact'}) != rule_val:
                    if not is_draft and qid not in initially_unanswered:
                        raise HTTPException(409,'正式版题卡已设答案的题目请使用「调整答案与评分」修改评分规则并预览影响')
                    questions[qid]['rule'] = rule_val
                    updated_rules[qid] = rule_val
        if has_answers:
            for qid,answer in answers.items():
                if qid not in questions or not isinstance(answer,list):
                    raise HTTPException(422,'题目或标准答案无效')
                if not is_draft and not answer:
                    raise HTTPException(422,'题目或标准答案无效')
                question=questions[qid]
                if question.get('answer'):
                    if question['answer']!=answer:
                        if is_draft:
                            question['answer']=answer
                            updated_existing[qid]=answer
                        else:
                            raise HTTPException(409,'该题已有答案。请刷新后补齐其余答案，或使用「调整答案与评分」进行复核修改。')
                elif answer:
                    question['answer']=answer
                    added[qid]=answer
        missing = [q['number'] for q in template['questions'] if q['type']!='subjective' and not q.get('answer')]
        prev_deferred = bool(template.get('answers_deferred'))
        next_deferred = (
            bool(defer and missing) if defer
            else (False if (explicit_undefer or added or updated_existing or not missing) else prev_deferred)
        )
        changed = bool(added or updated_existing or updated_rules or next_deferred != prev_deferred)
        graded_submissions = 0
        if changed:
            errors=issues(template,complete=not is_draft,require_answers=False)
            if errors:raise HTTPException(422,'；'.join(errors))
            if next_deferred:
                template['answers_deferred'] = True
            else:
                template.pop('answers_deferred', None)
            if is_draft:
                template['draft_version'] = template.get('draft_version', 0) + 1
            else:
                template['scoring_revision']=template.get('scoring_revision',1)+1
            put(db,'templates',template,current['id'])
            if (added or updated_rules) and not is_draft:
                event_payload={'template_id':identifier,'reason':'设置客观题答案','answers':added,'at':time.time()}
                if updated_rules:
                    event_payload['rules']=updated_rules
                put(db,'regrade-events',event_payload,current['id'])
                from .anomalies import check_submission
                for submission in find(db,'submissions',group_id=group['id']):
                    if submission.get('template_id') == identifier:
                        check_submission(db,submission,current['id'])
                        graded_submissions += 1
        return {
            'scoring_revision': template.get('scoring_revision',1),
            'draft_version': template.get('draft_version',0),
            'answers_deferred': bool(template.get('answers_deferred')),
            'missing_answers': missing,
            'graded_submissions': graded_submissions,
        }


@router.post('/templates/{identifier}/scoring-preview')
def scoring_preview(identifier:str,body:dict,current=Depends(system_admin)):
    with connect() as db:
        db.execute('BEGIN')
        return preview(db,identifier,body)[3]


@router.put('/templates/{identifier}/scoring')
def apply_scoring(identifier:str,body:dict,current=Depends(system_admin)):
    if body.get('confirm') is not True:raise HTTPException(422,'请确认影响范围')
    note = operation_note(body)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        original,updated,group,report=preview(db,identifier,body)
        if body.get('preview_sha')!=report['preview_sha']:raise HTTPException(409,'题卡或答卷已变化，请重新预览')
        group.update(frozen=False,reopen_reason=note,reopened_at=time.time())
        group.pop('scan_close',None)
        put(db,'groups',group,current['id'])
        updated.pop('answers_deferred', None)
        updated['scoring_revision']=original.get('scoring_revision',1)+1
        put(db,'templates',updated,current['id'])
        put(db,'regrade-events',{'template_id':identifier,'reason':note,'before':original['questions'],'after':updated['questions'],'impact':report,'at':time.time()},current['id'])
        from .anomalies import check_submission
        for submission in find(db,'submissions',group_id=group['id']):check_submission(db,submission,current['id'])
        return {'changed_scores':report['changed_scores'],'scoring_revision':updated['scoring_revision'],'requires_publication':True}
