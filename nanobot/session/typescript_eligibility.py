"""Read-only number eligibility for narrow TypeScript profile transfers."""

import json
import math
import sqlite3

_MAX_SAFE_INTEGER = 2**53 - 1
_JSON_FIELDS = (
    ("sessions", "metadata, provider_state"),
    ("messages", "record"),
    ("history_entries", "record"),
    ("checkpoints", "record"),
    ("pending_inputs", "record"),
)
_INELIGIBLE = "Session JSON contains a number outside the TypeScript safe range. Keep the original data in Python."


def _integer(raw: str) -> int:
    if len(raw.removeprefix("-")) > 16:
        raise ValueError(_INELIGIBLE)
    value = int(raw)
    if abs(value) > _MAX_SAFE_INTEGER:
        raise ValueError(_INELIGIBLE)
    return value


def _float(raw: str) -> float:
    value = float(raw)
    if not math.isfinite(value) or value.is_integer() and abs(value) > _MAX_SAFE_INTEGER:
        raise ValueError(_INELIGIBLE)
    return value


def _constant(_raw: str) -> float:
    raise ValueError(_INELIGIBLE)


def validate_session_json_numbers(raw: str) -> None:
    json.loads(raw, parse_int=_integer, parse_float=_float, parse_constant=_constant)


def validate_session_database_numbers(db: sqlite3.Connection) -> None:
    """Check complete JSON values, including any committed WAL on the connection."""
    tables = {name for (name,) in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
    for table, fields in _JSON_FIELDS:
        if table in tables:
            for row in db.execute(f"SELECT {fields} FROM {table}"):
                for record in row:
                    if record is not None:
                        validate_session_json_numbers(record)
