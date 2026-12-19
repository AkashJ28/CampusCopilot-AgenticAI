import os
from dotenv import load_dotenv

load_dotenv()


AZURE_OPENAI_API_KEY = os.getenv("AZURE_OPENAI_API_KEY")
AZURE_OPENAI_ENDPOINT = os.getenv("AZURE_OPENAI_ENDPOINT")
AZURE_OPENAI_DEPLOYMENT_NAME = os.getenv("AZURE_OPENAI_DEPLOYMENT_NAME")
AZURE_OPENAI_API_VERSION = os.getenv("AZURE_OPENAI_API_VERSION", "2024-02-01")

NODE_API_BASE_URL = os.getenv("NODE_API_BASE_URL", "http://localhost:3001").rstrip("/")
INTERNAL_API_SECRET = os.getenv("INTERNAL_API_SECRET", "")

# Hybrid Edge vs Cloud-Only toggle (defaults to true for local laptop hybrid routing)
ENABLE_LOCAL_LLM = os.getenv("ENABLE_LOCAL_LLM", "true").strip().lower() in ("1", "true", "yes", "on")
OLLAMA_BASE_URL = os.getenv("OLLAMA_BASE_URL", "http://localhost:11434/v1")
OLLAMA_MODEL = os.getenv("OLLAMA_MODEL", "qwen2.5-coder:7b")
LOCAL_LLM_TIMEOUT = float(os.getenv("LOCAL_LLM_TIMEOUT", "10"))

PORT = int(os.getenv("PORT", "8000"))


if not all([AZURE_OPENAI_API_KEY, AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_DEPLOYMENT_NAME]):
    raise ValueError("One or more Azure OpenAI environment variables are missing. Please check your .env file.")

if not NODE_API_BASE_URL:
    raise ValueError("NODE_API_BASE_URL environment variable is missing. Please check your .env file.")
