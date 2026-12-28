import React, { useState, useEffect, useRef } from "react";
import axios from "axios";
import { useNavigate } from "react-router-dom";
import { X, Lock, CheckCircle2, AlertCircle } from "lucide-react";
import { isTokenValid, clearStoredAuth } from "../utils/auth";
import { generateRequestId, formatErrorWithRef } from "../utils/http";

const ChangePasswordModal = ({ onClose }) => {
  const [oldPassword, setOldPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [message, setMessage] = useState("");
  const [isError, setIsError] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const navigate = useNavigate();
  const abortRef = useRef(null);
  const isSubmittingRef = useRef(false);

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (isSubmittingRef.current) return;

    setIsError(false);
    setMessage("");

    if (newPassword !== confirmNewPassword) {
      setMessage("New passwords do not match.");
      setIsError(true);
      return;
    }

    const token = localStorage.getItem("token");
    if (!isTokenValid(token)) {
      clearStoredAuth();
      onClose();
      navigate("/login", { replace: true, state: { sessionExpired: true } });
      return;
    }

    isSubmittingRef.current = true;
    setIsLoading(true);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestId = generateRequestId();

    try {
      const API_URL = process.env.REACT_APP_API_URL || "http://localhost:3001";

      const response = await axios.post(
        `${API_URL}/api/auth/change-password`,
        {
          oldPassword,
          newPassword,
          confirmNewPassword,
        },
        {
          headers: {
            Authorization: `Bearer ${token}`,
            "X-Request-Id": requestId,
          },
          timeout: 15000,
          signal: controller.signal,
        }
      );

      if (controller.signal.aborted) return;

      setMessage(response.data.message || "Password changed successfully!");
      setIsError(false);
      setOldPassword("");
      setNewPassword("");
      setConfirmNewPassword("");
    } catch (err) {
      if (
        axios.isCancel(err) ||
        err?.code === "ERR_CANCELED" ||
        controller.signal.aborted
      ) {
        return;
      }
      const status = err.response?.status;
      const data = err.response?.data;
      const serverMsg = data?.error || data?.msg;

      if (status === 401) {
        const isPasswordMismatch = /old password|current password/i.test(
          serverMsg || ""
        );
        const isSessionFailure =
          !isPasswordMismatch &&
          (Boolean(data?.msg && !data?.error) ||
            /token|session|expired|authorization|unauthorized/i.test(
              serverMsg || ""
            ));
        if (isSessionFailure) {
          clearStoredAuth();
          onClose();
          navigate("/login", {
            replace: true,
            state: { sessionExpired: true },
          });
          return;
        }
        setMessage(
          formatErrorWithRef(
            serverMsg ||
              "Authentication failed. Please check your current password.",
            err,
            requestId
          )
        );
        setIsError(true);
      } else if (
        err?.code === "ECONNABORTED" ||
        err?.code === "ETIMEDOUT" ||
        /timeout/i.test(err?.message || "")
      ) {
        setMessage(
          formatErrorWithRef(
            "Password update request timed out. Please try again.",
            err,
            requestId
          )
        );
        setIsError(true);
      } else if (status === 502) {
        setMessage(
          formatErrorWithRef(
            "Bad gateway: could not reach the authentication service. Please try again.",
            err,
            requestId
          )
        );
        setIsError(true);
      } else if (status === 504) {
        setMessage(
          formatErrorWithRef(
            "Gateway timeout: the server did not respond in time. Please try again.",
            err,
            requestId
          )
        );
        setIsError(true);
      } else {
        setMessage(
          formatErrorWithRef(
            serverMsg || "Could not update password. Please try again.",
            err,
            requestId
          )
        );
        setIsError(true);
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        isSubmittingRef.current = false;
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      }
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-y-auto bg-slate-950/70 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md max-h-[90dvh] overflow-y-auto my-auto rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl p-6 text-slate-900 dark:text-slate-100"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between pb-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-lg bg-indigo-50 dark:bg-indigo-500/10 text-indigo-600 dark:text-indigo-400">
              <Lock className="w-4 h-4" />
            </div>
            <h2 className="text-base font-semibold">Change Password</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 mt-5">
          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
              Current Password
            </label>
            <input
              type="password"
              value={oldPassword}
              onChange={(e) => setOldPassword(e.target.value)}
              className="w-full rounded-xl px-3.5 py-2.5 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 focus:border-indigo-500 outline-none"
              required
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
              New Password
            </label>
            <input
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="w-full rounded-xl px-3.5 py-2.5 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 focus:border-indigo-500 outline-none"
              required
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5">
              Confirm New Password
            </label>
            <input
              type="password"
              value={confirmNewPassword}
              onChange={(e) => setConfirmNewPassword(e.target.value)}
              className="w-full rounded-xl px-3.5 py-2.5 text-sm bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 focus:border-indigo-500 outline-none"
              required
            />
          </div>

          {message && (
            <div
              className={`p-3 rounded-xl text-xs flex items-center gap-2 border ${
                isError
                  ? "bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-500/20 text-red-600 dark:text-red-400"
                  : "bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/20 text-emerald-700 dark:text-emerald-400"
              }`}
            >
              {isError ? (
                <AlertCircle className="w-4 h-4 shrink-0" />
              ) : (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              )}
              <span>{message}</span>
            </div>
          )}

          <div className="flex justify-end gap-2.5 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 min-h-[44px] rounded-xl text-xs font-medium border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isLoading}
              className="px-4 py-2 min-h-[44px] rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors disabled:opacity-60"
            >
              {isLoading ? "Updating..." : "Update Password"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default ChangePasswordModal;
