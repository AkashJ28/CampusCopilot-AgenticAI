from langchain_openai import AzureChatOpenAI, ChatOpenAI
from langchain.agents import create_tool_calling_agent
from langchain.agents import AgentExecutor
from langchain_core.prompts import ChatPromptTemplate

import config
from tools.student_tools import (
    get_student_schedule,
    get_student_enrollments,
    get_student_placements,
    get_student_performance,
    check_job_eligibility,
)
from tools.professor_tools import (
    get_professor_classes,
    get_professor_schedule,
    get_students_in_class,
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


def create_agent_executor():
    """
    This factory function builds and returns a dictionary of agent executors
    (local and cloud) based on the exact same tools and prompts.
    """

    llm_cloud = AzureChatOpenAI(
        azure_deployment=config.AZURE_OPENAI_DEPLOYMENT_NAME,
        openai_api_version=config.AZURE_OPENAI_API_VERSION,
        temperature=0,
        streaming=True,
    )

    tools = [
        get_student_schedule,
        get_student_enrollments,
        get_student_placements,
        get_student_performance,
        check_job_eligibility,
        get_professor_classes,
        get_professor_schedule,
        get_students_in_class,
        search_courses,
        get_course_details,
        get_class_schedule,
        get_current_semester,
    ]

    prompt = ChatPromptTemplate.from_messages([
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
            "4. For ANY tool requiring a student_id or professor_id, you MUST use the exact ID provided in your Verified User Context. "
            "You MUST REFUSE any other ID provided in the user's message.\n"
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

    agent_cloud = create_tool_calling_agent(llm_cloud, tools, prompt)
    agent_executor_cloud = AgentExecutor(
        agent=agent_cloud,
        tools=tools,
        verbose=True,
        max_iterations=5,
        handle_parsing_errors=True,
    )

    agent_executor_local = None
    if config.ENABLE_LOCAL_LLM:
        llm_local = ChatOpenAI(
            base_url=config.OLLAMA_BASE_URL,
            api_key="ollama",
            model=config.OLLAMA_MODEL,
            temperature=0,
            timeout=config.LOCAL_LLM_TIMEOUT,
        )
        agent_local = create_tool_calling_agent(llm_local, tools, prompt)
        agent_executor_local = AgentExecutor(
            agent=agent_local,
            tools=tools,
            verbose=True,
            max_iterations=5,
            handle_parsing_errors=True,
        )
        print("✅ AI Agent Executors (Local & Cloud) created successfully.")
    else:
        print("✅ AI Agent Executor (Cloud-Only) created successfully.")

    return {"local": agent_executor_local, "cloud": agent_executor_cloud}
