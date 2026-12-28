import base64
import hashlib
import hmac
import json
import math
import re
import time
import uuid
from dataclasses import dataclass
from typing import Optional

from fastapi import HTTPException, Request

import config

_B64URL_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}\Z")
_CONTROL_CHARS_RE = re.compile(r"[\r\n\t\x00-\x1f\x7f]+")


@dataclass(frozen=True)
class AuthContext:
    user_identity: dict
    bearer_token: Optional[str]
    request_id: str


def is_valid_request_id(value: Optional[str]) -> bool:
    return isinstance(value, str) and bool(_REQUEST_ID_RE.fullmatch(value))


def sanitize_request_id(value: Optional[str]) -> str:
    if is_valid_request_id(value):
        return value
    return str(uuid.uuid4())


def sanitize_prompt_field(value: Optional[str], max_len: int = 100, default: str = "Unknown") -> str:
    if not isinstance(value, str):
        return default
    cleaned = _CONTROL_CHARS_RE.sub(" ", value).strip()
    if not cleaned:
        return default
    return cleaned[:max_len]


def parse_positive_int(value) -> Optional[int]:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        return value if value > 0 else None
    if isinstance(value, str):
        stripped = value.strip()
        if stripped.isascii() and stripped.isdigit():
            parsed = int(stripped)
            return parsed if parsed > 0 else None
    return None


def _parse_non_negative_int(value) -> Optional[int]:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    if isinstance(value, str):
        stripped = value.strip()
        if stripped.isascii() and stripped.isdigit():
            return int(stripped)
    return None


def _b64url_decode(segment: str) -> bytes:
    if not segment or not _B64URL_RE.match(segment):
        raise ValueError("Invalid base64url segment.")
    padding = "=" * (-len(segment) % 4)
    return base64.urlsafe_b64decode((segment + padding).encode("ascii"))


def _is_valid_numeric_claim(value) -> bool:
    return (
        not isinstance(value, bool)
        and isinstance(value, (int, float))
        and math.isfinite(value)
    )


def verify_internal_key(provided_key: Optional[str]) -> None:
    expected = getattr(config, "INTERNAL_API_SECRET", "") or ""
    if not expected:
        if config.is_test_mode():
            return
        raise HTTPException(
            status_code=503,
            detail="Internal authentication is not configured.",
        )

    if not provided_key or not isinstance(provided_key, str):
        raise HTTPException(status_code=401, detail="Missing internal authentication key.")

    if not hmac.compare_digest(provided_key.encode("utf-8"), expected.encode("utf-8")):
        raise HTTPException(status_code=401, detail="Invalid internal authentication key.")


def verify_hs256_jwt(token: str, secret: str) -> dict:
    if not isinstance(token, str) or not token or any(ch.isspace() for ch in token):
        raise HTTPException(status_code=401, detail="Invalid authorization token format.")

    parts = token.split(".")
    if len(parts) != 3:
        raise HTTPException(status_code=401, detail="Malformed authorization token.")

    header_b64, payload_b64, sig_b64 = parts

    try:
        header_bytes = _b64url_decode(header_b64)
        payload_bytes = _b64url_decode(payload_b64)
        signature_bytes = _b64url_decode(sig_b64)
        header = json.loads(header_bytes.decode("utf-8"))
        payload = json.loads(payload_bytes.decode("utf-8"))
    except Exception:
        raise HTTPException(status_code=401, detail="Malformed authorization token.")

    if not isinstance(header, dict) or not isinstance(payload, dict):
        raise HTTPException(status_code=401, detail="Malformed authorization token.")

    if header.get("alg") != "HS256":
        raise HTTPException(status_code=401, detail="Unsupported token algorithm.")

    typ = header.get("typ")
    if typ is not None and (not isinstance(typ, str) or typ.upper() != "JWT"):
        raise HTTPException(status_code=401, detail="Invalid token type.")

    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    expected_sig = hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest()
    if len(signature_bytes) != len(expected_sig) or not hmac.compare_digest(signature_bytes, expected_sig):
        raise HTTPException(status_code=401, detail="Invalid token signature.")

    now = time.time()
    exp = payload.get("exp")
    if not _is_valid_numeric_claim(exp):
        raise HTTPException(status_code=401, detail="Token missing valid expiration.")
    if exp <= now:
        raise HTTPException(status_code=401, detail="Token has expired.")

    nbf = payload.get("nbf")
    if nbf is not None:
        if not _is_valid_numeric_claim(nbf) or nbf > now:
            raise HTTPException(status_code=401, detail="Token is not yet valid.")

    iat = payload.get("iat")
    if iat is not None and not _is_valid_numeric_claim(iat):
        raise HTTPException(status_code=401, detail="Token has invalid issued-at claim.")

    return payload


def extract_bearer_token(authorization_header: Optional[str]) -> Optional[str]:
    if not authorization_header or not isinstance(authorization_header, str):
        return None
    parts = authorization_header.strip().split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        raise HTTPException(status_code=401, detail="Authorization header must use Bearer scheme.")
    token = parts[1].strip()
    if not token or any(ch.isspace() for ch in token):
        raise HTTPException(status_code=401, detail="Invalid Bearer token format.")
    return token


def build_verified_identity(claims: dict) -> dict:
    user_id = parse_positive_int(claims.get("userId"))
    if user_id is None:
        raise HTTPException(status_code=401, detail="Token missing valid userId claim.")

    raw_role = claims.get("role")
    role_id_raw = claims.get("roleId")
    role_id = parse_positive_int(role_id_raw) if role_id_raw is not None else None
    if role_id_raw is not None and role_id is None:
        raise HTTPException(status_code=401, detail="Token contains invalid roleId claim.")

    if raw_role is not None and not isinstance(raw_role, str):
        raise HTTPException(status_code=401, detail="Token contains invalid role claim.")

    role_clean = raw_role.strip() if isinstance(raw_role, str) else ""
    if role_clean == "Student":
        if role_id is not None and role_id != 1:
            raise HTTPException(status_code=401, detail="Token role and roleId mismatch.")
        role = "Student"
    elif role_clean == "Professor":
        if role_id is not None and role_id != 2:
            raise HTTPException(status_code=401, detail="Token role and roleId mismatch.")
        role = "Professor"
    elif not role_clean and role_id == 1:
        role = "Student"
    elif not role_clean and role_id == 2:
        role = "Professor"
    else:
        # Unknown/missing roles receive NO privileged tools (deny-by-default allowlist).
        role = "Unknown"

    student_id = parse_positive_int(claims.get("studentId")) if role == "Student" else None
    professor_id = parse_positive_int(claims.get("professorId")) if role == "Professor" else None

    if role == "Student" and claims.get("studentId") is not None and student_id is None:
        raise HTTPException(status_code=401, detail="Token contains invalid studentId claim.")
    if role == "Professor" and claims.get("professorId") is not None and professor_id is None:
        raise HTTPException(status_code=401, detail="Token contains invalid professorId claim.")

    token_version_raw = claims.get("tokenVersion")
    token_version = None
    if token_version_raw is not None:
        token_version = _parse_non_negative_int(token_version_raw)
        if token_version is None:
            raise HTTPException(status_code=401, detail="Token contains invalid tokenVersion claim.")

    entry_date = None
    if claims.get("entryDate") is not None:
        entry_date = sanitize_prompt_field(str(claims.get("entryDate")), max_len=32, default="")
        if not entry_date:
            entry_date = None

    return {
        "userId": user_id,
        "role": role,
        "roleId": role_id,
        "studentId": student_id,
        "professorId": professor_id,
        "tokenVersion": token_version,
        "name": sanitize_prompt_field(claims.get("name"), max_len=100, default="Unknown"),
        "entryDate": entry_date,
    }


def require_authenticated_request(request: Request) -> AuthContext:
    existing_request_id = getattr(request.state, "request_id", None)
    if is_valid_request_id(existing_request_id):
        request_id = existing_request_id
    else:
        request_id = sanitize_request_id(request.headers.get("x-request-id"))
        request.state.request_id = request_id
    verify_internal_key(request.headers.get("x-internal-key"))

    jwt_secret = getattr(config, "JWT_SECRET", "") or ""
    auth_header = request.headers.get("authorization")

    if not jwt_secret:
        if config.is_test_mode():
            return AuthContext(
                user_identity={
                    "userId": 0,
                    "role": "Unknown",
                    "roleId": None,
                    "studentId": None,
                    "professorId": None,
                    "tokenVersion": None,
                    "name": "Unknown",
                    "entryDate": None,
                },
                bearer_token=None,
                request_id=request_id,
            )
        raise HTTPException(
            status_code=503,
            detail="JWT authentication is not configured.",
        )

    bearer_token = extract_bearer_token(auth_header)
    if not bearer_token:
        raise HTTPException(status_code=401, detail="Missing Authorization Bearer token.")

    claims = verify_hs256_jwt(bearer_token, jwt_secret)
    verified_identity = build_verified_identity(claims)

    return AuthContext(
        user_identity=verified_identity,
        bearer_token=bearer_token,
        request_id=request_id,
    )
