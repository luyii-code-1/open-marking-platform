"""Access to source artwork and to images retained during answer correction."""
import json

from fastapi import HTTPException

from .dependencies import is_manager, require
from .template_checks import asset_ids


def _answer_material(db, asset):
    if asset.get('purpose') in ('alignment_history', 'answer_image'):
        return True
    if asset.get('purpose') == 'template_image':
        return False
    # Older answer overrides predate the purpose field and, in some cases, versioned slices.
    return db.execute("""SELECT 1 FROM objects WHERE
        (kind='answer-slices' AND json_extract(body,'$.asset_id')=?) OR
        (kind='submissions' AND EXISTS (SELECT 1 FROM
            jsonb_each(CASE WHEN jsonb_typeof(body::jsonb->'region_overrides')='object'
                THEN body::jsonb->'region_overrides' ELSE '{}'::jsonb END) AS item WHERE item.value->>'asset_id'=?))
        LIMIT 1""", (asset['id'], asset['id'])).fetchone() is not None


def _teacher_artwork(db, user_id):
    cards=db.execute("""SELECT body FROM objects WHERE kind='teacher-templates' AND deleted=0
        AND (body::jsonb->>'owner_id'=? OR jsonb_exists(body::jsonb->'collaborator_ids',?))""",
        (user_id,user_id))
    definitions=[json.loads(row[0]).get('definition') or {} for row in cards]
    assigned=db.execute("""SELECT DISTINCT t.body FROM objects t JOIN objects a
        ON json_extract(a.body,'$.template_id')=t.id
        WHERE t.kind='templates' AND t.deleted=0 AND a.kind='assignments' AND a.deleted=0
        AND (jsonb_exists(a.body::jsonb->'user_ids',?) OR jsonb_exists(a.body::jsonb->'arbitrator_ids',?))""",
        (user_id,user_id))
    definitions.extend(json.loads(row[0]) for row in assigned)
    return {identifier for definition in definitions for identifier in asset_ids(definition)}


def authorized_assets(db, identifiers, current, *, for_template=False):
    accessible={}
    available_artwork=None
    manager=is_manager(current)
    for identifier in dict.fromkeys(identifiers):
        asset=require(db,identifier,'assets')
        if (for_template or not manager) and _answer_material(db,asset):
            raise HTTPException(404,'记录不存在')
        if not manager:
            owner=asset.get('owner_id')
            if not owner:
                created=db.execute("""SELECT actor FROM business_audit_metadata WHERE object_id=? AND action='create'
                    ORDER BY rowid LIMIT 1""",(identifier,)).fetchone()
                owner=created[0] if created else None
            if owner!=current['id']:
                if available_artwork is None:
                    available_artwork=_teacher_artwork(db,current['id'])
                if identifier not in available_artwork:
                    raise HTTPException(404,'记录不存在')
        accessible[identifier]=asset
    return accessible
