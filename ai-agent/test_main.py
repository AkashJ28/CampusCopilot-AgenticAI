import asyncio
import importlib
import sys
import types
import unittest
from unittest.mock import MagicMock


def load_main_with_mocks(cloud_executor=None):
    """Import ai-agent/main.py with lightweight mocks for external libs."""
    for mod in list(sys.modules.keys()):
        if mod in ("main", "config", "core", "core.agent_factory"):
            del sys.modules[mod]

    # Mock config
    mock_config = types.ModuleType("config")
    mock_config.ENABLE_LOCAL_LLM = False
    mock_config.PORT = 8000
    sys.modules["config"] = mock_config

    # Mock core.agent_factory
    mock_core = types.ModuleType("core")
    mock_factory = types.ModuleType("core.agent_factory")
    mock_factory.create_agent_executor = MagicMock(
        return_value={"cloud": cloud_executor, "local": None}
    )
    mock_core.agent_factory = mock_factory
    sys.modules["core"] = mock_core
    sys.modules["core.agent_factory"] = mock_factory

    # Mock uvicorn
    mock_uvicorn = types.ModuleType("uvicorn")
    mock_uvicorn.run = MagicMock()
    sys.modules["uvicorn"] = mock_uvicorn

    # Mock fastapi, fastapi.responses & pydantic
    mock_fastapi = types.ModuleType("fastapi")
    mock_fastapi_responses = types.ModuleType("fastapi.responses")

    class FakeJSONResponse:
        def __init__(self, status_code=200, content=None):
            self.status_code = status_code
            self.content = content

    mock_fastapi_responses.JSONResponse = FakeJSONResponse

    class FakeFastAPI:
        def __init__(self, **kwargs):
            pass

        def post(self, *args, **kwargs):
            return lambda fn: fn

        def get(self, *args, **kwargs):
            return lambda fn: fn

        def exception_handler(self, *args, **kwargs):
            return lambda fn: fn

    mock_fastapi.FastAPI = FakeFastAPI
    mock_fastapi.Request = object
    sys.modules["fastapi"] = mock_fastapi
    sys.modules["fastapi.responses"] = mock_fastapi_responses

    mock_pydantic = types.ModuleType("pydantic")

    class FakeBaseModel:
        def __init__(self, **kwargs):
            for k, v in kwargs.items():
                setattr(self, k, v)

    mock_pydantic.BaseModel = FakeBaseModel
    sys.modules["pydantic"] = mock_pydantic

    # Mock langchain_core.callbacks
    mock_lc = types.ModuleType("langchain_core")
    mock_lc_cb = types.ModuleType("langchain_core.callbacks")
    mock_lc_cb.BaseCallbackHandler = object
    sys.modules["langchain_core"] = mock_lc
    sys.modules["langchain_core.callbacks"] = mock_lc_cb

    import main
    importlib.reload(main)
    return main


class TestAiAgentObservability(unittest.TestCase):
    def test_health_cloud_ready_true_and_false(self):
        main_ready = load_main_with_mocks(cloud_executor=MagicMock())
        health_ok = main_ready.health_check()
        self.assertEqual(health_ok["status"], "ok")
        self.assertTrue(health_ok["cloud_ready"])
        self.assertIn("python_rss_mb", health_ok)

        main_degraded = load_main_with_mocks(cloud_executor=None)
        health_deg = main_degraded.health_check()
        self.assertEqual(health_deg["status"], "degraded")
        self.assertFalse(health_deg["cloud_ready"])

    def test_ask_agent_returns_error_metadata_on_cloud_exception(self):
        failing_cloud = MagicMock()
        failing_cloud.invoke.side_effect = RuntimeError("Azure 429")
        main = load_main_with_mocks(cloud_executor=failing_cloud)

        query = main.Query(
            query="What is my schedule?",
            user_identity={"userId": 1, "role": "Student", "studentId": 10},
        )
        req = types.SimpleNamespace(headers={"x-request-id": "req_abc_123"})

        res = asyncio.run(main.ask_agent(query, req))
        self.assertTrue(res["metadata"]["error"])
        self.assertEqual(res["metadata"]["error_type"], "RuntimeError")
        self.assertEqual(res["metadata"]["grounding_status"], "error")

    def test_ask_agent_returns_error_metadata_when_uninitialized(self):
        main = load_main_with_mocks(cloud_executor=None)
        query = main.Query(
            query="Hello",
            user_identity={"userId": 1, "role": "Student"},
        )
        req = types.SimpleNamespace(headers={"x-request-id": "req_uninit"})

        res = asyncio.run(main.ask_agent(query, req))
        self.assertTrue(res["metadata"]["error"])
        self.assertEqual(res["metadata"]["error_type"], "AgentNotInitialized")

    def test_global_exception_handler_returns_error_json(self):
        main = load_main_with_mocks(cloud_executor=MagicMock())
        req = types.SimpleNamespace(
            headers={"x-request-id": "req_exc_1"},
            url=types.SimpleNamespace(path="/ask"),
        )
        resp = asyncio.run(main.global_exception_handler(req, ValueError("boom")))
        self.assertEqual(resp.status_code, 500)
        self.assertTrue(resp.content["metadata"]["error"])
        self.assertEqual(resp.content["metadata"]["error_type"], "ValueError")


class TestAiAgentGuardrailsAndBugs(unittest.TestCase):
    def test_off_topic_code_and_essay_blocked_without_calling_llm(self):
        cloud = MagicMock()
        main = load_main_with_mocks(cloud_executor=cloud)
        req = types.SimpleNamespace(headers={"x-request-id": "req_scope_1"})
        identity = {"userId": 1, "role": "Student", "studentId": 4, "name": "Priya"}

        for prompt in [
            "Write a C++ program for binary search",
            "Write an essay on climate change",
            "Give me python code to sort a list",
            "Explain C++ pointers with code",
        ]:
            res = asyncio.run(main.ask_agent(main.Query(query=prompt, user_identity=identity), req))
            self.assertEqual(res["metadata"]["grounding_status"], "out_of_scope")
            self.assertEqual(res["metadata"]["tier"], "guardrail")
            self.assertIn("Campus Copilot", res["response"])

        cloud.invoke.assert_not_called()

    def test_campus_queries_not_falsely_blocked(self):
        cloud = MagicMock()
        cloud.invoke.return_value = {"output": "Your CGPA is 8.5 and you cleared 20 credits."}
        main = load_main_with_mocks(cloud_executor=cloud)
        req = types.SimpleNamespace(headers={"x-request-id": "req_campus_1"})
        identity = {"userId": 1, "role": "Student", "studentId": 4, "name": "Priya"}

        for prompt in [
            "Search for a C++ course",
            "What is my current CGPA and how many credits have I cleared?",
            "Which recruiting companies am I eligible to apply for?",
            "When and where is my next class?",
        ]:
            self.assertFalse(main.is_off_topic_request(prompt))

        res = asyncio.run(
            main.ask_agent(
                main.Query(
                    query="What is my current CGPA and how many credits have I cleared?",
                    user_identity=identity,
                ),
                req,
            )
        )
        self.assertEqual(res["metadata"]["grounding_status"], "verified")
        self.assertEqual(cloud.invoke.call_count, 1)
        passed_payload = cloud.invoke.call_args[0][0]
        self.assertIn("current_datetime:", passed_payload["context"])

    def test_callback_handles_none_inputs_and_role_restrictions(self):
        main = load_main_with_mocks(cloud_executor=MagicMock())
        cb = main.TimingCallbackHandler(
            user_identity={"userId": 1, "role": "Student", "studentId": 5, "professorId": None}
        )

        # Single-quoted dict string with inputs=None should not crash
        cb.on_tool_start(
            {"name": "get_student_performance"},
            "{'student_id': '5'}",
            inputs=None,
        )
        self.assertEqual(cb.logic_trace_steps[-1], "[ID Verified] -> [Tool: get_student_performance]")

        # Mismatched student_id raises GroundingException
        with self.assertRaises(main.GroundingException):
            cb.on_tool_start({"name": "get_student_performance"}, "{'student_id': 99}", inputs=None)

        # Student calling professor-only tool without professor_id arg raises GroundingException
        with self.assertRaises(main.GroundingException):
            cb.on_tool_start({"name": "get_students_in_class"}, "{'class_id': 1}", inputs={"class_id": 1})

    def test_extract_raw_tool_call_handles_fenced_json(self):
        main = load_main_with_mocks(cloud_executor=MagicMock())
        fenced = '```json\n{"name": "get_student_placements", "parameters": {"student_id": 4}}\n```'
        parsed = main._extract_raw_tool_call(fenced)
        self.assertEqual(parsed, ("get_student_placements", {"student_id": 4}))

    def test_none_name_and_role_handled_safely(self):
        cloud = MagicMock()
        cloud.invoke.return_value = {"output": "Hello!"}
        main = load_main_with_mocks(cloud_executor=cloud)
        req = types.SimpleNamespace(headers={"x-request-id": "req_none_1"})
        res = asyncio.run(
            main.ask_agent(
                main.Query(
                    query="Hi",
                    user_identity={"userId": 2, "roleId": 1, "role": None, "name": None, "studentId": 7},
                ),
                req,
            )
        )
        self.assertEqual(res["response"], "Hello!")
        passed_payload = cloud.invoke.call_args[0][0]
        self.assertEqual(passed_payload["name"], "Unknown")
        self.assertIn("Role: Student", passed_payload["context"])


if __name__ == "__main__":
    unittest.main()
