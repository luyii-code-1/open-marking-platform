"""Beijing presentation of instants. Legacy naive audit values are stored as UTC."""
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
import math

BJT = ZoneInfo('Asia/Shanghai')


def instant(value):
    if value is None or value == '':return None
    try:
        if isinstance(value,datetime):parsed=value
        elif isinstance(value,(int,float)) or str(value).strip().replace('.','',1).lstrip('-').isdigit():
            number=float(value)
            if not math.isfinite(number):return None
            parsed=datetime.fromtimestamp(number/1000 if abs(number)>=1e11 else number,timezone.utc)
        else:parsed=datetime.fromisoformat(str(value).strip().replace('Z','+00:00'))
        return parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed
    except (ValueError,TypeError,OverflowError,OSError):return None


def bjt_iso(value):
    parsed=instant(value)
    return parsed.astimezone(BJT).isoformat(timespec='milliseconds') if parsed else value


def log_export_row(row):
    return {**dict(row),'created':bjt_iso(row['created'])}
