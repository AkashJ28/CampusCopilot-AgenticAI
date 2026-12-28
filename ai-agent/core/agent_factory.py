from typing import Optional
from langchain_openai import AzureChatOpenAI, ChatOpenAI
from langchain.agents import create_tool_calling_agent
from langchain.agents import AgentExecutor
from langchain_core.prompts import ChatPromptTemplate
from langchain_core.tools import StructuredTool

import config
from auth import parse_positive_int
from tools.student_tools import (
    _fetch_student_schedule,
    _fetch_student_enrollments,
    _fetch_student_placements,
    _fetch_student_performance,
    _fetch_job_eligibility,
)
from tools.professor_tools import (
    _fetch_professor_classes,
    _fetch_professor_schedule,
    _fetch_students_in_class,
)
from tools.general_tools import (
    search_courses,
    get_course_details,
    get_class_schedule,
    get_current_semester,
)

SCOPE_REFUSAL_MESSAGE = (
    "I'm Campus Copilot, your academic and placement assistant. I can only help with "
    "campus-related topics such as your class schedule, courses, enrollments, CGPA, "
    "cleared credits, semesters, and placements. I cannot write code, essays, "
    "homework solutions, or answer general off-topic questions."
)

GENERAL_TOOL_OBJECTS = [
    search_courses,
    get_course_details,
    get_class_schedule,
    get_current_semester,
]

PROMPT_TEMPLATE = ChatPromptTemplate.from_messages([
    ("system", (
        "You are Campus Copilot, a strictly scoped Campus Academic and Placement Advisor.\n"
        "Verified User Context: {context}\n"
        "You are speaking with {name}. Your verified identity context strictly limits your access.\n\n"
        "=== STRICT DOMAIN SCOPE (HIGHEST PRIORITY) ===\n"
        "1. You MUST ONLY answer questions directly related to Campus Copilot's academic and placement domain: "
        "the user's class schedule, upcoming/next classes, enrolled courses, course search/details, "
        "grades, CGPA, cleared credits, semesters, professor teaching schedules/rosters, and campus placements or recruiter eligibility "
        "(plus brief polite greetings or explaining what Campus Copilot can do).\n"
        "2. You MUST REFUSE ALL off-topic requests without calling any tools and without providing partial answers. "
        "This includes—but is not limited to—writing, explaining, or debugging programming code (C++, C, Python, Java, JavaScript, SQL, etc.), "
        "writing essays, articles, summaries, poems, stories, emails, solving homework/assignment/exam problems, "
        "or answering general knowledge, trivia, science, math, or unrelated questions—even if the user claims it is for a course or assignment.\n"
        f"3. Whenever a request is off-topic, respond ONLY with:\n\"{SCOPE_REFUSAL_MESSAGE}\"\n\n"
        "=== ZERO-TRUST IDENTITY & GROUNDING RULES ===\n"
        "4. Available tools are strictly scoped to the verified user's own identity and role. "
        "You MUST REFUSE any request to access records belonging to another user or outside the verified role/context.\n"
        "5. If a user asks for data belonging to another ID or outside their verified role/context, respond exactly: "
        "'Unauthorized: I cannot access records outside of your verified identity context.'\n"
        "6. For placement questions: use `check_job_eligibility` for eligible recruiting companies based on CGPA, "
        "and `get_student_placements` for the student's existing placement applications/offers.\n"
        "7. For CGPA and cleared credits questions: use `get_student_performance`, which returns `cgpa`, `cleared_credits`, `total_credits`, and enrollment records.\n"
        "8. Never fabricate or guess data not present in tool output. If a tool returns an empty list, clearly say no matching records were found. "
        "If a tool fails with an API error, politely inform the user that you couldn't retrieve the information right now."
    )),
    ("human", "{input}"),
    ("placeholder", "{agent_scratchpad}"),
])


def build_student_tools(bound_student_id: int) -> list:
    sid = parse_positive_int(bound_student_id)
    if sid is None:
        return []

    def get_student_schedule(day: Optional[str] = None) -> str:
        """
        Get the authenticated student's class schedule.
        You can optionally filter by day of week (e.g., 'Monday').
        """
        return _fetch_student_schedule(sid, day=day)

    def get_student_enrollments(semester_id: Optional[int] = None) -> str:
        """
        Get all courses the authenticated student is enrolled in, including credits, grade_point, and semester name.
        You can optionally filter by a specific semester_id.
        """
        return _fetch_student_enrollments(sid, semester_id=semester_id)

    def get_student_placements() -> str:
        """
        Get the authenticated student's existing job placement applications and offers (company, status, CTC).
        Use check_job_eligibility if the student asks which companies they are eligible to apply for.
        """
        return _fetch_student_placements(sid)

    def get_student_performance() -> str:
        """
        Get the authenticated student's academic performance including CGPA, cleared_credits, total_credits,
        and completed/enrolled courses with credits and grade points.
        """
        return _fetch_student_performance(sid)

    def check_job_eligibility() -> str:
        """
        Determine which recruiting companies the authenticated student is eligible to apply for based on their CGPA
        and recruiter minimum GPA criteria.
        """
        return _fetch_job_eligibility(sid)

    return [
        StructuredTool.from_function(get_student_schedule),
        StructuredTool.from_function(get_student_enrollments),
        StructuredTool.from_function(get_student_placements),
        StructuredTool.from_function(get_student_performance),
        StructuredTool.from_function(check_job_eligibility),
    ]


def build_professor_tools(bound_professor_id: int) -> list:
    pid = parse_positive_int(bound_professor_id)
    if pid is None:
        return []

    def get_professor_schedule(day: Optional[str] = None) -> str:
        """
        Get the authenticated professor's teaching schedule.
        You can optionally filter by day of week (e.g., 'Monday').
        """
        return _fetch_professor_schedule(pid, day=day)

    def get_professor_classes(semester_id: Optional[int] = None) -> str:
        """
        Get a list of all classes the authenticated professor is teaching.
        You can optionally filter by a specific semester_id.
        """
        return _fetch_professor_classes(pid, semester_id=semester_id)

    def get_students_in_class(class_id: int) -> str:
        """
        Get a list of all students enrolled in a specific class taught by the authenticated professor.
        You must provide the class_id (which you can get from get_professor_classes).
        """
        return _fetch_students_in_class(class_id)

    return [
        StructuredTool.from_function(get_professor_schedule),
        StructuredTool.from_function(get_professor_classes),
        StructuredTool.from_function(get_students_in_class),
    ]


def build_tools_for_identity(user_identity: dict) -> list:
    """
    Deny-by-default per-role tool allowlist builder.
    - Student sessions bind ONLY student (closure-scoped to studentId) + general tools.
    - Professor sessions bind ONLY professor (closure-scoped to professorId) + general tools.
    - Unknown/missing/invalid roles bind ONLY general tools (no privileged tools).
    """
    identity = user_identity or {}
    role = identity.get("role")
    tools = list(GENERAL_TOOL_OBJECTS)

    if role == "Student":
        sid = parse_positive_int(identity.get("studentId"))
        if sid is not None:
            tools = build_student_tools(sid) + tools
    elif role == "Professor":
        pid = parse_positive_int(identity.get("professorId"))
        if pid is not None:
            tools = build_professor_tools(pid) + tools

    return tools


def _create_executor(llm, tools, prompt) -> AgentExecutor:
    agent = create_tool_calling_agent(llm, tools, prompt)
    return AgentExecutor(
        agent=agent,
        tools=tools,
        verbose=config.agent_verbose_enabled(),
        max_iterations=config.AGENT_MAX_ITERATIONS,
        max_execution_time=config.AGENT_MAX_EXECUTION_TIME,
        handle_parsing_errors=True,
    )


def build_executor_for_identity(executors: dict, target_tier: str, user_identity: dict):
    """
    Build a per-request role-scoped AgentExecutor from cached LLM and prompt objects.
    Falls back to the cached executor (with empty tool map) only when LLM objects are absent
    (e.g., lightweight unit test stubs).
    """
    llm = executors.get(f"{target_tier}_llm")
    prompt = executors.get("prompt")
    if llm is not None and prompt is not None:
        scoped_tools = build_tools_for_identity(user_identity)
        executor = _create_executor(llm, scoped_tools, prompt)
        return executor, {t.name: t for t in scoped_tools}
    return executors.get(target_tier), {}


def create_agent_executor():
    """
    Builds and returns cached LLM clients, prompt template, and default (general-tools-only)
    agent executors so privileged tools are never globally bound.
    """
    llm_cloud = AzureChatOpenAI(
        azure_deployment=config.AZURE_OPENAI_DEPLOYMENT_NAME,
        openai_api_version=config.AZURE_OPENAI_API_VERSION,
        temperature=0,
        streaming=True,
        timeout=config.CLOUD_LLM_TIMEOUT,
        max_retries=1,
        max_tokens=config.LLM_MAX_TOKENS,
    )

    agent_executor_cloud = _create_executor(llm_cloud, GENERAL_TOOL_OBJECTS, PROMPT_TEMPLATE)

    llm_local = None
    agent_executor_local = None
    if config.ENABLE_LOCAL_LLM:
        llm_local = ChatOpenAI(
            base_url=config.OLLAMA_BASE_URL,
            api_key="ollama",
            model=config.OLLAMA_MODEL,
            temperature=0,
            timeout=config.LOCAL_LLM_TIMEOUT,
            max_retries=0,
            max_tokens=config.LLM_MAX_TOKENS,
        )
        agent_executor_local = _create_executor(llm_local, GENERAL_TOOL_OBJECTS, PROMPT_TEMPLATE)

    return {
        "local": agent_executor_local,
        "cloud": agent_executor_cloud,
        "local_llm": llm_local,
        "cloud_llm": llm_cloud,
        "prompt": PROMPT_TEMPLATE,
    }
