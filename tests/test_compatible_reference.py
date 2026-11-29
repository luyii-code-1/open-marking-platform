import cv2
import numpy as np
import pytest

from server.compatible_omr import reference_page


@pytest.mark.parametrize('width,height,photo_shape,corners', [
    (840, 1188, (1100, 900), [(211, 103), (721, 132), (756, 897), (163, 851)]),
    (840, 1188, (1050, 1250), [(327, 105), (897, 130), (952, 928), (290, 905)]),
    (1680, 1188, (1160, 1600), [(253, 135), (1322, 177), (1390, 894), (223, 944)]),
])
def test_reference_finds_real_paper_edges_with_margins_and_perspective(width, height, photo_shape, corners):
    sheet = np.full((height, width), 232, np.uint8)
    # An inside frame should not crop the printed markers between it and the true edge.
    cv2.rectangle(sheet, (width // 9, height // 9), (width * 8 // 9, height * 8 // 9), 30, 4)
    markers = [(round(width * x), round(height * y)) for x, y in ((.06, .07), (.94, .07), (.94, .93), (.06, .93))]
    for x, y in markers:
        cv2.rectangle(sheet, (x - 11, y - 11), (x + 11, y + 11), 22, -1)

    source_corners = np.float32([(0, 0), (width - 1, 0), (width - 1, height - 1), (0, height - 1)])
    transform = cv2.getPerspectiveTransform(source_corners, np.float32(corners))
    # A pale background makes the actual paper boundary less prominent than the inner frame.
    photo = cv2.warpPerspective(sheet, transform, (photo_shape[1], photo_shape[0]), borderValue=208)
    normalized, preview = reference_page(photo, width, height)
    assert preview.shape == photo.shape
    assert normalized.shape == sheet.shape
    for x, y in markers:
        assert np.median(normalized[y - 4:y + 5, x - 4:x + 5]) < 50


def test_reference_keeps_full_frame_when_only_printed_borders_are_visible():
    sheet = np.full((1188, 840), 246, np.uint8)
    cv2.rectangle(sheet, (84, 106), (756, 1069), 5, 24)
    cv2.rectangle(sheet, (40, 50), (58, 68), 20, -1)
    corrected, _ = reference_page(sheet, 840, 1188)
    assert np.array_equal(corrected, sheet)


def test_reference_requests_manual_corners_for_a_partial_sheet_with_background():
    photo = np.full((1188, 840), 150, np.uint8)
    cv2.fillConvexPoly(photo, np.int32([(50, 200), (570, 192), (670, 1187), (83, 1187)]), 242)
    # The image itself is paper-sized, but part of the page is outside the captured frame.
    with pytest.raises(ValueError, match='手动标定四角'):
        reference_page(photo, 840, 1188)


def test_reference_rotates_a_sideways_full_frame_scan_into_paper_orientation():
    sheet = np.full((1188, 840), 245, np.uint8)
    cv2.rectangle(sheet, (40, 50), (58, 68), 20, -1)
    corrected, source = reference_page(np.rot90(sheet, -1), 840, 1188)
    assert np.array_equal(source, sheet)
    assert np.array_equal(corrected, sheet)


def test_reference_requests_manual_corners_for_a_broad_one_sided_background_strip():
    image = np.full((1188, 840), 245, np.uint8)
    image[:, -57:] = 155
    with pytest.raises(ValueError, match='手动标定四角'):
        reference_page(image, 840, 1188)
