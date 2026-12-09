"""Compatibility import for the shared recognition package."""
import sys

from scan_core import compatible_omr

sys.modules[__name__] = compatible_omr
