import json
from typing import Optional
from langchain_core.tools import tool
from auth import parse_positive_int
from tools.api_service import get_data


def _fetch_student_schedule(student_id: int, day: Optional[str] = None) -> str:
    sid = parse_positive_int(student_id)
    if sid is None:
        return "Error: Invalid student_id."
    endpoint = f"/api/students/{sid}/schedule"
    params = {}
    if day and isinstance(day, str) and day.strip():
        params["day"] = day.strip().capitalize()
    return get_data(endpoint, params)


def _fetch_student_enrollments(student_id: int, semester_id: Optional[int] = None) -> str:
    sid = parse_positive_int(student_id)
    if sid is None:
        return "Error: Invalid student_id."
    endpoint = f"/api/students/{sid}/enrollments"
    params = {}
    if semester_id is not None:
        sem_id = parse_positive_int(semester_id)
        if sem_id is None:
            return "Error: Invalid semester_id."
        params["semester_id"] = sem_id
    return get_data(endpoint, params)


def _fetch_student_placements(student_id: int) -> str:
    sid = parse_positive_int(student_id)
    if sid is None:
        return "Error: Invalid student_id."
    endpoint = f"/api/students/{sid}/placements"
    return get_data(endpoint)


def _fetch_student_performance(student_id: int) -> str:
    sid = parse_positive_int(student_id)
    if sid is None:
        return "Error: Invalid student_id."

    profile_endpoint = f"/api/students/{sid}"
    profile_data = get_data(profile_endpoint)
    if profile_data.startswith("Error"):
        return profile_data

    enrollments_endpoint = f"/api/students/{sid}/enrollments"
    completed_data = get_data(enrollments_endpoint, params={"status": "Completed"})

    try:
        prof = json.loads(profile_data)
    except Exception:
        return f"Profile: {profile_data}\nCompleted Enrollments: {completed_data}"

    completed_list = []
    if not completed_data.startswith("Error"):
        try:
            completed_list = json.loads(completed_data)
        except Exception:
            completed_list = []

    all_enrollments = completed_list
    if not completed_list:
        all_data = get_data(enrollments_endpoint)
        if not all_data.startswith("Error"):
            try:
                all_enrollments = json.loads(all_data)
            except Exception:
                all_enrollments = []

    return json.dumps({
        "profile": prof,
        "completed_enrollments": completed_list,
        "enrollments": all_enrollments,
    })


def _fetch_job_eligibility(student_id: int) -> str:
    sid = parse_positive_int(student_id)
    if sid is None:
        return "Error: Invalid student_id."
    endpoint = f"/api/placements/eligibility/{sid}"
    return get_data(endpoint)


@tool
def get_student_schedule(student_id: int, day: str = None) -> str:
    """
    Use this tool to get a specific student's class schedule.
    You must provide the student_id.
    You can optionally filter by day of week (e.g., 'Monday').
    """
    return _fetch_student_schedule(student_id, day=day)


@tool
def get_student_enrollments(student_id: int, semester_id: int = None) -> str:
    """
    Gets a list of all courses a student is enrolled in, including credits, grade_point, and semester name.
    You must provide the student_id.
    You can optionally filter by a specific semester_id.
    """
    return _fetch_student_enrollments(student_id, semester_id=semester_id)


@tool
def get_student_placements(student_id: int) -> str:
    """
    Gets the student's existing job placement applications and offers (company, status, CTC).
    Use check_job_eligibility if the student asks which companies they are eligible to apply for.
    You must provide the student_id.
    """
    return _fetch_student_placements(student_id)


@tool
def get_student_performance(student_id: int) -> str:
    """
    Gets the student's academic performance including CGPA, cleared_credits, total_credits,
    and completed/enrolled courses with credits and grade points.
    You must provide the student_id.
    """
    return _fetch_student_performance(student_id)


@tool
def check_job_eligibility(student_id: int) -> str:
    """
    Determines which recruiting companies a student is eligible to apply for based on their CGPA
    and recruiter minimum GPA criteria.
    You must provide the student_id.
    """
    return _fetch_job_eligibility(student_id)
