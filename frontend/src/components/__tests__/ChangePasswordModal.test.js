import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import axios from "axios";
import ChangePasswordModal from "../ChangePasswordModal";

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
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ userId: 42, tokenVersion: 0, exp })}.sig`;
}

describe("ChangePasswordModal", () => {
  const onClose = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    localStorage.setItem("token", makeValidToken());
    localStorage.setItem("user", JSON.stringify({ userId: 42 }));
  });

  function fillPasswords(container, oldPw, newPw, confirmPw) {
    const inputs = container.querySelectorAll('input[type="password"]');
    fireEvent.change(inputs[0], { target: { value: oldPw } });
    fireEvent.change(inputs[1], { target: { value: newPw } });
    fireEvent.change(inputs[2], { target: { value: confirmPw } });
  }

  test("validates password mismatch before calling backend", async () => {
    const { container } = render(<ChangePasswordModal onClose={onClose} />);
    fillPasswords(container, "OldPass123", "NewPass123!", "Different123!");
    fireEvent.click(screen.getByRole("button", { name: /update password/i }));

    expect(
      await screen.findByText("New passwords do not match.")
    ).toBeInTheDocument();
    expect(axios.post).not.toHaveBeenCalled();
  });

  test("submits password change and shows success message", async () => {
    axios.post.mockResolvedValueOnce({
      data: { message: "Password updated successfully." },
    });

    const { container } = render(<ChangePasswordModal onClose={onClose} />);
    fillPasswords(container, "OldPass123", "NewPass123!", "NewPass123!");
    fireEvent.click(screen.getByRole("button", { name: /update password/i }));

    expect(
      await screen.findByText("Password updated successfully.")
    ).toBeInTheDocument();
    expect(axios.post).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/auth\/change-password$/),
      {
        oldPassword: "OldPass123",
        newPassword: "NewPass123!",
        confirmNewPassword: "NewPass123!",
      },
      expect.objectContaining({
        timeout: 15000,
        headers: expect.objectContaining({
          Authorization: expect.stringMatching(/^Bearer /),
          "X-Request-Id": expect.any(String),
        }),
      })
    );
  });

  test("keeps modal open on wrong current password 401", async () => {
    axios.post.mockRejectedValueOnce({
      response: {
        status: 401,
        headers: { "x-request-id": "req-pw-401" },
        data: { error: "Incorrect old password." },
      },
    });

    const { container } = render(<ChangePasswordModal onClose={onClose} />);
    fillPasswords(container, "BadOldPass", "NewPass123!", "NewPass123!");
    fireEvent.click(screen.getByRole("button", { name: /update password/i }));

    expect(
      await screen.findByText(/incorrect old password.*\(Ref: req-pw-401\)/i)
    ).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  test("clears auth and redirects on revoked-session 401 msg schema", async () => {
    axios.post.mockRejectedValueOnce({
      response: {
        status: 401,
        data: { msg: "Token has been revoked." },
      },
    });

    const { container } = render(<ChangePasswordModal onClose={onClose} />);
    fillPasswords(container, "OldPass123", "NewPass123!", "NewPass123!");
    fireEvent.click(screen.getByRole("button", { name: /update password/i }));

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith("/login", {
        replace: true,
        state: { sessionExpired: true },
      });
    });
    expect(onClose).toHaveBeenCalled();
    expect(localStorage.getItem("token")).toBeNull();
  });

  test("closes when Escape is pressed", () => {
    render(<ChangePasswordModal onClose={onClose} />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
