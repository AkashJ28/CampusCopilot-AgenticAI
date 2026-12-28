import os
from dotenv import load_dotenv

load_dotenv()


def is_test_mode() -> bool:
    return (
        os.getenv("APP_ENV", "").strip().lower() == "test"
        or os.getenv("NODE_ENV", "").strip().lower() == "test"
    )


def is_production() -> bool:
    return (
        os.getenv("APP_ENV", "").strip().lower() == "production"
        or os.getenv("NODE_ENV", "").strip().lower() == "production"
    )


def simulate_failover_enabled() -> bool:
    return (
        os.getenv("ENABLE_SIMULATE_FAILOVER", "false").strip().lower() == "true"
        and not is_production()
    )


def agent_verbose_enabled() -> bool:
    return (
        os.getenv("AGENT_VERBOSE", "false").strip().lower() == "true"
        and not is_production()
    )


AZURE_OPENAI_API_KEY = os.getenv("AZURE_OPENAI_API_KEY")
AZURE_OPENAI_ENDPOINT = os.getenv("AZURE_OPENAI_ENDPOINT")
AZURE_OPENAI_DEPLOYMENT_NAME = os.getenv("AZURE_OPENAI_DEPLOYMENT_NAME")
AZURE_OPENAI_API_VERSION = os.getenv("AZURE_OPENAI_API_VERSION", "2024-02-01")

NODE_API_BASE_URL = os.getenv("NODE_API_BASE_URL", "http://localhost:3001").rstrip("/")
INTERNAL_API_SECRET = os.getenv("INTERNAL_API_SECRET", "").strip()
JWT_SECRET = os.getenv("JWT_SECRET", "")

# Default cloud-only; opt into local hybrid routing explicitly
ENABLE_LOCAL_LLM = os.getenv("ENABLE_LOCAL_LLM", "false").strip().lower() in ("1", "true", "yes", "on")
OLLAMA_BASE_URL = os.getenv("OLLAMA_BASE_URL", "http://localhost:11434/v1")
OLLAMA_MODEL = os.getenv("OLLAMA_MODEL", "qwen2.5-coder:7b")
LOCAL_LLM_TIMEOUT = float(os.getenv("LOCAL_LLM_TIMEOUT", "10"))
CLOUD_LLM_TIMEOUT = float(os.getenv("CLOUD_LLM_TIMEOUT", "30"))
LLM_MAX_TOKENS = int(os.getenv("LLM_MAX_TOKENS", "1024"))
AGENT_MAX_EXECUTION_TIME = float(os.getenv("AGENT_MAX_EXECUTION_TIME", "40"))
AGENT_MAX_ITERATIONS = int(os.getenv("AGENT_MAX_ITERATIONS", "5"))

HOST = os.getenv("HOST", "127.0.0.1")
PORT = int(os.getenv("PORT", "8000"))
APP_TIMEZONE = os.getenv("APP_TIMEZONE", "").strip()


if not is_test_mode():
    if not all([AZURE_OPENAI_API_KEY, AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_DEPLOYMENT_NAME]):
        raise ValueError("One or more Azure OpenAI environment variables are missing. Please check your .env file.")

    if not NODE_API_BASE_URL:
        raise ValueError("NODE_API_BASE_URL environment variable is missing. Please check your .env file.")

    if not INTERNAL_API_SECRET:
        raise ValueError("INTERNAL_API_SECRET environment variable is required outside test mode.")

    if not JWT_SECRET:
        raise ValueError("JWT_SECRET environment variable is required outside test mode.")
