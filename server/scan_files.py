"""File keys and content hashes for scanned pages."""
from scan_core.files import write_atomic as write_atomic


def is_normalized_page(page):
    return (
        page.get('upload_format') == 'jpeg-sheet-1'
        or bool(page.get('normalized_sha256'))
        or page.get('status') == 'recognized'
    )


def page_suffixes(page):
    if page.get('upload_format') == 'jpeg-sheet-1': return ('.jpg',)
    return ('.image', '.png', '.cuts.zip') if page.get('local_cuts_sha256') else ('.image', '.png')


def required_page_suffixes(page):
    if page.get('upload_format') == 'jpeg-sheet-1':
        return ('.jpg',)
    if is_normalized_page(page):
        return ('.png', '.cuts.zip') if page.get('local_cuts_sha256') else ('.png',)
    return ('.image',)


def normalized_relative(page):
    suffix = '.jpg' if page.get('upload_format') == 'jpeg-sheet-1' else '.png'
    return 'pages/' + page['id'] + suffix


def hash_field(suffix):
    return {'.png': 'normalized_sha256', '.jpg': 'normalized_sha256', '.cuts.zip': 'local_cuts_sha256'}.get(suffix, 'sha256')


def discard_original_image(page_id):
    """Remove temporary raw scan .image once a normalized sheet is stored."""
    if not page_id:
        return
    from .storage import local_path
    try:
        local_path(f'pages/{page_id}.image').unlink(missing_ok=True)
    except (OSError, ValueError):
        pass
