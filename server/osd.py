from __future__ import annotations


def build_osd_geometry(template: dict | None) -> dict | None:
    if not isinstance(template, dict):
        return None
    return {
        'paper': template.get('paper', 'A4'),
        'sides': int(template.get('sides') or 1),
        'layout_version': int(template.get('layout_version', 2) or 2),
        'candidate_length': int(template.get('candidate_length', 9) or 9),
        'questions': [
            {
                'id': q['id'],
                'number': q.get('number'),
                'type': q.get('type'),
                'options': int(q.get('options', 4) or 4),
                'choice_style': q.get('choice_style'),
                'regions': q.get('regions') or [],
            }
            for q in (template.get('questions') or [])
            if isinstance(q, dict) and q.get('id')
        ],
    }
