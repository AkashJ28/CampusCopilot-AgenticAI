import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import axios from "axios";
import ChatPage from "../ChatPage";
import { ThemeProvider } from "../../context/ThemeContext";
import { DRAFT_PROMPT_KEY } from "../../utils/auth";

const mockNavigate = jest.fn();

jest.mock("axios");
jest.mock("react-router-dom", () => ({
  useNavigate: () => mockNavigate,
}));

function makeValidToken() {
  const b64 = (obj) =>
    btoa(JSON.stringify(obj))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  const exp = Math.floor(Date.now() / 1000) + 3600;
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ userId: 10, tokenVersion: 0, exp })}.sig`;
}

function renderChat(role = "Student") {
  localStorage.setItem("token", makeValidToken());
  localStorage.setItem(
    "user",
    JSON.stringify({
      userId: 10,
      name: role === "Student" ? "Priya Sharma" : "Dr. Alan Turing",
      email: role === "Student" ? "cs22001@student.uni.edu" : "alan@uni.edu",
      role,
    })
  );
  return render(
    <ThemeProvider>
      <ChatPage />
    </ThemeProvider>
  );
}

describe("ChatPage", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    axios.get.mockResolvedValue({ data: { channels: [] } });
    axios.isCancel = (err) => Boolean(err?.__isCancel);
  });

  test("redirects to /login when token is expired or invalid", async () => {
    localStorage.setItem("token", "expired-garbage");
    localStorage.setItem("user", JSON.stringify({ userId: 1, role: "Student" }));
    render(
      <ThemeProvider>
        <ChatPage />
      </ThemeProvider>
    );
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith("/login", { replace: true });
    });
    expect(localStorage.getItem("token")).toBeNull();
  });

  test("renders student prompts and sends message successfully", async () => {
    axios.post.mockResolvedValueOnce({
      data: {
        reply: "Your next class is Data Structures in Room C-101.",
        metadata: { tier: "cloud" },
      },
    });

    renderChat("Student");
    expect(screen.getByRole("heading", { name: /Priya/i })).toBeInTheDocument();
    expect(screen.getAllByText(/Eligible Placements/i).length).toBeGreaterThan(0);

    const textarea = screen.getByPlaceholderText(/ask about your schedule/i);
    fireEvent.change(textarea, { target: { value: "When is my next class?" } });
    fireEvent.click(screen.getByRole("button", { name: /send message/i }));

    expect(
      await screen.findByText(/Your next class is Data Structures in Room C-101\./)
    ).toBeInTheDocument();
    expect(screen.getByText("cloud")).toBeInTheDocument();
  });

  test("disables welcome quick-prompt cards while request is in flight", async () => {
    let resolvePost;
    axios.post.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePost = resolve;
        })
    );

    renderChat("Student");
    const cardBtn = screen.getByText("Classes, rooms & timings for today").closest("button");
    expect(cardBtn).not.toBeDisabled();

    const textarea = screen.getByPlaceholderText(/ask about your schedule/i);
    fireEvent.change(textarea, { target: { value: "Hello" } });
    fireEvent.click(screen.getByRole("button", { name: /send message/i }));

    await waitFor(() => {
      const chipBtn = screen.getAllByRole("button", { name: /Today's Schedule/i })[0];
      expect(chipBtn).toBeDisabled();
    });

    resolvePost({ data: { reply: "Hi there!", metadata: { tier: "cloud" } } });
    expect(await screen.findByText("Hi there!")).toBeInTheDocument();
  });

  test("preserves draft prompt in sessionStorage and redirects on 401", async () => {
    axios.post.mockRejectedValueOnce({
      response: { status: 401, data: { msg: "Token expired" } },
    });

    renderChat("Student");
    const textarea = screen.getByPlaceholderText(/ask about your schedule/i);
    fireEvent.change(textarea, { target: { value: "Preserve this prompt" } });
    fireEvent.click(screen.getByRole("button", { name: /send message/i }));

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith("/login", {
        replace: true,
        state: { sessionExpired: true },
      });
    });
    expect(sessionStorage.getItem(DRAFT_PROMPT_KEY)).toBe("Preserve this prompt");
    expect(localStorage.getItem("token")).toBeNull();
  });

  test("rejects non-t.me Telegram deep links safely", async () => {
    const openSpy = jest.spyOn(window, "open").mockImplementation(() => null);
    axios.post.mockResolvedValueOnce({
      data: { deepLink: "https://evil.example/phish?start=123" },
    });

    renderChat("Student");
    fireEvent.click(screen.getByRole("button", { name: /connect telegram/i }));

    expect(
      await screen.findByText(/telegram linking is currently unavailable/i)
    ).toBeInTheDocument();
    expect(openSpy).not.toHaveBeenCalled();
    openSpy.mockRestore();
  });

  test("shows fallback link when popup is blocked for valid t.me deep link", async () => {
    const openSpy = jest.spyOn(window, "open").mockImplementation(() => null);
    axios.post.mockResolvedValueOnce({
      data: { deepLink: "https://t.me/Campus_CopilotBot?start=tok123" },
    });

    renderChat("Student");
    fireEvent.click(screen.getByRole("button", { name: /connect telegram/i }));

    const fallback = await screen.findByRole("link", {
      name: /popup blocked — open telegram link/i,
    });
    expect(fallback).toHaveAttribute(
      "href",
      "https://t.me/Campus_CopilotBot?start=tok123"
    );
    openSpy.mockRestore();
  });
});
