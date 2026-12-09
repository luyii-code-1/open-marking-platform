"""Compatibility import for the shared recognition package."""
import sys

from scan_core import omr

sys.modules[__name__] = omr
