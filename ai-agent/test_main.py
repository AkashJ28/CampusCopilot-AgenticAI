import base64
import hashlib
import hmac
import importlib
import inspect
import json
import os
import sys
import time
import unittest
import uuid
from unittest.mock import MagicMock, patch

os.environ.setdefault("APP_ENV", "test")
os.environ.setdefault("NODE_ENV", "test")
os.environ.setdefault("INTERNAL_API_SECRET", "test-internal-secret-12345")
os.environ.setdefault("JWT_SECRET", "test-jwt-secret-67890")
os.environ.setdefault("AZURE_OPENAI_API_KEY", "test-key")
os.environ.setdefault("AZURE_OPENAI_ENDPOINT", "https://example.openai.azure.com")
os.environ.setdefault("AZURE_OPENAI_DEPLOYMENT_NAME", "test-deployment")
os.environ.setdefault("NODE_API_BASE_URL", "http://127.0.0.1:3001")

from fastapi.testclient import TestClient
from langchain_core.callbacks import BaseCallbackHandler, CallbackManager
from langchain_core.messages import AIMessage
from langchain_core.tools import StructuredTool
from pydantic import ValidationError

import auth
import config
from core import agent_factory
from tools import api_service


TEST_INTERNAL_KEY = "test-internal-secret-12345"
TEST_JWT_SECRET = "test-jwt-secret-67890"


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def make_jwt(
    payload: dict,
    secret: str = TEST_JWT_SECRET,
    alg: str = "HS256",
    typ: str = "JWT",
) -> str:
    header = {"alg": alg, "typ": typ}
    header_b64 = _b64url(json.dumps(header, separators=(",", ":")).encode("utf-8"))
    payload_b64 = _b64url(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    if alg == "HS256":
        sig = hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest()
    elif alg == "HS384":
        sig = hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha384).digest()
    elif alg == "none":
        sig = b""
    else:
        sig = hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest()
    return f"{header_b64}.{payload_b64}.{_b64url(sig)}"


def make_auth_headers(
    user_id=1,
    role="Student",
    student_id=5,
    professor_id=None,
    token_version=0,
    name="Priya",
    role_id=None,
    entry_date=None,
    exp_offset=300,
    internal_key=TEST_INTERNAL_KEY,
    jwt_secret=TEST_JWT_SECRET,
    request_id="req_test_1",
):
    payload = {
        "userId": user_id,
        "role": role,
        "studentId": student_id,
        "professorId": professor_id,
        "tokenVersion": token_version,
        "name": name,
        "exp": int(time.time()) + exp_offset,
    }
    if role_id is not None:
        payload["roleId"] = role_id
    if entry_date is not None:
        payload["entryDate"] = entry_date
    token = make_jwt(payload, secret=jwt_secret)
    headers = {
        "Authorization": f"Bearer {token}",
        "X-Request-Id": request_id,
    }
    if internal_key is not None:
        headers["X-Internal-Key"] = internal_key
    return headers, token


def load_main(cloud_executor=None, local_executor=None, local_llm=None, enable_local=False):
    config.APP_TIMEZONE = ""
    config.INTERNAL_API_SECRET = TEST_INTERNAL_KEY
    config.JWT_SECRET = TEST_JWT_SECRET
    config.ENABLE_LOCAL_LLM = enable_local

    executors_dict = {
        "cloud": cloud_executor,
        "local": local_executor,
        "cloud_llm": None,
        "local_llm": local_llm,
        "prompt": None,
    }

    with patch.object(agent_factory, "create_agent_executor", return_value=executors_dict):
        if "main" in sys.modules:
            main = importlib.reload(sys.modules["main"])
        else:
            import main
    return main


class TestC1RealLangChainCallback(unittest.TestCase):
    def test_timing_callback_inherits_real_base_and_raises_through_callback_manager(self):
        main = load_main(cloud_executor=MagicMock())
        self.assertTrue(issubclass(main.TimingCallbackHandler, BaseCallbackHandler))
        self.assertTrue(main.TimingCallbackHandler.raise_error)

        cb = main.TimingCallbackHandler(
            user_identity={"userId": 1, "role": "Student", "studentId": 5, "professorId": None}
        )
        manager = CallbackManager(handlers=[cb])

        # Student attempting professor tool MUST propagate GroundingException via real CallbackManager
        with self.assertRaises(main.GroundingException):
            manager.on_tool_start({"name": "get_students_in_class"}, "{'class_id': 1}")

        # Student attempting another student's ID MUST propagate GroundingException
        with self.assertRaises(main.GroundingException):
            manager.on_tool_start({"name": "get_student_performance"}, "{'student_id': 99}")

        # Unknown unlisted tool MUST be rejected (deny-by-default)
        with self.assertRaises(main.GroundingException):
            manager.on_tool_start({"name": "dangerous_admin_tool"}, "{}")

        # Valid student ID passes and logs [ID Verified]
        manager.on_tool_start({"name": "get_student_performance"}, "{'student_id': '5'}", inputs=None)
        self.assertEqual(cb.logic_trace_steps[-1], "[ID Verified] -> [Tool: get_student_performance]")

        # General tool passes and does NOT falsely log [ID Verified]
        manager.on_tool_start({"name": "search_courses"}, "C++")
        self.assertEqual(cb.logic_trace_steps[-1], "[Tool: search_courses]")

    def test_real_structured_tool_blocked_before_execution(self):
        main = load_main(cloud_executor=MagicMock())
        executed = []

        def secret_roster(class_id: int) -> str:
            """Return roster for a class."""
            executed.append(class_id)
            return "secret student data"

        t = StructuredTool.from_function(secret_roster, name="get_students_in_class")
        cb = main.TimingCallbackHandler(
            user_identity={"userId": 1, "role": "Student", "studentId": 5, "professorId": None}
        )

        with self.assertRaises(main.GroundingException):
            t.invoke({"class_id": 42}, config={"callbacks": [cb]})
        self.assertEqual(executed, [])


class TestC2C3AuthAndHeaderForwarding(unittest.TestCase):
    def test_config_startup_validation_outside_test_mode(self):
        base_env = {
            "APP_ENV": "production",
            "NODE_ENV": "production",
            "AZURE_OPENAI_API_KEY": "test-key",
            "AZURE_OPENAI_ENDPOINT": "https://example.openai.azure.com",
            "AZURE_OPENAI_DEPLOYMENT_NAME": "test-deploy",
            "NODE_API_BASE_URL": "http://127.0.0.1:3001",
            "INTERNAL_API_SECRET": "",
            "JWT_SECRET": "jwt-sec",
        }
        with patch.dict(os.environ, base_env, clear=False):
            with self.assertRaises(ValueError):
                importlib.reload(config)

        missing_jwt_env = dict(base_env, INTERNAL_API_SECRET="internal-sec", JWT_SECRET="")
        with patch.dict(os.environ, missing_jwt_env, clear=False):
            with self.assertRaises(ValueError):
                importlib.reload(config)

        # Unset APP_ENV/NODE_ENV must also fail closed when secrets are missing
        unset_env = dict(base_env, APP_ENV="", NODE_ENV="", INTERNAL_API_SECRET="", JWT_SECRET="")
        with patch.dict(os.environ, unset_env, clear=False):
            with self.assertRaises(ValueError):
                importlib.reload(config)

        ok_env = dict(base_env, INTERNAL_API_SECRET="internal-sec", JWT_SECRET="jwt-sec")
        with patch.dict(os.environ, ok_env, clear=False):
            reloaded = importlib.reload(config)
            self.assertFalse(reloaded.ENABLE_LOCAL_LLM)
            self.assertEqual(reloaded.HOST, "127.0.0.1")
            self.assertFalse(reloaded.simulate_failover_enabled())
            self.assertFalse(reloaded.agent_verbose_enabled())

        # Restore test config
        with patch.dict(
            os.environ,
            {
                "APP_ENV": "test",
                "NODE_ENV": "test",
                "INTERNAL_API_SECRET": TEST_INTERNAL_KEY,
                "JWT_SECRET": TEST_JWT_SECRET,
            },
            clear=False,
        ):
            importlib.reload(config)

    def test_ask_rejects_missing_and_invalid_auth(self):
        cloud = MagicMock()
        cloud.invoke.return_value = {"output": "ok"}
        main = load_main(cloud_executor=cloud)
        client = TestClient(main.app)

        # Missing both headers -> 401
        r = client.post("/ask", json={"query": "Hi"})
        self.assertEqual(r.status_code, 401)

        # Missing X-Internal-Key -> 401
        headers, _ = make_auth_headers(internal_key=None)
        r = client.post("/ask", json={"query": "Hi"}, headers=headers)
        self.assertEqual(r.status_code, 401)

        # Wrong X-Internal-Key -> 401
        headers, _ = make_auth_headers(internal_key="wrong-key")
        r = client.post("/ask", json={"query": "Hi"}, headers=headers)
        self.assertEqual(r.status_code, 401)

        # Missing Authorization header -> 401
        r = client.post("/ask", json={"query": "Hi"}, headers={"X-Internal-Key": TEST_INTERNAL_KEY})
        self.assertEqual(r.status_code, 401)

        # Non-Bearer scheme -> 401
        _, tok = make_auth_headers()
        r = client.post(
            "/ask",
            json={"query": "Hi"},
            headers={"X-Internal-Key": TEST_INTERNAL_KEY, "Authorization": f"Basic {tok}"},
        )
        self.assertEqual(r.status_code, 401)

        # Expired JWT -> 401
        headers, _ = make_auth_headers(exp_offset=-10)
        r = client.post("/ask", json={"query": "Hi"}, headers=headers)
        self.assertEqual(r.status_code, 401)

        # Wrong algorithm (none) -> 401
        none_tok = make_jwt({"userId": 1, "role": "Student", "studentId": 5, "exp": int(time.time()) + 300}, alg="none")
        r = client.post(
            "/ask",
            json={"query": "Hi"},
            headers={"X-Internal-Key": TEST_INTERNAL_KEY, "Authorization": f"Bearer {none_tok}"},
        )
        self.assertEqual(r.status_code, 401)

        # Wrong algorithm (HS384) -> 401
        hs384_tok = make_jwt({"userId": 1, "role": "Student", "studentId": 5, "exp": int(time.time()) + 300}, alg="HS384")
        r = client.post(
            "/ask",
            json={"query": "Hi"},
            headers={"X-Internal-Key": TEST_INTERNAL_KEY, "Authorization": f"Bearer {hs384_tok}"},
        )
        self.assertEqual(r.status_code, 401)

        # Wrong signature secret -> 401
        headers, _ = make_auth_headers(jwt_secret="attacker-secret")
        r = client.post("/ask", json={"query": "Hi"}, headers=headers)
        self.assertEqual(r.status_code, 401)

        # Inconsistent role/roleId -> 401
        headers, _ = make_auth_headers(role="Student", role_id=2, student_id=5)
        r = client.post("/ask", json={"query": "Hi"}, headers=headers)
        self.assertEqual(r.status_code, 401)

        cloud.invoke.assert_not_called()

    def test_spoofed_body_user_identity_is_ignored_and_headers_forwarded(self):
        captured_headers = {}

        def fake_invoke(payload, config=None):
            # Inside request execution, api_service.get_data must carry BOTH auth headers + request id
            mock_resp = MagicMock()
            mock_resp.text = '{"ok": true}'
            mock_resp.raise_for_status.return_value = None
            with patch("tools.api_service.requests.get", return_value=mock_resp) as mock_get:
                res_text = api_service.get_data("/api/students/5/schedule")
                self.assertEqual(res_text, '{"ok": true}')
                captured_headers.update(mock_get.call_args.kwargs["headers"])
            return {"output": "Checked."}

        cloud = MagicMock()
        cloud.invoke.side_effect = fake_invoke
        main = load_main(cloud_executor=cloud)
        client = TestClient(main.app)

        headers, jwt_tok = make_auth_headers(
            user_id=7,
            role="Student",
            student_id=5,
            professor_id=None,
            name="RealStudent",
            request_id="req_fwd_99",
        )
        spoofed_body = {
            "query": "What is my schedule?",
            "user_identity": {
                "userId": 999,
                "role": "Professor",
                "professorId": 999,
                "name": "EvilProf",
            },
        }

        r = client.post("/ask", json=spoofed_body, headers=headers)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["metadata"]["grounding_status"], "verified")

        passed_payload = cloud.invoke.call_args[0][0]
        self.assertEqual(passed_payload["name"], "RealStudent")
        self.assertIn("Role: Student", passed_payload["context"])
        self.assertIn("student_id: 5", passed_payload["context"])
        self.assertNotIn("EvilProf", passed_payload["context"])
        self.assertNotIn("professor_id: 999", passed_payload["context"])

        # Outbound forwarding verified
        self.assertEqual(captured_headers["X-Internal-Key"], TEST_INTERNAL_KEY)
        self.assertEqual(captured_headers["Authorization"], f"Bearer {jwt_tok}")
        self.assertEqual(captured_headers["X-Request-Id"], "req_fwd_99")

        # ContextVar reset after request finishes (no cross-request leak)
        mock_resp = MagicMock()
        mock_resp.text = "{}"
        mock_resp.raise_for_status.return_value = None
        with patch("tools.api_service.requests.get", return_value=mock_resp) as mock_get:
            api_service.get_data("/api/semesters/current")
            after_headers = mock_get.call_args.kwargs["headers"]
            self.assertNotIn("Authorization", after_headers)
            self.assertNotIn("X-Request-Id", after_headers)

    def test_api_service_rejects_invalid_endpoints_and_hides_error_body(self):
        self.assertTrue(api_service.get_data("http://evil.com/steal").startswith("Error:"))
        self.assertTrue(api_service.get_data("//evil.com/steal").startswith("Error:"))
        self.assertTrue(api_service.get_data("/api/../admin").startswith("Error:"))

        import requests as req_lib
        http_err_resp = MagicMock()
        http_err_resp.status_code = 403
        http_err_resp.text = "SECRET INTERNAL STACK TRACE"
        http_err = req_lib.exceptions.HTTPError(response=http_err_resp)
        with patch("tools.api_service.requests.get", side_effect=http_err):
            out = api_service.get_data("/api/students/1")
            self.assertTrue(out.startswith("Error:"))
            self.assertNotIn("SECRET INTERNAL STACK TRACE", out)

        with patch("tools.api_service.requests.get", side_effect=RuntimeError("boom")):
            out = api_service.get_data("/api/students/1")
            self.assertTrue(out.startswith("Error:"))
            self.assertNotIn("boom", out)


class TestH1H6H7H8H9SecurityAndBounds(unittest.TestCase):
    def test_ask_agent_is_sync_not_coroutine(self):
        main = load_main(cloud_executor=MagicMock())
        self.assertFalse(inspect.iscoroutinefunction(main.ask_agent))

    def test_query_model_bounds_and_extra_forbid(self):
        main = load_main(cloud_executor=MagicMock())
        with self.assertRaises(ValidationError):
            main.Query(query="")
        with self.assertRaises(ValidationError):
            main.Query(query="a" * 2001)
        with self.assertRaises(ValidationError):
            main.Query(query="Hi", unexpected_field="nope")

    def test_per_role_tool_allowlists_and_closure_id_binding(self):
        student_tools = agent_factory.build_tools_for_identity(
            {"userId": 1, "role": "Student", "studentId": 42, "professorId": None}
        )
        student_names = {t.name for t in student_tools}
        self.assertIn("get_student_schedule", student_names)
        self.assertIn("get_student_performance", student_names)
        self.assertIn("search_courses", student_names)
        self.assertNotIn("get_professor_schedule", student_names)
        self.assertNotIn("get_professor_classes", student_names)
        self.assertNotIn("get_students_in_class", student_names)

        # LLM-facing schema MUST NOT expose student_id
        sched_tool = next(t for t in student_tools if t.name == "get_student_schedule")
        self.assertNotIn("student_id", sched_tool.args_schema.__fields__)

        # Invoking closure binds student_id=42 even if caller tries to pass student_id=999
        with patch("core.agent_factory._fetch_student_schedule", return_value="ok") as mock_fetch:
            sched_tool.invoke({"day": "Monday", "student_id": 999})
            mock_fetch.assert_called_once_with(42, day="Monday")

        prof_tools = agent_factory.build_tools_for_identity(
            {"userId": 2, "role": "Professor", "studentId": None, "professorId": 7}
        )
        prof_names = {t.name for t in prof_tools}
        self.assertIn("get_professor_schedule", prof_names)
        self.assertIn("get_professor_classes", prof_names)
        self.assertIn("get_students_in_class", prof_names)
        self.assertNotIn("get_student_schedule", prof_names)
        self.assertNotIn("get_student_placements", prof_names)
        prof_sched = next(t for t in prof_tools if t.name == "get_professor_schedule")
        self.assertNotIn("professor_id", prof_sched.args_schema.__fields__)
        with patch("core.agent_factory._fetch_professor_schedule", return_value="ok") as mock_fetch_prof:
            prof_sched.invoke({"day": "Tuesday", "professor_id": 999})
            mock_fetch_prof.assert_called_once_with(7, day="Tuesday")

        # Unknown role binds NO privileged tools
        unknown_tools = agent_factory.build_tools_for_identity(
            {"userId": 3, "role": "Unknown", "studentId": 42, "professorId": 7}
        )
        unknown_names = {t.name for t in unknown_tools}
        self.assertEqual(
            unknown_names,
            {"search_courses", "get_course_details", "get_class_schedule", "get_current_semester"},
        )

    def test_agent_factory_bounds_and_verbose_false(self):
        fake_cloud_llm = MagicMock()
        fake_local_llm = MagicMock()
        with patch("core.agent_factory.AzureChatOpenAI", return_value=fake_cloud_llm) as mock_azure, \
             patch("core.agent_factory.ChatOpenAI", return_value=fake_local_llm) as mock_local, \
             patch("core.agent_factory.create_tool_calling_agent", return_value=MagicMock()), \
             patch("core.agent_factory.AgentExecutor", return_value=MagicMock()) as mock_exec, \
             patch.object(config, "ENABLE_LOCAL_LLM", True):
            res = agent_factory.create_agent_executor()
            self.assertEqual(mock_azure.call_args.kwargs["timeout"], config.CLOUD_LLM_TIMEOUT)
            self.assertEqual(mock_azure.call_args.kwargs["max_retries"], 1)
            self.assertEqual(mock_azure.call_args.kwargs["max_tokens"], config.LLM_MAX_TOKENS)
            self.assertEqual(mock_local.call_args.kwargs["timeout"], config.LOCAL_LLM_TIMEOUT)
            self.assertEqual(mock_local.call_args.kwargs["max_retries"], 0)
            self.assertEqual(mock_local.call_args.kwargs["max_tokens"], config.LLM_MAX_TOKENS)
            self.assertFalse(mock_exec.call_args.kwargs["verbose"])
            self.assertEqual(mock_exec.call_args.kwargs["max_execution_time"], config.AGENT_MAX_EXECUTION_TIME)
            self.assertIsNotNone(res["cloud_llm"])
            self.assertIsNotNone(res["local_llm"])

    def test_parse_tool_inputs_empty_kwargs_and_fail_closed(self):
        main = load_main(cloud_executor=MagicMock())
        # Empty kwargs dict MUST NOT shadow input_str
        parsed = main._parse_tool_inputs("{'student_id': 12}", {})
        self.assertEqual(parsed, {"student_id": 12})

        # Unparseable non-empty string fails closed by default
        with self.assertRaises(main.GroundingException):
            main._parse_tool_inputs("not valid json or dict", None)

    def test_raw_json_fallback_blocked_on_mismatch_no_int_none_and_local_only(self):
        main = load_main(cloud_executor=MagicMock())
        student_identity = {"userId": 1, "role": "Student", "studentId": 5, "professorId": None}
        scoped_tools = agent_factory.build_tools_for_identity(student_identity)
        tool_map = {t.name: t for t in scoped_tools}

        # 1) Student raw JSON with wrong student_id -> GroundingException (NOT silently overwritten)
        cb = main.TimingCallbackHandler(user_identity=student_identity)
        with self.assertRaises(main.GroundingException):
            main._execute_local_raw_fallback(
                res={"output": '{"name": "get_student_schedule", "arguments": {"student_id": 99}}'},
                agent=MagicMock(),
                local_llm=MagicMock(),
                scoped_tool_map=tool_map,
                user_identity=student_identity,
                query_text="schedule",
                user_context="ctx",
                name="Priya",
                cb=cb,
                request_id="r1",
            )

        # 2) Student raw JSON with professor_id=99 -> GroundingException (NO int(None) TypeError crash!)
        cb2 = main.TimingCallbackHandler(user_identity=student_identity)
        with self.assertRaises(main.GroundingException):
            main._execute_local_raw_fallback(
                res={"output": '{"name": "search_courses", "arguments": {"query": "CS", "professor_id": 99}}'},
                agent=MagicMock(),
                local_llm=MagicMock(),
                scoped_tool_map=tool_map,
                user_identity=student_identity,
                query_text="courses",
                user_context="ctx",
                name="Priya",
                cb=cb2,
                request_id="r2",
            )

        # 3) Student raw JSON general tool does NOT falsely log [ID Verified] and uses local_llm synthesis
        mock_synth = MagicMock()
        mock_synth.invoke.return_value = AIMessage(content="Found CS101.")
        cb3 = main.TimingCallbackHandler(user_identity=student_identity)
        with patch("tools.general_tools.get_data", return_value='[{"course": "CS101"}]'):
            out = main._execute_local_raw_fallback(
                res={"output": '{"name": "search_courses", "arguments": {"query": "CS101"}}'},
                agent=MagicMock(),
                local_llm=mock_synth,
                scoped_tool_map=tool_map,
                user_identity=student_identity,
                query_text="Search CS101",
                user_context="ctx",
                name="Priya",
                cb=cb3,
                request_id="r3",
            )
        self.assertEqual(out["output"], "Found CS101.")
        self.assertEqual(cb3.logic_trace_steps, ["[Tool: search_courses]"])
        mock_synth.invoke.assert_called_once()

        # 3b) Student raw JSON with MATCHING student_id pops student_id, executes closure, and logs [ID Verified]
        mock_synth_ok = MagicMock()
        mock_synth_ok.invoke.return_value = AIMessage(content="Monday 9am.")
        cb3b = main.TimingCallbackHandler(user_identity=student_identity)
        with patch("core.agent_factory._fetch_student_schedule", return_value='[{"day": "Monday"}]') as mock_sched:
            out_ok = main._execute_local_raw_fallback(
                res={"output": '{"name": "get_student_schedule", "arguments": {"student_id": 5, "day": "Monday"}}'},
                agent=MagicMock(),
                local_llm=mock_synth_ok,
                scoped_tool_map=tool_map,
                user_identity=student_identity,
                query_text="My Monday schedule",
                user_context="ctx",
                name="Priya",
                cb=cb3b,
                request_id="r3b",
            )
        self.assertEqual(out_ok["output"], "Monday 9am.")
        mock_sched.assert_called_once_with(5, day="Monday")
        self.assertEqual(cb3b.logic_trace_steps, ["[ID Verified] -> [Tool: get_student_schedule]"])

        # 3c) Tool invocation error in raw-JSON fallback is caught safely
        mock_synth_err = MagicMock()
        mock_synth_err.invoke.return_value = AIMessage(content="Could not fetch right now.")
        cb3c = main.TimingCallbackHandler(user_identity=student_identity)
        with patch("core.agent_factory._fetch_student_schedule", side_effect=RuntimeError("boom")):
            out_err = main._execute_local_raw_fallback(
                res={"output": '{"name": "get_student_schedule", "arguments": {"day": "Monday"}}'},
                agent=MagicMock(),
                local_llm=mock_synth_err,
                scoped_tool_map=tool_map,
                user_identity=student_identity,
                query_text="My Monday schedule",
                user_context="ctx",
                name="Priya",
                cb=cb3c,
                request_id="r3c",
            )
        self.assertEqual(out_err["output"], "Could not fetch right now.")
        self.assertIn("Error: Unable to retrieve", mock_synth_err.invoke.call_args[0][0][1][1])

        # 4) Cloud tier NEVER triggers raw-JSON fallback
        cloud = MagicMock()
        cloud.invoke.return_value = {"output": '{"name": "search_courses", "arguments": {"query": "CS101"}}'}
        main_cloud = load_main(cloud_executor=cloud, local_executor=None, enable_local=False)
        client = TestClient(main_cloud.app)
        headers, _ = make_auth_headers()
        with patch("tools.general_tools.get_data") as mock_get_data:
            r = client.post("/ask", json={"query": "Search CS101"}, headers=headers)
            self.assertEqual(r.status_code, 200)
            mock_get_data.assert_not_called()

    def test_simulate_failover_disabled_by_default_and_in_production(self):
        local = MagicMock()
        local.invoke.return_value = {"output": "Served locally."}
        cloud = MagicMock()
        cloud.invoke.return_value = {"output": "Served by cloud."}
        main = load_main(cloud_executor=cloud, local_executor=local, enable_local=True)
        client = TestClient(main.app)
        headers, _ = make_auth_headers()

        # Default: SIMULATE_FAILOVER does NOT force failover
        r = client.post("/ask", json={"query": "Hi SIMULATE_FAILOVER"}, headers=headers)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["metadata"]["tier"], "local")
        self.assertFalse(r.json()["metadata"]["escalated"])
        cloud.invoke.assert_not_called()

        # Even if ENABLE_SIMULATE_FAILOVER=true, production ignores it
        with patch.dict(os.environ, {"ENABLE_SIMULATE_FAILOVER": "true", "NODE_ENV": "production"}, clear=False):
            self.assertFalse(config.simulate_failover_enabled())
            r2 = client.post("/ask", json={"query": "Hi SIMULATE_FAILOVER"}, headers=headers)
            self.assertEqual(r2.status_code, 200)
            self.assertEqual(r2.json()["metadata"]["tier"], "local")
            cloud.invoke.assert_not_called()


class TestAiAgentObservabilityAndScope(unittest.TestCase):
    def test_health_cloud_ready_true_and_false(self):
        main_ready = load_main(cloud_executor=MagicMock())
        health_ok = main_ready.health_check()
        self.assertEqual(health_ok["status"], "ok")
        self.assertTrue(health_ok["cloud_ready"])
        self.assertIn("python_rss_mb", health_ok)

        main_degraded = load_main(cloud_executor=None)
        health_deg = main_degraded.health_check()
        self.assertEqual(health_deg["status"], "degraded")
        self.assertFalse(health_deg["cloud_ready"])

    def test_ask_agent_returns_error_metadata_on_cloud_exception(self):
        failing_cloud = MagicMock()
        failing_cloud.invoke.side_effect = RuntimeError("Azure 429")
        main = load_main(cloud_executor=failing_cloud)
        client = TestClient(main.app)
        headers, _ = make_auth_headers()

        r = client.post("/ask", json={"query": "What is my schedule?"}, headers=headers)
        self.assertEqual(r.status_code, 200)
        body = r.json()
        self.assertTrue(body["metadata"]["error"])
        self.assertEqual(body["metadata"]["error_type"], "RuntimeError")
        self.assertEqual(body["metadata"]["grounding_status"], "error")

    def test_ask_agent_returns_error_metadata_when_uninitialized(self):
        main = load_main(cloud_executor=None)
        client = TestClient(main.app)
        headers, _ = make_auth_headers()

        r = client.post("/ask", json={"query": "Hello"}, headers=headers)
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.json()["metadata"]["error"])
        self.assertEqual(r.json()["metadata"]["error_type"], "AgentNotInitialized")

    def test_off_topic_blocked_without_calling_llm(self):
        cloud = MagicMock()
        main = load_main(cloud_executor=cloud)
        client = TestClient(main.app)
        headers, _ = make_auth_headers()

        for prompt in [
            "Write a C++ program for binary search",
            "Write an essay on climate change",
            "Give me python code to sort a list",
            "Explain C++ pointers with code",
        ]:
            r = client.post("/ask", json={"query": prompt}, headers=headers)
            self.assertEqual(r.status_code, 200)
            self.assertEqual(r.json()["metadata"]["grounding_status"], "out_of_scope")
            self.assertEqual(r.json()["metadata"]["tier"], "guardrail")
            self.assertIn("Campus Copilot", r.json()["response"])

        cloud.invoke.assert_not_called()

    def test_extract_raw_tool_call_handles_fenced_json(self):
        main = load_main(cloud_executor=MagicMock())
        fenced = '```json\n{"name": "get_student_placements", "parameters": {"student_id": 4}}\n```'
        parsed = main._extract_raw_tool_call(fenced)
        self.assertEqual(parsed, ("get_student_placements", {"student_id": 4}))


class TestM6TracingAndOpenAPIDocs(unittest.TestCase):
    def _assert_uuid4(self, value):
        self.assertIsInstance(value, str)
        parsed = uuid.UUID(value)
        self.assertEqual(parsed.version, 4)
        self.assertEqual(str(parsed), value)

    def test_sanitize_request_id_validates_and_generates_uuid4(self):
        self.assertEqual(auth.sanitize_request_id("req_valid.1-2_ABC"), "req_valid.1-2_ABC")
        self.assertEqual(auth.sanitize_request_id("a" * 64), "a" * 64)

        for bad in [
            None,
            "",
            "   ",
            "bad id",
            "bad\tid",
            "bad\rid",
            "bad\nid",
            "bad\r\nid",
            "valid\n",
            " valid ",
            "a" * 65,
            "bad/slash",
            "bad;semi",
        ]:
            result = auth.sanitize_request_id(bad)
            self._assert_uuid4(result)
            self.assertNotEqual(result, "-")

    def test_valid_request_id_echoed_on_routes_and_errors(self):
        cloud = MagicMock()
        cloud.invoke.return_value = {"output": "All good."}
        main = load_main(cloud_executor=cloud)
        client = TestClient(main.app, raise_server_exceptions=False)
        req_id = "trace_valid.123-abc"

        # /
        r_root = client.get("/", headers={"X-Request-Id": req_id})
        self.assertEqual(r_root.status_code, 200)
        self.assertEqual(r_root.headers.get("X-Request-Id"), req_id)

        # /health
        r_health = client.get("/health", headers={"X-Request-Id": req_id})
        self.assertEqual(r_health.status_code, 200)
        self.assertEqual(r_health.headers.get("X-Request-Id"), req_id)

        # /ask (200)
        headers, _ = make_auth_headers(request_id=req_id)
        r_ask = client.post("/ask", json={"query": "What is my schedule?"}, headers=headers)
        self.assertEqual(r_ask.status_code, 200)
        self.assertEqual(r_ask.headers.get("X-Request-Id"), req_id)

        # /ask (401)
        r_401 = client.post("/ask", json={"query": "Hi"}, headers={"X-Request-Id": req_id})
        self.assertEqual(r_401.status_code, 401)
        self.assertEqual(r_401.headers.get("X-Request-Id"), req_id)

        # /ask (422)
        r_422 = client.post("/ask", json={"query": ""}, headers=headers)
        self.assertEqual(r_422.status_code, 422)
        self.assertEqual(r_422.headers.get("X-Request-Id"), req_id)

        # /ask (500 via global_exception_handler)
        with patch.object(main, "is_off_topic_request", side_effect=RuntimeError("boom")):
            r_500 = client.post("/ask", json={"query": "What is my schedule?"}, headers=headers)
        self.assertEqual(r_500.status_code, 500)
        self.assertEqual(r_500.headers.get("X-Request-Id"), req_id)

    def test_invalid_or_missing_request_id_replaced_and_forwarded_to_api_service(self):
        captured_headers = []

        def fake_invoke(payload, config=None):
            mock_resp = MagicMock()
            mock_resp.text = '{"ok": true}'
            mock_resp.raise_for_status.return_value = None
            with patch("tools.api_service.requests.get", return_value=mock_resp) as mock_get:
                api_service.get_data("/api/semesters/current")
                captured_headers.append(dict(mock_get.call_args.kwargs["headers"]))
            return {"output": "Checked."}

        cloud = MagicMock()
        cloud.invoke.side_effect = fake_invoke
        main = load_main(cloud_executor=cloud)
        client = TestClient(main.app, raise_server_exceptions=False)

        # Missing X-Request-Id on /ask
        headers_missing, _ = make_auth_headers()
        headers_missing.pop("X-Request-Id", None)
        r_missing = client.post("/ask", json={"query": "What is my schedule?"}, headers=headers_missing)
        self.assertEqual(r_missing.status_code, 200)
        gen_missing = r_missing.headers.get("X-Request-Id")
        self._assert_uuid4(gen_missing)
        self.assertEqual(captured_headers[-1]["X-Request-Id"], gen_missing)

        # Invalid X-Request-Id (whitespace inside & >64 chars)
        for bad_id in ["bad id with spaces", "x" * 65, "bad/id$!"]:
            headers_bad, _ = make_auth_headers(request_id=bad_id)
            r_bad = client.post("/ask", json={"query": "What is my schedule?"}, headers=headers_bad)
            self.assertEqual(r_bad.status_code, 200)
            gen_bad = r_bad.headers.get("X-Request-Id")
            self._assert_uuid4(gen_bad)
            self.assertNotEqual(gen_bad, bad_id)
            self.assertEqual(captured_headers[-1]["X-Request-Id"], gen_bad)

        # Invalid X-Request-Id on 500 keeps consistent UUID4 across middleware log and response
        with patch.object(main, "is_off_topic_request", side_effect=RuntimeError("boom")), \
             patch.object(main, "log_json") as mock_log:
            r_500 = client.get("/health", headers={"X-Request-Id": "bad id"})
            self.assertEqual(r_500.status_code, 200)
            self._assert_uuid4(r_500.headers.get("X-Request-Id"))

            headers_bad_500, _ = make_auth_headers(request_id="x" * 65)
            r_ask_500 = client.post("/ask", json={"query": "What is my schedule?"}, headers=headers_bad_500)
            self.assertEqual(r_ask_500.status_code, 500)
            gen_500 = r_ask_500.headers.get("X-Request-Id")
            self._assert_uuid4(gen_500)
            error_calls = [c for c in mock_log.call_args_list if c.args[1] == "ai_agent_unhandled_exception"]
            self.assertEqual(len(error_calls), 1)
            self.assertEqual(error_calls[0].kwargs["request_id"], gen_500)

        # Direct api_service call sanitizes invalid contextvar request_id
        tokens = api_service.set_request_context(jwt_token="tok", request_id="bad\r\nid")
        try:
            mock_resp = MagicMock()
            mock_resp.text = "{}"
            mock_resp.raise_for_status.return_value = None
            with patch("tools.api_service.requests.get", return_value=mock_resp) as mock_get:
                api_service.get_data("/api/semesters/current")
                fwd_id = mock_get.call_args.kwargs["headers"]["X-Request-Id"]
                self._assert_uuid4(fwd_id)
        finally:
            api_service.reset_request_context(tokens)

    def test_production_mode_disables_openapi_docs(self):
        main = load_main(cloud_executor=MagicMock())
        for env_patch in (
            {"APP_ENV": "production", "NODE_ENV": "development"},
            {"APP_ENV": "development", "NODE_ENV": "production"},
        ):
            with patch.dict(os.environ, env_patch, clear=False):
                prod_app = main.create_app()
            client = TestClient(prod_app)
            for path in ("/docs", "/redoc", "/openapi.json"):
                r = client.get(path, headers={"X-Request-Id": "prod_docs_check"})
                self.assertEqual(r.status_code, 404, f"Expected 404 for {path} with {env_patch}")
                self.assertEqual(r.headers.get("X-Request-Id"), "prod_docs_check")

        with patch.dict(os.environ, {"APP_ENV": "test", "NODE_ENV": "test"}, clear=False):
            dev_app = main.create_app()
        dev_client = TestClient(dev_app)
        for path in ("/docs", "/redoc", "/openapi.json"):
            r = dev_client.get(path)
            self.assertEqual(r.status_code, 200, f"Expected 200 for {path} in test mode")
            self._assert_uuid4(r.headers.get("X-Request-Id"))


if __name__ == "__main__":
    unittest.main()
