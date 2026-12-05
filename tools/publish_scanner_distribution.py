"""Publish a built installer and its manifest to a server distribution directory."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import sys
from uuid import uuid4

if __package__ is None:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from deploy.scanner_distribution import current_package, release_lock, remove_old_installers


def publish(installer,directory,version):
    installer=Path(installer).resolve(strict=True);directory=Path(directory).resolve()
    if installer.suffix.lower()!='.exe':raise ValueError('请选择Windows安装程序')
    directory.mkdir(parents=True,exist_ok=True)
    root = directory.parent if directory.name == 'electron' else directory
    with release_lock(root):
        return publish_locked(installer, directory, version)


def publish_locked(installer, directory, version):
    target=directory/installer.name
    if target.is_symlink():
        raise ValueError('安装包目标不能是符号链接')
    with installer.open('rb') as stream:
        digest=hashlib.file_digest(stream,'sha256').hexdigest()
    size=installer.stat().st_size
    if target.exists():
        with target.open('rb') as stream:existing=hashlib.file_digest(stream,'sha256').hexdigest()
        if existing!=digest:raise ValueError('同名安装包内容不同，请使用包含新版本编号的文件名')
    else:
        temporary=directory/(installer.name+'.'+str(uuid4())+'.upload')
        try:
            shutil.copyfile(installer,temporary)
            with temporary.open('rb') as stream:
                copied_digest = hashlib.file_digest(stream,'sha256').hexdigest()
            if copied_digest != digest or temporary.stat().st_size != size:
                raise ValueError('上传的安装包未通过校验')
            temporary.replace(target)
        finally:temporary.unlink(missing_ok=True)
    value={'file':installer.name,'size':size,'sha256':digest,'version':version}
    temporary=directory/('release.'+str(uuid4())+'.tmp')
    try:temporary.write_text(json.dumps(value,ensure_ascii=False,indent=2),encoding='utf-8');temporary.replace(directory/'release.json')
    finally:temporary.unlink(missing_ok=True)
    current = current_package(directory)
    if current is None:
        raise RuntimeError('发布清单写入失败')
    remove_old_installers(current)
    return value


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('installer',type=Path);parser.add_argument('--directory',required=True,type=Path);parser.add_argument('--version',required=True)
    args=parser.parse_args();print(json.dumps(publish(args.installer,args.directory,args.version),ensure_ascii=False))
