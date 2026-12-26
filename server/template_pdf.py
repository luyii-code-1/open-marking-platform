"""Persist rendered print versions in the server's local file store."""
import hashlib
import json
from .storage import local_path
from .scan_files import write_atomic


PDF_RENDERER_VERSION = 7


def _cache_key(template, *, strict, export_stamp, renderer_version=None):
    payload = [template, strict, export_stamp] if renderer_version is None else [renderer_version, template, strict, export_stamp]
    return hashlib.sha256(json.dumps(
        payload, sort_keys=True, ensure_ascii=False, default=str
    ).encode()).hexdigest()


def _read_valid_pdf(path):
    if path.is_file():
        data = path.read_bytes()
        if data.startswith(b'%PDF-'):
            return data
    return None


def pdf(template, *, strict=True, export_stamp=None):
    from .paper import pdf as render
    is_archived_version = template.get('status') in ('published', 'superseded')
    if is_archived_version:
        legacy_key = _cache_key(template, strict=strict, export_stamp=export_stamp, renderer_version=None)
        legacy_target = local_path(f'template-pdfs/{template["id"]}/{legacy_key}.pdf')
        existing = _read_valid_pdf(legacy_target)
        if existing is not None:
            return existing
    version = _cache_key(template, strict=strict, export_stamp=export_stamp, renderer_version=PDF_RENDERER_VERSION)
    target = local_path(f'template-pdfs/{template["id"]}/{version}.pdf')
    existing = _read_valid_pdf(target)
    if existing is not None:
        return existing
    content = render(template, strict=strict, export_stamp=export_stamp)
    target.parent.mkdir(parents=True, exist_ok=True)
    write_atomic(target, content)
    return content
