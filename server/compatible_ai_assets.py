"""Store artwork prepared in external AI sessions through the existing asset model."""
import hashlib
import io
from uuid import uuid4

from PIL import Image, ImageOps

from .db import get, put
from .jobs import create_job
from .storage import storage_file


FIGURE_UPLOAD_LIMIT = 8 * 1024 * 1024
FIGURE_PNG_LIMIT = 12 * 1024 * 1024


def prepare_figure(content):
    """Produce a single metadata-free RGB PNG from an original drawing crop."""
    with Image.open(io.BytesIO(content), formats=('PNG', 'JPEG')) as source:
        if (getattr(source, 'n_frames', 1) != 1 or max(source.size) > 4200
                or source.width * source.height > 12_000_000):
            raise ValueError('请上传单张不超过 4200 像素边长及 1200 万像素的作答底图')
        image = ImageOps.exif_transpose(source)
        if 'A' in image.getbands() or 'transparency' in image.info:
            overlay = image.convert('RGBA')
            flattened = Image.new('RGB', overlay.size, 'white')
            flattened.paste(overlay, mask=overlay.getchannel('A'))
            image = flattened
        else:
            image = image.convert('RGB')
        image.info.clear()
        output = io.BytesIO()
        image.save(output, 'PNG')
    encoded = output.getvalue()
    if len(encoded) > FIGURE_PNG_LIMIT:
        raise ValueError('作答底图处理后超过 12 MB，请裁小到实际作图区域')
    return encoded, image.width, image.height


def attach_figure(db, figure, source_path, actor_id, created_files):
    """Publish an already-normalized crop in the same transaction as its draft."""
    identifier = figure['asset_id']
    previous = get(db, identifier, 'assets')
    if previous:
        if previous.get('sha256') != figure['sha256']:
            raise ValueError('作答底图校验失败，请重新上传')
        return
    try:
        content = source_path.read_bytes()
    except FileNotFoundError as exc:
        raise ValueError('作答底图已不可用，请重新上传') from exc
    if hashlib.sha256(content).hexdigest() != figure['sha256']:
        raise ValueError('作答底图校验失败，请重新上传')
    filename = f'{identifier}.png'
    path = storage_file('assets', filename)
    path.parent.mkdir(parents=True, exist_ok=True)
    created_files.append(path)
    path.write_bytes(content)
    put(db, 'assets', {'id': identifier, 'width': figure['width'], 'height': figure['height'],
                       'sha256': figure['sha256'], 'image_url': f'/api/v1/assets/{identifier}'}, actor_id)
    create_job(db, 'mirror', {'relative': f'assets/{filename}'}, actor=actor_id)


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
        if (previous and previous.get('sha256') == digest
                and storage_file('assets', f"{previous['id']}.png").is_file()):
            continue
        identifier = str(uuid4())
        filename = f'{identifier}.png'
        path = storage_file('assets', filename)
        path.parent.mkdir(parents=True, exist_ok=True)
        created_files.append(path)
        path.write_bytes(encoded)
        put(db, 'assets', {'id': identifier, 'width': image.width, 'height': image.height,
                           'sha256': digest, 'image_url': f'/api/v1/assets/{identifier}'}, actor_id)
        create_job(db, 'mirror', {'relative': f'assets/{filename}'}, actor=actor_id)
        backgrounds[str(page)] = identifier
    definition['background_assets'] = backgrounds
