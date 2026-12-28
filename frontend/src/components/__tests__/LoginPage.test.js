import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import axios from "axios";
import LoginPage from "../LoginPage";
import { ThemeProvider } from "../../context/ThemeContext";

const mockNavigate = jest.fn();
let mockLocationState = null;

jest.mock("axios");
jest.mock("react-router-dom", () => ({
  useNavigate: () => mockNavigate,
  useLocation: () => ({ state: mockLocationState }),
}));

function makeValidToken() {
  const b64 = (obj) =>
    btoa(JSON.stringify(obj))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  const exp = Math.floor(Date.now() / 1000) + 3600;
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ userId: 42, tokenVersion: 0, exp })}.sig`;
}

function renderLogin() {
  return render(
    <ThemeProvider>
      <LoginPage />
    </ThemeProvider>
  );
}

describe("LoginPage", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    mockLocationState = null;
  });

  test("toggles between Student and Professor role labels", () => {
    renderLogin();
    expect(
      screen.getByRole("button", { name: /sign in as student/i })
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^professor$/i }));
    expect(
      screen.getByRole("button", { name: /sign in as professor/i })
    ).toBeInTheDocument();
  });

  test("shows session expired notice when redirected with state", () => {
    mockLocationState = { sessionExpired: true };
    renderLogin();
    expect(
      screen.getByText(/your session expired\. please sign in again\./i)
    ).toBeInTheDocument();
  });

  test("stores token and user and navigates to /chat on valid login", async () => {
    const token = makeValidToken();
    const user = { userId: 42, role: "Student", name: "Priya", email: "cs@uni.edu" };
    axios.post.mockResolvedValueOnce({ data: { token, user } });

    renderLogin();
    fireEvent.change(screen.getByPlaceholderText(/cs22001@student\.uni\.edu/i), {
      target: { value: "cs@uni.edu" },
    });
    fireEvent.change(screen.getByPlaceholderText("••••••••"), {
      target: { value: "StrongPass123" },
    });
    fireEvent.click(screen.getByRole("button", { name: /sign in as student/i }));

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith("/chat", { replace: true });
    });
    expect(localStorage.getItem("token")).toBe(token);
    expect(JSON.parse(localStorage.getItem("user"))).toEqual(user);
    expect(axios.post).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/auth\/login$/),
      { email: "cs@uni.edu", password: "StrongPass123" },
      expect.objectContaining({
        timeout: 15000,
        headers: expect.objectContaining({
          "X-Request-Id": expect.any(String),
        }),
      })
    );
  });

  test("rejects malformed/invalid token response without storing auth", async () => {
    axios.post.mockResolvedValueOnce({
      data: { token: "invalid-token", user: { userId: 42 } },
    });

    renderLogin();
    fireEvent.change(screen.getByPlaceholderText(/cs22001@student\.uni\.edu/i), {
      target: { value: "cs@uni.edu" },
    });
    fireEvent.change(screen.getByPlaceholderText("••••••••"), {
      target: { value: "StrongPass123" },
    });
    fireEvent.click(screen.getByRole("button", { name: /sign in as student/i }));

    expect(
      await screen.findByText(/received an invalid authentication response/i)
    ).toBeInTheDocument();
    expect(localStorage.getItem("token")).toBeNull();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  test("displays rate-limit message with request reference on 429", async () => {
    axios.post.mockRejectedValueOnce({
      response: {
        status: 429,
        headers: { "x-request-id": "req-429-test" },
        data: {},
      },
    });

    renderLogin();
    fireEvent.change(screen.getByPlaceholderText(/cs22001@student\.uni\.edu/i), {
      target: { value: "cs@uni.edu" },
    });
    fireEvent.change(screen.getByPlaceholderText("••••••••"), {
      target: { value: "WrongPass" },
    });
    fireEvent.click(screen.getByRole("button", { name: /sign in as student/i }));

    expect(
      await screen.findByText(/too many login attempts.*\(Ref: req-429-test\)/i)
    ).toBeInTheDocument();
  });
});
