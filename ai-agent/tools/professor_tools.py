from typing import Optional
from langchain_core.tools import tool
from auth import parse_positive_int
from tools.api_service import get_data


def _fetch_professor_schedule(professor_id: int, day: Optional[str] = None) -> str:
    pid = parse_positive_int(professor_id)
    if pid is None:
        return "Error: Invalid professor_id."
    endpoint = f"/api/professors/{pid}/schedule"
    params = {}
    if day and isinstance(day, str) and day.strip():
        params["day"] = day.strip().capitalize()
    return get_data(endpoint, params)


def _fetch_professor_classes(professor_id: int, semester_id: Optional[int] = None) -> str:
    pid = parse_positive_int(professor_id)
    if pid is None:
        return "Error: Invalid professor_id."
    endpoint = f"/api/professors/{pid}/classes"
    params = {}
    if semester_id is not None:
        sem_id = parse_positive_int(semester_id)
        if sem_id is None:
            return "Error: Invalid semester_id."
        params["semester_id"] = sem_id
    return get_data(endpoint, params)


def _fetch_students_in_class(class_id: int) -> str:
    cid = parse_positive_int(class_id)
    if cid is None:
        return "Error: Invalid class_id."
    endpoint = f"/api/classes/{cid}/students"
    return get_data(endpoint)


@tool
def get_professor_schedule(professor_id: int, day: str = None) -> str:
    """
    Use this tool to get a specific professor's teaching schedule.
    You must provide the professor_id.
    You can optionally filter by day of week (e.g., 'Monday').
    """
    return _fetch_professor_schedule(professor_id, day=day)


@tool
def get_professor_classes(professor_id: int, semester_id: int = None) -> str:
    """
    Gets a list of all classes a specific professor is teaching.
    You must provide the professor_id.
    You can optionally filter by a specific semester_id.
    """
    return _fetch_professor_classes(professor_id, semester_id=semester_id)


@tool
def get_students_in_class(class_id: int) -> str:
    """
    Gets a list of all students enrolled in a specific class.
    You must provide the class_id (which you can get from get_professor_classes).
    This tool is typically used by a professor.
    """
    return _fetch_students_in_class(class_id)
