"""Shared page geometry in millimetres."""


def manual_binding(template):
    return template.get('layout_version', 2) >= 3


def panels(template):
    return template.get('sheet_columns', 2 if template.get('paper')=='A3' else 1) if manual_binding(template) else 1


def dimensions(template):
    return (420,297) if template.get('paper')=='A3' else (210,297)


def print_style_enabled(template):
    return template.get('print_style') == 'standard-v2' and template.get('layout_version', 2) >= 3


def header_geometry(template):
    count = template.get('candidate_length', 9)
    right = max(69, 21 + (count - 1) * 6)
    return {'left': 15, 'right': right, 'top': 35, 'bottom': 94, 'notice_left': right + 1}


def notice_enabled(template):
    return template.get('notice_template') == 'standard-v1' and template.get('layout_version', 2) >= 3


def notice_geometry(template):
    width,_=dimensions(template);count=panels(template)
    panel_width=(width-24-(count-1)*8)/count
    left=header_geometry(template)['notice_left'] if print_style_enabled(template) else max(70,22+(template.get('candidate_length',8)-1)*6)
    return left,12+panel_width-left
