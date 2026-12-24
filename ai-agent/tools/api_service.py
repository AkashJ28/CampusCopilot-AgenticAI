import requests
import config

NODE_API_URL = config.NODE_API_BASE_URL


def get_data(endpoint: str, params: dict = None) -> str:
    """
    A centralized function to make GET requests to the Node.js backend API.
    """
    try:
        full_url = f"{NODE_API_URL}{endpoint}"
        headers = {}
        if config.INTERNAL_API_SECRET:
            headers["X-Internal-Key"] = config.INTERNAL_API_SECRET

        print(f"--- API Service: Calling GET {full_url} with params {params} ---")

        response = requests.get(full_url, params=params, headers=headers, timeout=15)
        response.raise_for_status()

        print(f"--- API Service: Call successful (Status {response.status_code}) ---")
        return response.text

    except requests.exceptions.HTTPError as http_err:
        status_code = http_err.response.status_code if http_err.response is not None else "unknown"
        body = http_err.response.text if http_err.response is not None else str(http_err)
        print(f"--- API Service: HTTP error: {http_err} ---")
        return f"Error: The API returned a {status_code} error: {body}"
    except requests.exceptions.RequestException as e:
        print(f"--- API Service: Request error: {e} ---")
        return f"Error connecting to the API: {e}"
    except Exception as e:
        print(f"--- API Service: Unexpected error: {e} ---")
        return f"An unexpected error occurred: {e}"
