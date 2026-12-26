"""Print conventions for current editable answer sheets."""
from scan_core.geometry import header_geometry, print_style_enabled as enabled

STANDARD = 'standard-v2'
BODY_BOTTOM = 282
FOOTER = '请在各题目的答题区域内作答，超出黑色矩形边框限定区域的答案无效'


def defaults(template):
    template.setdefault('print_style', STANDARD)
    template.setdefault('notice_layout', 2)
    template.setdefault('candidate_length', 9)
    template.setdefault('forbidden_regions', [])


def body_top(template, page, panel):
    lv = template.get('layout_version', 2)
    if lv >= 4 and (page != 1 or panel != 0):
        return 18
    if lv >= 3 and (page != 1 or panel != 0):
        return 35
    return 44 if template.get('statistics_layout') == 1 and template.get('candidate_enabled') is False else 100


def adjacent_choice_rows(bottom, top):
    gap = top - bottom
    # Older row-major layouts left a 3.2 mm gap after every fifth row.
    return 0 <= gap < .3 or abs(gap - 3.2) < .01


def _uses_shared_choice_frame(question):
    return (question['type'] != 'subjective' and question.get('choice_style') == 'compact'
            and question.get('shared_choice_frame') is True)


def _bounds(region):
    return (region['x'], region['y'], region['x'] + region['width'], region['y'] + region['height'])


def _overlaps(first, second):
    return (first[0] < second[2] and first[2] > second[0]
            and first[1] < second[3] and first[3] > second[1])


def _encloses(outer, inner):
    return outer[0] <= inner[0] and outer[1] <= inner[1] and outer[2] >= inner[2] and outer[3] >= inner[3]


def _shared_choice_blocks(regions, obstacles):
    outer = (min(r[0] for r in regions), min(r[1] for r in regions),
             max(r[2] for r in regions), max(r[3] for r in regions))
    if not any(_overlaps(outer, area) for area in obstacles):
        return [outer]

    def clear(bounds):
        return (not any(_overlaps(bounds, area) for area in obstacles)
                and not any(_overlaps(bounds, region) and not _encloses(bounds, region) for region in regions))

    rows = {}
    for region in regions:
        rows.setdefault((region[1], region[3]), []).append(region)

    frames = []
    for (top, bottom), cells in sorted(rows.items()):
        spans = []
        for cell in sorted(cells):
            if spans and cell[0] - spans[-1][2] <= 3.05:
                combined = (spans[-1][0], top, cell[2], bottom)
                if clear(combined):
                    spans[-1] = combined
                    continue
            spans.append(cell)

        for left, top, right, bottom in spans:
            for index in range(len(frames) - 1, -1, -1):
                previous = frames[index]
                if not (-.01 <= top - previous[3] <= 3.25 and left < previous[2] and right > previous[0]):
                    continue
                combined = (min(left, previous[0]), previous[1], max(right, previous[2]), bottom)
                if clear(combined) and not any(_overlaps(combined, frame) for other, frame in enumerate(frames) if other != index):
                    frames[index] = combined
                    break
            else:
                frames.append((left, top, right, bottom))
    return frames


def draw_shared_choice_frames(canvas, template, page, height, columns, width, forbidden):
    from reportlab.lib.units import mm

    managed_groups = {g.get('id') for g in template.get('objective_groups', []) if isinstance(g, dict) and g.get('id')}
    panel_width = (width - 24 - (columns - 1) * 8) / columns
    groups = {}
    obstacles = [_bounds(area) for area in forbidden]
    obstacles.extend(_bounds(note) for note in template.get('print_notes', []) if note['page'] == page and note.get('overlay') is False)
    obstacles.extend(_bounds(grp) for grp in template.get('objective_groups', []) if isinstance(grp, dict) and grp.get('page') == page)
    for question in template.get('questions', []):
        if question.get('choice_group') in managed_groups:
            continue
        shared = _uses_shared_choice_frame(question)
        for region in question.get('regions', []):
            if region['page'] != page:
                continue
            bounds = _bounds(region)
            if shared:
                panel = min(columns - 1, max(0, int((region['x'] - 12 + .01) / (panel_width + 8))))
                groups.setdefault(panel, []).append(bounds)
            else:
                obstacles.append(bounds)
    if not groups:
        return

    canvas.saveState()
    canvas.setStrokeGray(0)
    canvas.setLineWidth(.20 * mm)
    for regions in groups.values():
        for left, top, right, bottom in _shared_choice_blocks(regions, obstacles):
            canvas.rect(left * mm, (height - bottom) * mm, (right - left) * mm, (bottom - top) * mm)
    canvas.restoreState()


def draw_choice_frames(canvas,template,page,height,columns,width):
    from reportlab.lib.units import mm
    managed_groups = {g.get('id') for g in template.get('objective_groups', []) if isinstance(g, dict) and g.get('id')}
    panel_width=(width-24-(columns-1)*8)/columns
    groups={}
    for q in template.get('questions',[]):
        if q['type']=='subjective' or not q.get('choice_group') or q.get('choice_group') in managed_groups or _uses_shared_choice_frame(q):
            continue
        for r in q['regions']:
            if r['page']==page:
                panel=int((r['x']-12+.01)/(panel_width+8))
                groups.setdefault((str(q['choice_group']),panel),{}).setdefault(r['y'],[]).append(r)

    canvas.saveState()
    canvas.setStrokeGray(.15)
    canvas.setLineWidth(.20*mm)
    obstacles=[r for q in template.get('questions',[]) for r in q.get('regions',[]) if r['page']==page]
    obstacles.extend(r for r in template.get('print_notes',[]) if r['page']==page and r.get('overlay') is False)
    obstacles.extend(r for r in template.get('forbidden_regions',[]) if r['page']==page)

    def occupied(left, top, right, bottom):
        return any(r['x'] < right and r['x'] + r['width'] > left and
                   r['y'] < bottom and r['y'] + r['height'] > top for r in obstacles)

    for rows in groups.values():
        blocks=[]
        for y,cells in sorted(rows.items()):
            spans=[]
            for r in sorted(cells,key=lambda r:r['x']):
                left,right,bottom=r['x'],r['x']+r['width'],y+r['height']
                if spans and left-spans[-1][1]<=3.01 and bottom==spans[-1][2]:
                    spans[-1][1]=right
                else:spans.append([left,right,bottom])
            for left,right,bottom in spans:
                previous=next((b for b in reversed(blocks) if b[0]==left and right<=b[1] and adjacent_choice_rows(b[3],y)),None)
                if previous and (
                    (previous[3] < y and occupied(left, previous[3], previous[1], y)) or
                    (right < previous[1] and occupied(right + .01, y, previous[1] - .01, bottom))
                ):
                    previous=None
                if previous:previous[3]=bottom
                else:blocks.append([left,right,y,bottom])
        for left,right,top,bottom in blocks:
            canvas.rect(left*mm,(height-bottom)*mm,(right-left)*mm,(bottom-top)*mm)
    canvas.restoreState()
