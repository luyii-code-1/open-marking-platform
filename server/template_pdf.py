"""Persist rendered print versions in the server's local file store."""
import hashlib
import json
from .storage import local_path
from .scan_files import write_atomic


def pdf(template, *, strict=True, export_stamp=None):
    from .paper import pdf as render
    version = hashlib.sha256(json.dumps(
        [template, strict, export_stamp], sort_keys=True, ensure_ascii=False, default=str
    ).encode()).hexdigest()
    target = local_path(f'template-pdfs/{template["id"]}/{version}.pdf')
    if target.is_file():
        data = target.read_bytes()
        if data.startswith(b'%PDF-'):
            return data
    content = render(template, strict=strict, export_stamp=export_stamp)
    target.parent.mkdir(parents=True, exist_ok=True)
    write_atomic(target, content)
    return content
