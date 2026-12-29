"""Restore an OMP snapshot into a new data directory, before starting services."""
import argparse
import os
import json
import shutil
import sqlite3
import tempfile
import time
import zipfile
import psycopg
from pathlib import Path
from .database_transfer import import_database
from .db import get,objects,put
from .backups import checksum
from .identifiers import canonical


def _purge_owners(db):
    return {p['scans_purged']['plan_id']: p['id'] for p in objects(db, 'projects')
            if (p.get('scans_purged') or {}).get('plan_id')}


def _reset_runtime(db,reason):
    counts={}
    counts['user_sessions']=db.execute('SELECT COUNT(*) FROM sessions').fetchone()[0]
    db.execute('DELETE FROM sessions')
    locked={row['project_id'] for row in db.execute('SELECT project_id FROM deletion_locks')}
    owners = _purge_owners(db)
    # Archive-backed deletions must remove recovered files again. Direct
    # deletion never restores finished files; retain their durable progress.
    counts['deletion_files_reset'] = 0
    for row in db.execute('SELECT plan_id FROM deletion_locks').fetchall():
        plan = get(db, row['plan_id'], 'deletion-plans')
        if not plan or plan.get('skip_archive'):
            continue
        changed = db.execute('UPDATE deletion_files SET done=0 WHERE plan_id=? AND done=1', (plan['id'],)).rowcount
        if changed and not plan.get('file_removal_started_at'):
            plan['file_removal_started_at'] = plan.get('confirmed_at') or time.time()
            put(db, 'deletion-plans', plan)
        counts['deletion_files_reset'] += changed
    for kind in ('scanner-sessions','scanner-devices','download-tickets','auth-challenge','scanner-challenges','recovery-code','jobs','tasks','release-plans','projects'):
        changed=0
        for body in objects(db,kind):
            if kind in ('scanner-sessions','scanner-devices'):
                body.update(revoked=True,restore_reason=reason)
                if kind=='scanner-sessions':body['expires_at']=0
            elif kind=='download-tickets':body['expires_at']=0
            elif kind in ('auth-challenge','scanner-challenges','recovery-code'):
                body['used']=True;body['expires_at' if kind=='scanner-challenges' else 'expires']=0
            elif kind=='jobs':
                if body['status'] not in ('pending','running'):continue
                body.update(status='failed',lease_until=0,available_at=0,error='restored_requires_review',error_detail='从备份恢复，请核对后手动重试')
                body.pop('run_token',None)
            elif kind=='tasks':
                if body['status']!='claimed':continue
                from .lifecycle import project_for
                if project_for(db,kind,body) in locked:continue
                body.update(status='expired',expires_at=0)
            elif kind=='release-plans':
                if body['status']=='completed':continue
                confirmed = body.get('action') == 'purge' and owners.get(body['id']) == body['project_id']
                body.update(status='partial' if confirmed else 'preview',expires_at=0,lease_until=0)
                body.pop('operation_token',None)
            elif kind=='projects':
                if body['id'] in locked:continue
                if not body.get('storage_operation'):continue
                body.pop('storage_operation',None)
            put(db,kind,body);changed+=1
        counts[kind]=changed
    return counts


def _scan_cleanup_state(db):
    """Index only confirmed, project-owned file operations, never previews."""
    from .deletion import removal_started
    owners = _purge_owners(db)
    finished, in_flight = set(), set()
    progress = {(row['plan_id'], row['relative']): row for row in objects(db, 'purge-file-progress')
                if owners.get(row['plan_id']) == row['project_id']}
    for plan_id, project in owners.items():
        plan = get(db, plan_id, 'release-plans')
        if not plan or plan.get('action') != 'purge' or plan.get('project_id') != project:
            continue
        for entry in plan['files']:
            relative = entry['relative']
            row = progress.get((plan_id, relative))
            if row and row.get('sha256') != entry.get('sha256'):
                raise ValueError('扫描清理进度与清单版本不一致：'+relative)
            if plan['status'] == 'completed' or (row and row['status'] == 'deleted'):
                finished.add((project, relative))
            elif not plan.get('progress_version') or (row and row['status'] == 'deleting'):
                # Legacy plans have no per-file receipt. Never revive missing
                # bytes from archives after a confirmed permanent purge.
                in_flight.add((project, relative))
    for lock in db.execute('SELECT project_id,plan_id FROM deletion_locks').fetchall():
        plan = get(db, lock['plan_id'], 'deletion-plans')
        if not (plan and plan.get('skip_archive') and plan['project_id'] == lock['project_id'] and removal_started(plan)):
            continue
        # The worker deletes in path order and commits each receipt before
        # starting the next file. Only the first open item can lack a receipt.
        for row in db.execute('SELECT relative,done FROM deletion_files WHERE plan_id=? ORDER BY relative', (plan['id'],)):
            key = (plan['project_id'], row['relative'])
            if not row['done']:
                in_flight.add(key)
                break
            finished.add(key)
    return finished, in_flight


def _restore_files(root,source,db):
    records={kind:objects(db,kind) for kind in ('pages','assets','archives','archive-files')}
    purged, in_flight = _scan_cleanup_state(db)
    batch_projects = {}
    if purged or in_flight:
        batch_projects = dict(db.execute("""SELECT b.id,json_extract(s.body,'$.project_id')
            FROM objects b JOIN objects g ON g.id=json_extract(b.body,'$.group_id') AND g.kind='groups' AND g.deleted=0
            JOIN objects s ON s.id=json_extract(g.body,'$.subject_id') AND s.kind='subjects' AND s.deleted=0
            WHERE b.kind='scan-batches' AND b.deleted=0"""))
    skipped = 0
    needed={};archived={}
    for entry in sorted(records['archive-files'],key=lambda r:r.get('created_at',0),reverse=True):archived.setdefault(entry['relative'],[]).append(entry)
    available_archives = {canonical(body['id']) for body in records['archives']}
    for kind in ('pages','assets','archives'):
        for body in records[kind]:
            identifier=canonical(body['id'])
            if kind=='pages':
                from .scan_files import page_suffixes, required_page_suffixes, hash_field
                suffixes=list(required_page_suffixes(body))
                for opt in page_suffixes(body):
                    if opt in suffixes:continue
                    opt_rel=f'{kind}/{identifier}{opt}'
                    opt_expected=body.get(hash_field(opt))
                    has_source=bool(source and (source/opt_rel).is_file())
                    has_archive=any(
                        canonical(entry['archive_id']) in available_archives
                        and (not opt_expected or entry.get('sha256') == opt_expected)
                        for entry in archived.get(opt_rel,())
                    )
                    opt_key = (batch_projects.get(body.get('batch_id')), opt_rel)
                    if has_source or has_archive or opt_key in purged or opt_key in in_flight:suffixes.append(opt)
            elif kind=='assets':
                suffixes=('.png',)
            else:
                suffixes=('.zip',)
            for suffix in suffixes:
                relative=f'{kind}/{identifier}{suffix}'
                if kind == 'pages':
                    key = (batch_projects.get(body.get('batch_id')), relative)
                    if key in purged or (key in in_flight and not (source and (source/relative).is_file())):
                        skipped += 1
                        continue
                from .scan_files import hash_field
                expected=body.get(hash_field(suffix) if kind=='pages' else 'sha256')
                if not expected and archived.get(relative):expected=archived[relative][0]['sha256']
                needed[relative]=expected
    result={'needed':len(needed),'copied':0,'from_archive':0,'verified':0,'without_recorded_hash':0,'skipped_cleanup_files':skipped}
    # Archive ZIPs are copied first so released scans can be recovered from them.
    for relative,expected in sorted(needed.items()):
        target=root/relative;target.parent.mkdir(parents=True,exist_ok=True)
        candidate=source/relative if source else None
        if candidate and candidate.is_file():
            if candidate.is_symlink() or not candidate.resolve().is_relative_to(source):raise ValueError('文件路径超出源目录：'+relative)
            shutil.copyfile(candidate,target);result['copied']+=1
        else:
            for entry in archived.get(relative,[]):
                if expected and entry['sha256']!=expected:continue
                package=root/'archives'/(canonical(entry['archive_id'])+'.zip')
                if not package.is_file():continue
                try:
                    with zipfile.ZipFile(package) as archive,archive.open(relative) as stream,target.open('wb') as output:
                        shutil.copyfileobj(stream,output,1024*1024)
                    if target.stat().st_size!=entry['size'] or checksum(target)!=entry['sha256']:raise ValueError('归档恢复文件校验失败：'+relative)
                except KeyError:target.unlink(missing_ok=True);continue
                result['from_archive']+=1;break
            else:raise ValueError('缺少恢复文件，请提供一致的文件快照：'+relative)
        if expected:
            if checksum(target)!=expected:raise ValueError('文件与备份记录的版本不一致：'+relative)
            result['verified']+=1
        else:result['without_recorded_hash']+=1
    return result


def restore(source,target,files_from=None,expected_sha256=None,database_only=False,reason='从备份恢复',database_url=None):
    source=Path(source).resolve(strict=True);target=Path(target).absolute()
    if target.exists() or target.is_symlink():raise ValueError('恢复目标目录必须不存在')
    parent=target.parent.resolve(strict=True);target=parent/target.name
    files=Path(files_from).resolve(strict=True) if files_from is not None else None
    if files and (not files.is_dir() or target.is_relative_to(files)):raise ValueError('恢复目标不能位于源文件目录内')
    if database_only and files:raise ValueError('仅恢复数据库时不应指定文件源目录')
    if not isinstance(reason,str) or len(reason.strip())>1000:raise ValueError('恢复原因不能超过1000字')
    digest=checksum(source)
    if expected_sha256 and digest!=expected_sha256.lower():raise ValueError('数据库备份SHA-256不一致')
    dsn = database_url or os.environ.get('OMP_RESTORE_DATABASE_URL')
    with tempfile.TemporaryDirectory(prefix='.omp-recovery-',dir=parent) as temporary:
        root=Path(temporary)/'data';root.mkdir(mode=0o700)
        with import_database(source, dsn) as (db, counts):
            files_result={'scope':'database-only','needed':None} if database_only else {'scope':'database-and-files',**_restore_files(root,files,db)}
            if files and (files/'private'/'storage.key').exists():
                key = files/'private'/'storage.key'
                if key.is_symlink() or not key.resolve().is_relative_to(files):
                    raise ValueError('存储密钥文件路径超出源目录')
                (root/'private').mkdir(mode=0o700)
                dest = root/'private'/'storage.key'
                with os.fdopen(os.open(dest, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'wb') as output, key.open('rb') as original:
                    shutil.copyfileobj(original, output)
            from .lifecycle import operation
            with operation('__recovery__', None):
                reset=_reset_runtime(db,reason.strip())
            report={'format':'omp-recovery-pg-1','source_sha256':digest,'recovered_at':time.time(),'reason':reason.strip(),'source_counts':counts,'files':files_result,'runtime_reset':reset}
            put(db,'recovery-events',report)
            report['restored_counts']={name: db.execute('SELECT COUNT(*) FROM '+name).fetchone()[0] for name in counts}
            (root/'recovery-pending.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
            if target.exists() or target.is_symlink():raise ValueError('恢复目标已存在，未覆盖')
            root.rename(target)
        # A completion report is visible only after the destination database commits.
        (target/'recovery-pending.json').replace(target/'recovery-report.json')
    return report


def main():
    from .postgres import close_pool
    parser=argparse.ArgumentParser(description='从数据库备份恢复到空 PostgreSQL 库和新的 OMP 数据目录')
    parser.add_argument('--database-url',help='独立空库，默认读取 OMP_RESTORE_DATABASE_URL');parser.add_argument('backup');parser.add_argument('--target',required=True);parser.add_argument('--files-from');parser.add_argument('--sha256');parser.add_argument('--database-only',action='store_true');parser.add_argument('--reason',default='从备份恢复')
    args=parser.parse_args()
    try:result=restore(args.backup,args.target,args.files_from,args.sha256,args.database_only,args.reason,args.database_url)
    except (ValueError,OSError,sqlite3.Error,psycopg.Error,zipfile.BadZipFile) as error:parser.exit(1,str(error)+'\n')
    finally:close_pool()
    print(json.dumps(result,ensure_ascii=False,indent=2))


if __name__=='__main__':main()
