from core import agent_factory
import config
import ast
import os
import re
import sys
import traceback
import uvicorn
import time
import json
from datetime import datetime, timezone
from typing import Optional
from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from langchain_core.callbacks import BaseCallbackHandler

from auth import (
    AuthContext,
    is_valid_request_id,
    parse_positive_int,
    require_authenticated_request,
    sanitize_request_id,
)
from core.agent_factory import create_agent_executor
from tools.api_service import reset_request_context, set_request_context

try:
    from zoneinfo import ZoneInfo
except ImportError:
    ZoneInfo = None

try:
    import resource
except ImportError:
    resource = None

SERVICE_NAME = "campus-copilot-ai-agent"

SCOPE_REFUSAL_MESSAGE = getattr(
    agent_factory,
    "SCOPE_REFUSAL_MESSAGE",
    (
        "I'm Campus Copilot, your academic and placement assistant. I can only help with "
        "campus-related topics such as your class schedule, courses, enrollments, CGPA, "
        "cleared credits, semesters, and placements. I cannot write code, essays, "
        "homework solutions, or answer general off-topic questions."
    ),
)

STUDENT_TOOLS = {
    "get_student_schedule",
    "get_student_enrollments",
    "get_student_placements",
    "get_student_performance",
    "check_job_eligibility",
}
STUDENT_ID_BOUND_TOOLS = STUDENT_TOOLS

PROFESSOR_TOOLS = {
    "get_professor_schedule",
    "get_professor_classes",
    "get_students_in_class",
}
PROFESSOR_ID_BOUND_TOOLS = {
    "get_professor_schedule",
    "get_professor_classes",
}

GENERAL_TOOLS = {
    "search_courses",
    "get_course_details",
    "get_class_schedule",
    "get_current_semester",
}

ALL_TOOL_NAMES = STUDENT_TOOLS | PROFESSOR_TOOLS | GENERAL_TOOLS

CAMPUS_INTENT_PATTERN = re.compile(
    r"\b("
    r"schedule|timetable|enroll(?:ed|ment|ments)?|cgpa|gpa|credit|credits|"
    r"grade|grades|semester|placement|placements|recruiter|recruiters|"
    r"eligible|eligibility|roster|students?\s+in\s+(?:my|this)\s+class|"
    r"search\s+(?:for\s+)?(?:a\s+)?course|course\s+details|"
    r"when\s+is\s+(?:my|the)\s+(?:next\s+)?(?:class|lecture)|"
    r"what\s+classes|courses\s+am\s+i|teaching\s+today|who\s+teaches"
    r")\b",
    re.IGNORECASE,
)

OFF_TOPIC_CODE_OR_ESSAY_PATTERN = re.compile(
    r"("
    r"\b(?:write|generate|give|create|show|make|build|implement|debug|fix|solve|explain)\b"
    r"[^.?!\n]{0,60}"
    r"\b(?:c\+\+|cpp|python|java|javascript|typescript|golang|rust|html|css|sql\s+query|"
    r"code|program|script|algorithm|function|essay|article|paragraph|poem|story|speech|homework|assignment)\b"
    r"|"
    r"\b(?:c\+\+|cpp|python|java|javascript)\s+(?:code|program|script|homework|assignment|solution)\b"
    r"|"
    r"\b(?:essay|article|paragraph|poem|story)\s+(?:on|about|for)\b"
    r")",
    re.IGNORECASE,
)


class GroundingException(Exception):
    pass


def is_off_topic_request(query_text: str) -> bool:
    """
    Fast deterministic guardrail for unambiguous off-topic code/essay requests,
    while allowing genuine campus queries (e.g., searching for a C++ course).
    """
    text = (query_text or "").strip()
    if not text:
        return False
    if CAMPUS_INTENT_PATTERN.search(text):
        return False
    return bool(OFF_TOPIC_CODE_OR_ESSAY_PATTERN.search(text))


def _ids_match(a, b) -> bool:
    pa = parse_positive_int(a)
    pb = parse_positive_int(b)
    if pa is None or pb is None:
        return False
    return pa == pb


def _parse_tool_inputs(input_str, kwargs_inputs, strict: bool = True) -> dict:
    if isinstance(kwargs_inputs, dict) and kwargs_inputs:
        return kwargs_inputs
    if isinstance(input_str, dict):
        return input_str
    if isinstance(input_str, str):
        text = input_str.strip()
        if not text:
            return {}
        for parser in (json.loads, ast.literal_eval):
            try:
                parsed = parser(text)
                if isinstance(parsed, dict):
                    return parsed
            except Exception:
                continue
        if strict:
            raise GroundingException("Unparseable tool input arguments.")
        return {}
    if input_str is None:
        return {}
    if strict:
        raise GroundingException("Unsupported tool input argument type.")
    return {}


def _extract_raw_tool_call(output_text: str):
    if not isinstance(output_text, str):
        return None
    text = output_text.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.IGNORECASE)
        text = re.sub(r"\s*```$", "", text)
        text = text.strip()
    if not text.startswith("{"):
        return None
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        return None
    if isinstance(parsed, dict) and "name" in parsed:
        args = parsed.get("arguments")
        if args is None:
            args = parsed.get("parameters")
        if isinstance(args, dict):
            return parsed["name"], args
    return None


def _get_current_time_str() -> str:
    tz_name = getattr(config, "APP_TIMEZONE", None) or os.getenv("APP_TIMEZONE", "").strip()
    now = None
    if tz_name and ZoneInfo is not None:
        try:
            now = datetime.now(ZoneInfo(tz_name))
        except Exception:
            now = None
    if now is None:
        now = datetime.now().astimezone()
    return now.strftime("%Y-%m-%d (%A) %H:%M %Z").strip()


def log_json(level: str, event: str, request_id: str = "-", **meta):
    entry = {
        "timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
        "level": level,
        "service": SERVICE_NAME,
        "event": event,
        "requestId": request_id,
        **meta,
    }
    line = json.dumps(entry, default=str)
    if level in ("ERROR", "FATAL"):
        print(line, file=sys.stderr, flush=True)
    else:
        print(line, flush=True)


try:
    executors = create_agent_executor()
    log_json("INFO", "ai_agent_executors_ready")
except Exception as e:
    log_json("ERROR", "ai_agent_executors_init_failed", errorType=type(e).__name__, message=str(e))
    executors = None

async def global_exception_handler(request: Request, exc: Exception):
    request_id = getattr(request.state, "request_id", None)
    if not is_valid_request_id(request_id):
        request_id = sanitize_request_id(request.headers.get("x-request-id"))
        request.state.request_id = request_id
    log_json(
        "ERROR",
        "ai_agent_unhandled_exception",
        request_id=request_id,
        path=str(request.url.path),
        errorType=type(exc).__name__,
        message=str(exc),
        stack=traceback.format_exc(),
    )
    return JSONResponse(
        status_code=500,
        content={
            "response": "Sorry, I encountered an unexpected server error.",
            "metadata": {
                "tier": "cloud",
                "error": True,
                "error_type": type(exc).__name__,
                "grounding_status": "error",
            },
        },
        headers={"X-Request-Id": request_id},
    )


class Query(BaseModel):
    model_config = ConfigDict(extra="forbid")

    query: str = Field(..., min_length=1, max_length=2000)
    # Deprecated and strictly ignored; verified identity comes solely from JWT claims.
    user_identity: Optional[dict] = None


class TimingCallbackHandler(BaseCallbackHandler):
    # Critical defense-in-depth (C1): ensure LangChain propagates GroundingException
    # instead of catching it as a warning and still executing the tool.
    raise_error: bool = True

    def __init__(self, user_identity=None):
        self.request_start = time.time()
        self.start_time = 0
        self.first_token_time = 0
        self.end_time = 0
        self.model_load_time = 0
        self.token_count = 0
        self.input_tokens_estimated = 0
        self.user_identity = user_identity or {}
        self.logic_trace_steps = []
        self.tool_execution_count = 0
        self.security_event = None

    def on_llm_start(self, serialized, prompts, **kwargs):
        self.start_time = time.time()
        if self.model_load_time == 0:
            self.model_load_time = self.start_time - self.request_start
        self.input_tokens_estimated += sum(len(p) for p in prompts) / 3.5

    def on_tool_start(self, serialized, input_str, **kwargs):
        self.tool_execution_count += 1
        tool_name = (serialized or {}).get("name", "unknown")

        is_general_tool = tool_name in GENERAL_TOOLS
        inputs = _parse_tool_inputs(
            input_str,
            kwargs.get("inputs"),
            strict=not is_general_tool,
        )

        role = self.user_identity.get("role")
        user_student_id = (
            parse_positive_int(self.user_identity.get("studentId"))
            if role == "Student"
            else None
        )
        user_prof_id = (
            parse_positive_int(self.user_identity.get("professorId"))
            if role == "Professor"
            else None
        )

        # Deny-by-default allowlist check
        if tool_name in STUDENT_TOOLS:
            if user_student_id is None:
                raise GroundingException(f"Unauthorized student tool access: {tool_name}")
        elif tool_name in PROFESSOR_TOOLS:
            if user_prof_id is None:
                raise GroundingException(f"Unauthorized professor tool access: {tool_name}")
        elif tool_name not in GENERAL_TOOLS:
            raise GroundingException(f"Unauthorized or unknown tool access: {tool_name}")

        student_id = inputs.get("student_id")
        prof_id = inputs.get("professor_id")

        id_verified = False
        if student_id is not None:
            if tool_name not in STUDENT_TOOLS or not _ids_match(student_id, user_student_id):
                raise GroundingException(f"Unauthorized student_id access: {student_id}")
            id_verified = True
        elif tool_name in STUDENT_ID_BOUND_TOOLS and user_student_id is not None:
            id_verified = True

        if prof_id is not None:
            if tool_name not in PROFESSOR_TOOLS or not _ids_match(prof_id, user_prof_id):
                raise GroundingException(f"Unauthorized professor_id access: {prof_id}")
            id_verified = True
        elif tool_name in PROFESSOR_ID_BOUND_TOOLS and user_prof_id is not None:
            id_verified = True

        if id_verified:
            self.logic_trace_steps.append(f"[ID Verified] -> [Tool: {tool_name}]")
        else:
            self.logic_trace_steps.append(f"[Tool: {tool_name}]")

    def on_llm_new_token(self, token: str, **kwargs):
        if self.first_token_time == 0:
            self.first_token_time = time.time()
        self.token_count += 1

    def on_llm_end(self, response, **kwargs):
        self.end_time = time.time()


def complexity_router(query_text: str):
    """
    Returns (tier, routing_confidence)
    Score > 0.7 or length > 100 routes to Cloud.
    """
    complexity_keywords = {
        "compare": 0.5, "clash": 0.4, "conflict": 0.4,
        "enrollment": 0.3, "analytics": 0.4, "schedule": 0.3,
        "all": 0.2, "options": 0.2, "different": 0.3, "complex": 0.4,
    }
    score = 0.0
    query_lower = query_text.lower()
    for word, weight in complexity_keywords.items():
        if word in query_lower:
            score += weight

    routing_confidence = min(score, 1.0)

    if score > 0.7 or len(query_text) > 100:
        return "cloud", routing_confidence
    return "local", routing_confidence


def _build_blocked_response(tier: str, confidence: float, escalated: bool) -> dict:
    return {
        "response": "I am not authorized to access information for other users.",
        "metadata": {
            "tier": tier,
            "ttft_sec": 0,
            "total_latency_sec": 0,
            "model_load_time": 0,
            "routing_confidence": confidence,
            "token_usage_estimated": 0,
            "escalated": escalated,
            "estimated_cost_usd": 0.0,
            "savings_usd": 0.0,
            "grounding_status": "blocked",
            "logic_trace": "Reasoning: [Security Blocked]",
        },
    }


def _execute_local_raw_fallback(
    res: dict,
    agent,
    local_llm,
    scoped_tool_map: dict,
    user_identity: dict,
    query_text: str,
    user_context: str,
    name: str,
    cb: TimingCallbackHandler,
    request_id: str,
) -> dict:
    """
    Strictly local-only raw-JSON tool-call fallback.
    Blocks ID mismatches with GroundingException (never silently overwrites),
    never crashes on int(None), enforces allowlist, forwards callbacks, and
    caps follow-up turns at 2.
    """
    max_turns = 2
    turns = 0
    role = user_identity.get("role")
    jwt_student_id = parse_positive_int(user_identity.get("studentId")) if role == "Student" else None
    jwt_prof_id = parse_positive_int(user_identity.get("professorId")) if role == "Professor" else None

    while turns < max_turns:
        output_text = res.get("output", "")
        raw_call = _extract_raw_tool_call(output_text)
        if not raw_call:
            break

        tool_name, tool_args = raw_call
        if not isinstance(tool_name, str) or not isinstance(tool_args, dict):
            break

        if tool_name in STUDENT_TOOLS and jwt_student_id is None:
            log_json(
                "WARN",
                "security_unauthorized_tool_blocked",
                request_id=request_id,
                userId=user_identity.get("userId"),
                tool=tool_name,
            )
            raise GroundingException(f"Unauthorized student tool access: {tool_name}")
        if tool_name in PROFESSOR_TOOLS and jwt_prof_id is None:
            log_json(
                "WARN",
                "security_unauthorized_tool_blocked",
                request_id=request_id,
                userId=user_identity.get("userId"),
                tool=tool_name,
            )
            raise GroundingException(f"Unauthorized professor tool access: {tool_name}")

        target_tool = scoped_tool_map.get(tool_name)
        if target_tool is None:
            log_json(
                "WARN",
                "ai_agent_raw_tool_rejected",
                request_id=request_id,
                userId=user_identity.get("userId"),
                tool=tool_name,
            )
            break

        invoke_args = dict(tool_args)
        if "student_id" in invoke_args:
            if invoke_args["student_id"] is not None:
                if (
                    tool_name not in STUDENT_TOOLS
                    or jwt_student_id is None
                    or not _ids_match(invoke_args["student_id"], jwt_student_id)
                ):
                    cb.security_event = "id_mismatch"
                    log_json(
                        "WARN",
                        "security_id_mismatch_blocked",
                        request_id=request_id,
                        userId=user_identity.get("userId"),
                        tool=tool_name,
                    )
                    raise GroundingException(f"Unauthorized student_id access: {invoke_args['student_id']}")
            # Closure-bound tools do not accept student_id in their schema
            invoke_args.pop("student_id", None)

        if "professor_id" in invoke_args:
            if invoke_args["professor_id"] is not None:
                if (
                    tool_name not in PROFESSOR_TOOLS
                    or jwt_prof_id is None
                    or not _ids_match(invoke_args["professor_id"], jwt_prof_id)
                ):
                    cb.security_event = "id_mismatch"
                    log_json(
                        "WARN",
                        "security_id_mismatch_blocked",
                        request_id=request_id,
                        userId=user_identity.get("userId"),
                        tool=tool_name,
                    )
                    raise GroundingException(f"Unauthorized professor_id access: {invoke_args['professor_id']}")
            # Closure-bound tools do not accept professor_id in their schema
            invoke_args.pop("professor_id", None)

        try:
            tool_result = target_tool.invoke(invoke_args, config={"callbacks": [cb]})
        except GroundingException:
            raise
        except Exception as tool_err:
            log_json(
                "WARN",
                "ai_agent_raw_tool_failed",
                request_id=request_id,
                userId=user_identity.get("userId"),
                tool=tool_name,
                errorType=type(tool_err).__name__,
            )
            tool_result = "Error: Unable to retrieve the information right now."

        if isinstance(tool_result, str) and tool_result.startswith("Error"):
            current_input = (
                f"The user ({name}) asked: '{query_text}'.\n"
                f"The tool returned an error: {tool_result}\n\n"
                f"CRITICAL: Do NOT output a JSON tool call. Politely tell the user you could not retrieve the information right now."
            )
        else:
            current_input = (
                f"The user ({name}) asked: '{query_text}'.\n"
                f"The database returned the following data: {tool_result}\n\n"
                f"CRITICAL: Do NOT output another JSON tool call structure. The data has already been fetched. "
                f"Directly synthesize a friendly, natural language response answering their question using only the data above."
            )

        # Synthesize without tools bound when local_llm is available to prevent indirect prompt-injection tool loops.
        if local_llm is not None:
            synthesis_msg = local_llm.invoke(
                [
                    (
                        "system",
                        "You are Campus Copilot. Synthesize a clear natural language answer using ONLY the fetched data. Do NOT call tools or output JSON.",
                    ),
                    ("human", current_input),
                ],
                config={"callbacks": [cb]},
            )
            res = {"output": getattr(synthesis_msg, "content", str(synthesis_msg))}
        else:
            res = agent.invoke(
                {
                    "input": current_input,
                    "context": user_context,
                    "name": name,
                },
                config={"callbacks": [cb]},
            )
        turns += 1

    if _extract_raw_tool_call(res.get("output", "")):
        res["output"] = (
            "I'm sorry, I couldn't complete that lookup right now. Please try rephrasing your question."
        )

    return res


def ask_agent(
    query: Query,
    request: Request,
    auth_ctx: AuthContext = Depends(require_authenticated_request),
):
    request_id = auth_ctx.request_id
    user_identity = auth_ctx.user_identity

    if not executors or not executors.get("cloud"):
        log_json("ERROR", "ai_agent_not_initialized", request_id=request_id)
        return {
            "response": "Sorry, the AI Agent is not initialized. Please check the server logs.",
            "metadata": {
                "tier": "cloud",
                "error": True,
                "error_type": "AgentNotInitialized",
                "grounding_status": "error",
            },
        }

    log_json(
        "INFO",
        "ai_agent_request_received",
        request_id=request_id,
        userId=user_identity.get("userId"),
        role=user_identity.get("role"),
    )

    if is_off_topic_request(query.query):
        log_json(
            "INFO",
            "ai_agent_scope_blocked",
            request_id=request_id,
            userId=user_identity.get("userId"),
        )
        return {
            "response": SCOPE_REFUSAL_MESSAGE,
            "metadata": {
                "tier": "guardrail",
                "ttft_sec": 0,
                "total_latency_sec": 0,
                "model_load_time": 0,
                "routing_confidence": 1.0,
                "token_usage_estimated": 0,
                "escalated": False,
                "estimated_cost_usd": 0.0,
                "savings_usd": 0.0,
                "grounding_status": "out_of_scope",
                "security_event": None,
                "logic_trace": "Reasoning: [Scope Guardrail: Off-Topic Refused]",
                "recursive_steps": 0,
            },
        }

    name = user_identity.get("name") or "Unknown"
    role_name = user_identity.get("role") or "Unknown"

    user_context = f"User Name: {name}, Role: {role_name}"
    if role_name == "Student" and user_identity.get("studentId") is not None:
        user_context += f", student_id: {user_identity.get('studentId')}"
        if user_identity.get("entryDate"):
            user_context += f", entry_date: {user_identity.get('entryDate')}"
    elif role_name == "Professor" and user_identity.get("professorId") is not None:
        user_context += f", professor_id: {user_identity.get('professorId')}"
    user_context += f", current_datetime: {_get_current_time_str()}"

    if config.ENABLE_LOCAL_LLM and executors.get("local") is not None:
        tier, confidence = complexity_router(query.query)
    else:
        _, confidence = complexity_router(query.query)
        tier = "cloud"
    escalated = False

    def invoke_with_tier(target_tier):
        if (
            target_tier == "local"
            and config.simulate_failover_enabled()
            and "SIMULATE_FAILOVER" in query.query
        ):
            raise RuntimeError("Simulated VRAM Overflow on RTX 4060")

        cb = TimingCallbackHandler(user_identity=user_identity)
        agent, scoped_tool_map = agent_factory.build_executor_for_identity(
            executors,
            target_tier,
            user_identity,
        )

        res = agent.invoke(
            {
                "input": query.query,
                "context": user_context,
                "name": name,
            },
            config={"callbacks": [cb]},
        )

        # Raw-JSON fallback loop is strictly restricted to local tier (H7)
        if target_tier == "local":
            res = _execute_local_raw_fallback(
                res=res,
                agent=agent,
                local_llm=executors.get("local_llm"),
                scoped_tool_map=scoped_tool_map,
                user_identity=user_identity,
                query_text=query.query,
                user_context=user_context,
                name=name,
                cb=cb,
                request_id=request_id,
            )

        return res, cb

    grounding_status = "verified"
    ctx_tokens = set_request_context(jwt_token=auth_ctx.bearer_token, request_id=request_id)
    try:
        try:
            response, cb = invoke_with_tier(tier)
        except GroundingException as ge:
            log_json(
                "WARN",
                "security_grounding_blocked",
                request_id=request_id,
                userId=user_identity.get("userId"),
                tier=tier,
                reason=str(ge),
            )
            return _build_blocked_response(tier, confidence, escalated)
        except Exception as e:
            log_json(
                "WARN",
                "ai_agent_tier_error",
                request_id=request_id,
                tier=tier,
                errorType=type(e).__name__,
                message=str(e),
            )
            if tier == "local":
                tier = "cloud"
                escalated = True
                try:
                    response, cb = invoke_with_tier(tier)
                except GroundingException as ge:
                    log_json(
                        "WARN",
                        "security_grounding_blocked_failover",
                        request_id=request_id,
                        userId=user_identity.get("userId"),
                        tier=tier,
                        reason=str(ge),
                    )
                    return _build_blocked_response(tier, confidence, escalated)
                except Exception as e2:
                    log_json(
                        "ERROR",
                        "ai_agent_failover_error",
                        request_id=request_id,
                        tier=tier,
                        errorType=type(e2).__name__,
                        message=str(e2),
                    )
                    return {
                        "response": "Sorry, I encountered an error while processing your request even after failover.",
                        "metadata": {
                            "tier": tier,
                            "error": True,
                            "error_type": type(e2).__name__,
                            "grounding_status": "error",
                        },
                    }
            else:
                log_json(
                    "ERROR",
                    "ai_agent_cloud_error",
                    request_id=request_id,
                    tier=tier,
                    errorType=type(e).__name__,
                    message=str(e),
                )
                return {
                    "response": "Sorry, I encountered an error while processing your request.",
                    "metadata": {
                        "tier": tier,
                        "error": True,
                        "error_type": type(e).__name__,
                        "grounding_status": "error",
                    },
                }
    finally:
        reset_request_context(ctx_tokens)

    total_latency_sec = time.time() - cb.request_start
    ttft_sec = cb.first_token_time - cb.start_time if cb.first_token_time and cb.start_time else 0
    estimated_output_tokens = cb.token_count if cb.token_count > 0 else int(len(response.get("output", "")) / 3.5)
    estimated_input_tokens = int(cb.input_tokens_estimated) if cb.input_tokens_estimated > 0 else int(len(query.query) / 3.5)

    total_estimated_tokens = estimated_input_tokens + estimated_output_tokens

    AZURE_GPT4_INPUT_COST_PER_1K = 0.03
    AZURE_GPT4_OUTPUT_COST_PER_1K = 0.06

    potential_cloud_cost = (estimated_input_tokens / 1000.0 * AZURE_GPT4_INPUT_COST_PER_1K) + (
        estimated_output_tokens / 1000.0 * AZURE_GPT4_OUTPUT_COST_PER_1K
    )

    if tier == "local":
        estimated_cost_usd = 0.000
        savings_usd = round(potential_cloud_cost, 4)
    else:
        estimated_cost_usd = round(potential_cloud_cost, 4)
        savings_usd = 0.000

    trace_str = " -> ".join(cb.logic_trace_steps)
    if not trace_str:
        raw_final = _extract_raw_tool_call(response.get("output", ""))
        if raw_final:
            trace_str = f"[Tool: {raw_final[0]}]"

    if trace_str:
        logic_trace = f"Reasoning: {trace_str} -> [Action: Summary Generated]"
    else:
        logic_trace = "Reasoning: [Action: Answered Directly]"

    return {
        "response": response["output"],
        "metadata": {
            "tier": tier,
            "ttft_sec": round(ttft_sec, 3),
            "total_latency_sec": round(total_latency_sec, 3),
            "model_load_time": round(cb.model_load_time, 3),
            "routing_confidence": round(confidence, 3),
            "token_usage_estimated": total_estimated_tokens,
            "escalated": escalated,
            "estimated_cost_usd": estimated_cost_usd,
            "savings_usd": savings_usd,
            "grounding_status": grounding_status,
            "security_event": getattr(cb, "security_event", None),
            "logic_trace": logic_trace,
            "recursive_steps": getattr(cb, "tool_execution_count", 0),
        },
    }


def read_root():
    return {"message": "Campus Copilot AI Agent is running."}


def get_python_rss_mb():
    if resource is None:
        return None
    try:
        max_rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        if sys.platform == "darwin":
            return round(max_rss / (1024 * 1024), 1)
        return round(max_rss / 1024, 1)
    except Exception:
        return None


def health_check():
    cloud_ready = bool(executors and executors.get("cloud") is not None)
    return {
        "status": "ok" if cloud_ready else "degraded",
        "cloud_ready": cloud_ready,
        "local_llm_enabled": config.ENABLE_LOCAL_LLM,
        "python_rss_mb": get_python_rss_mb(),
    }


def create_app() -> FastAPI:
    is_prod = config.is_production()
    application = FastAPI(
        title="Campus Copilot AI Agent",
        description="The AI brain service that connects to the Node.js backend.",
        docs_url=None if is_prod else "/docs",
        redoc_url=None if is_prod else "/redoc",
        openapi_url=None if is_prod else "/openapi.json",
    )

    @application.middleware("http")
    async def request_id_middleware(request: Request, call_next):
        request_id = sanitize_request_id(request.headers.get("x-request-id"))
        request.state.request_id = request_id
        response = await call_next(request)
        response.headers["X-Request-Id"] = request_id
        return response

    application.add_exception_handler(Exception, global_exception_handler)
    application.add_api_route("/ask", ask_agent, methods=["POST"])
    application.add_api_route("/", read_root, methods=["GET"])
    application.add_api_route("/health", health_check, methods=["GET"])
    return application


app = create_app()


if __name__ == "__main__":
    uvicorn.run(app, host=config.HOST, port=config.PORT)
