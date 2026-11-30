"""Store confirmed blank reference artwork through the existing asset model."""
import hashlib
import io
from uuid import uuid4

from PIL import Image

from .db import get, put
from .jobs import create_job
from .storage import local_path


def attach_backgrounds(db, definition, images, actor_id, created_files):
    if definition['external_sheet']['mode'] != 'blank':
        return
    backgrounds = {**definition.get('background_assets', {})}
    for page, content in images.items():
        with Image.open(io.BytesIO(content)) as source:
            image = source.convert('RGB')
        png = io.BytesIO()
        image.save(png, 'PNG')
        encoded = png.getvalue()
        digest = hashlib.sha256(encoded).hexdigest()
        previous = get(db, backgrounds.get(str(page)), 'assets')
        if previous and previous.get('sha256') == digest and local_path(f"assets/{previous['id']}.png").is_file():
            continue
        identifier = str(uuid4())
        relative = f'assets/{identifier}.png'
        path = local_path(relative)
        path.parent.mkdir(parents=True, exist_ok=True)
        created_files.append(path)
        path.write_bytes(encoded)
        put(db, 'assets', {'id': identifier, 'width': image.width, 'height': image.height,
                           'sha256': digest, 'image_url': f'/api/v1/assets/{identifier}'}, actor_id)
        create_job(db, 'mirror', {'relative': relative}, actor=actor_id)
        backgrounds[str(page)] = identifier
    definition['background_assets'] = backgrounds
