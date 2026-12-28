from contextvars import ContextVar, Token
from typing import Optional, Tuple
import requests
import config
from auth import sanitize_request_id

NODE_API_URL = config.NODE_API_BASE_URL

_request_jwt_var: ContextVar[Optional[str]] = ContextVar("request_jwt", default=None)
_request_id_var: ContextVar[Optional[str]] = ContextVar("request_id", default=None)


def set_request_context(
    jwt_token: Optional[str],
    request_id: Optional[str] = None,
) -> Tuple[Token, Token]:
    jwt_tok = _request_jwt_var.set(jwt_token)
    req_tok = _request_id_var.set(request_id)
    return jwt_tok, req_tok


def reset_request_context(tokens: Tuple[Token, Token]) -> None:
    jwt_tok, req_tok = tokens
    _request_jwt_var.reset(jwt_tok)
    _request_id_var.reset(req_tok)


def get_data(endpoint: str, params: dict = None) -> str:
    """
    Centralized GET helper for the Node.js backend API.
    Forwards X-Internal-Key, per-request Authorization Bearer JWT, and X-Request-Id
    from contextvars so threadpool workers never leak credentials across requests.
    """
    if (
        not isinstance(endpoint, str)
        or not endpoint.startswith("/")
        or endpoint.startswith("//")
        or ".." in endpoint.split("/")
    ):
        return "Error: Invalid API endpoint."

    try:
        full_url = f"{NODE_API_URL}{endpoint}"
        headers = {}
        internal_secret = getattr(config, "INTERNAL_API_SECRET", "") or ""
        if internal_secret:
            headers["X-Internal-Key"] = internal_secret

        jwt_token = _request_jwt_var.get()
        if jwt_token:
            headers["Authorization"] = f"Bearer {jwt_token}"

        request_id = _request_id_var.get()
        if request_id and request_id != "-":
            headers["X-Request-Id"] = sanitize_request_id(request_id)

        response = requests.get(full_url, params=params, headers=headers, timeout=15)
        response.raise_for_status()

        return response.text

    except requests.exceptions.HTTPError as http_err:
        status_code = http_err.response.status_code if http_err.response is not None else "unknown"
        return f"Error: The API returned a {status_code} error."
    except requests.exceptions.RequestException:
        return "Error: Unable to connect to the backend API."
    except Exception:
        return "Error: An unexpected error occurred while calling the backend API."
