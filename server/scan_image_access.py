"""Issue resource-scoped image grants and read the registered scan version."""
from fastapi import HTTPException
from .db import find, get
from .storage import for_reference

URL_TTL = 120


def ros_connection(db, project):
    """Default to the site's ROS connection for new scan admissions."""
    from .storage_connections import default_connection_id
    connection_id = project.get('storage_connection_id')
    if not connection_id and project.get('storage_mode') != 'local':
        connection_id = default_connection_id(db)
    connection = get(db, connection_id, 'storage-connections') if connection_id else None
    return connection_id if connection and connection.get('kind') == 'ros' else None


def requires_ros(db, project):
    return bool(project.get('ros_scan_only') or ros_connection(db, project))


def reference_for(db, relative, digest, project_id, *, ros_only=False):
    if not digest or not project_id:
        return None
    return next((ref for ref in reversed(find(db, 'storage-assets', relative=relative))
                 if ref.get('status') == 'stored' and ref.get('sha256') == digest
                 and ref.get('project_id') == project_id
                 and (not ros_only or ref.get('backend') == 'ros')), None)


def signed_reference(reference, *, expires=URL_TTL):
    if not reference:
        return {}
    try:
        url = for_reference(reference).signed_url(reference['key'], expires=expires)
    except Exception:
        return {}
    return {'direct_url': url, 'sha256': reference['sha256'], 'expires_in': expires} if url else {}


def page_grant(db, page, project_id):
    """The caller must already have established whole-sheet authorization."""
    from .lifecycle import project_writable
    from .scan_files import normalized_relative
    project_writable(db, project_id)
    if page.get('upload_format') != 'jpeg-sheet-1':
        return {}
    return signed_reference(reference_for(db, normalized_relative(page), page.get('normalized_sha256'), project_id, ros_only=True))
