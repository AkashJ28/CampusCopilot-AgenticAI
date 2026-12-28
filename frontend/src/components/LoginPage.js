import React, { useState, useRef, useEffect } from "react";
import axios from "axios";
import { useNavigate, useLocation } from "react-router-dom";
import { motion, AnimatePresence } from "framer-motion";
import {
  Lock,
  Mail,
  ArrowRight,
  ShieldCheck,
  AlertTriangle,
  Orbit,
  CalendarClock,
  GraduationCap,
  Send,
} from "lucide-react";
import ThemeToggle from "./ThemeToggle";
import { isTokenValid } from "../utils/auth";
import { generateRequestId, formatErrorWithRef } from "../utils/http";

const LoginPage = () => {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState("Student");
  const [error, setError] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const navigate = useNavigate();
  const location = useLocation();
  const [sessionExpired, setSessionExpired] = useState(
    Boolean(location.state?.sessionExpired)
  );
  const loginAbortRef = useRef(null);
  const isSubmittingRef = useRef(false);

  const API_URL = process.env.REACT_APP_API_URL || "http://localhost:3001";
  const isStudent = role === "Student";

  useEffect(() => {
    if (location.state?.sessionExpired) {
      setSessionExpired(true);
    }
  }, [location.state]);

  useEffect(() => {
    return () => {
      loginAbortRef.current?.abort();
    };
  }, []);

  const handleLogin = async (e) => {
    e.preventDefault();
    if (isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    setError("");
    setSessionExpired(false);
    setIsLoading(true);

    loginAbortRef.current?.abort();
    const controller = new AbortController();
    loginAbortRef.current = controller;
    const requestId = generateRequestId();

    try {
      const response = await axios.post(
        `${API_URL}/api/auth/login`,
        {
          email,
          password,
        },
        {
          headers: {
            "X-Request-Id": requestId,
          },
          timeout: 15000,
          signal: controller.signal,
        }
      );
      if (controller.signal.aborted) return;

      const { token, user } =
        response.data && typeof response.data === "object" ? response.data : {};
      if (
        typeof token !== "string" ||
        !isTokenValid(token) ||
        !user ||
        typeof user !== "object" ||
        Array.isArray(user)
      ) {
        setError(
          formatErrorWithRef(
            "Received an invalid authentication response. Please try again.",
            { response },
            requestId
          )
        );
        return;
      }

      localStorage.setItem("token", token);
      localStorage.setItem("user", JSON.stringify(user));
      navigate("/chat", { replace: true });
    } catch (err) {
      if (
        axios.isCancel(err) ||
        err?.code === "ERR_CANCELED" ||
        controller.signal.aborted
      ) {
        return;
      }
      const status = err.response?.status;
      if (
        err?.code === "ECONNABORTED" ||
        err?.code === "ETIMEDOUT" ||
        /timeout/i.test(err?.message || "")
      ) {
        setError(
          formatErrorWithRef(
            "Login request timed out. Please check your connection and try again.",
            err,
            requestId
          )
        );
      } else if (status === 429) {
        setError(
          formatErrorWithRef(
            "Too many login attempts. Please wait a moment and try again.",
            err,
            requestId
          )
        );
      } else if (status === 502) {
        setError(
          formatErrorWithRef(
            "Bad gateway: the server returned an invalid response. Please try again.",
            err,
            requestId
          )
        );
      } else if (status === 504) {
        setError(
          formatErrorWithRef(
            "Gateway timeout: the server did not respond in time. Please try again.",
            err,
            requestId
          )
        );
      } else {
        setError(
          formatErrorWithRef(
            err.response?.data?.error ||
              err.response?.data?.msg ||
              "Invalid credentials. Please try again.",
            err,
            requestId
          )
        );
      }
    } finally {
      if (loginAbortRef.current === controller) {
        loginAbortRef.current = null;
        isSubmittingRef.current = false;
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      }
    }
  };

  return (
    <div className="min-h-dvh w-full bg-slate-50 text-slate-900 dark:bg-[#020617] dark:text-slate-100 flex overflow-y-auto overflow-x-hidden font-sans transition-colors duration-200">
      {/* Top-Right Theme Toggle */}
      <div className="fixed top-5 right-5 z-30">
        <ThemeToggle />
      </div>

      {/* Left Brand Panel - Desktop */}
      <div className="hidden lg:flex w-[44%] flex-col justify-between p-12 border-r border-slate-200 dark:border-slate-900/90 bg-white dark:bg-[#030712] relative overflow-hidden">
        <div
          className={`absolute top-1/3 left-1/2 -translate-x-1/2 -translate-y-1/2 w-80 h-80 blur-[130px] rounded-full pointer-events-none ${
            isStudent ? "bg-indigo-500/15" : "bg-emerald-500/15"
          }`}
        />

        <div className="flex items-center gap-3 relative z-10">
          <div className="p-2.5 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
            <Orbit
              className={`w-6 h-6 ${
                isStudent ? "text-indigo-600 dark:text-indigo-400" : "text-emerald-600 dark:text-emerald-400"
              }`}
            />
          </div>
          <span className="font-bold text-lg tracking-tight">
            Campus{" "}
            <span className={isStudent ? "text-indigo-600 dark:text-indigo-400" : "text-emerald-600 dark:text-emerald-400"}>
              Copilot
            </span>
          </span>
        </div>

        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45 }}
          className="space-y-8 relative z-10 max-w-md"
        >
          <div className="space-y-3">
            <span
              className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold border ${
                isStudent
                  ? "bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-500/10 dark:text-indigo-300 dark:border-indigo-500/20"
                  : "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-300 dark:border-emerald-500/20"
              }`}
            >
              Zero-Trust Academic Assistant
            </span>
            <h1 className="text-4xl font-bold tracking-tight text-slate-900 dark:text-white leading-tight">
              Your campus data, grounded in real time.
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
              Query live class schedules, CGPA progress, eligible placements, and course rosters from one unified AI workspace.
            </p>
          </div>

          <div className="space-y-3">
            <div className="flex items-start gap-3.5 p-3.5 rounded-xl bg-slate-50 dark:bg-slate-900/50 border border-slate-200/80 dark:border-slate-800/80">
              <CalendarClock
                className={`w-5 h-5 mt-0.5 shrink-0 ${
                  isStudent ? "text-indigo-600 dark:text-indigo-400" : "text-emerald-600 dark:text-emerald-400"
                }`}
              />
              <div>
                <p className="text-sm font-semibold text-slate-900 dark:text-slate-200">
                  Live Schedule & Room Lookup
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Check today&apos;s timetable, next class, and building rooms in one click.
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3.5 p-3.5 rounded-xl bg-slate-50 dark:bg-slate-900/50 border border-slate-200/80 dark:border-slate-800/80">
              <GraduationCap
                className={`w-5 h-5 mt-0.5 shrink-0 ${
                  isStudent ? "text-indigo-600 dark:text-indigo-400" : "text-emerald-600 dark:text-emerald-400"
                }`}
              />
              <div>
                <p className="text-sm font-semibold text-slate-900 dark:text-slate-200">
                  Role-Scoped Academic Intelligence
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Tailored for Student placements & CGPA or Professor courses & rosters.
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3.5 p-3.5 rounded-xl bg-slate-50 dark:bg-slate-900/50 border border-slate-200/80 dark:border-slate-800/80">
              <Send
                className={`w-5 h-5 mt-0.5 shrink-0 ${
                  isStudent ? "text-indigo-600 dark:text-indigo-400" : "text-emerald-600 dark:text-emerald-400"
                }`}
              />
              <div>
                <p className="text-sm font-semibold text-slate-900 dark:text-slate-200">
                  Web + Telegram Bot Sync
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Connect your account to Telegram right from the sidebar after signing in.
                </p>
              </div>
            </div>
          </div>
        </motion.div>

        <p className="text-xs text-slate-400 dark:text-slate-600 relative z-10">
          Campus Copilot • Academic & Placement Assistant
        </p>
      </div>

      {/* Right Login Form */}
      <div className="flex-1 flex items-center justify-center p-6 sm:p-10">
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          className="w-full max-w-sm space-y-8"
        >
          {/* Mobile Brand Header */}
          <div className="lg:hidden flex flex-col items-center gap-2.5">
            <div className="p-3 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm">
              <Orbit
                className={`w-8 h-8 ${
                  isStudent ? "text-indigo-600 dark:text-indigo-400" : "text-emerald-600 dark:text-emerald-400"
                }`}
              />
            </div>
            <span className="font-bold text-xl tracking-tight">Campus Copilot</span>
          </div>

          <div className="space-y-1.5 text-center lg:text-left">
            <h2 className="text-2xl sm:text-3xl font-bold text-slate-900 dark:text-white tracking-tight">
              Sign In
            </h2>
            <p className="text-slate-500 dark:text-slate-400 text-sm">
              Welcome back to your campus workspace.
            </p>
          </div>

          {/* Role Toggle */}
          <div className="flex p-1 bg-slate-200/70 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl relative">
            <button
              type="button"
              onClick={() => setRole("Student")}
              className={`flex-1 py-2.5 min-h-[44px] text-sm font-medium z-10 transition-colors duration-200 ${
                isStudent
                  ? "text-slate-900 dark:text-white"
                  : "text-slate-500 dark:text-slate-400"
              }`}
            >
              Student
            </button>
            <button
              type="button"
              onClick={() => setRole("Professor")}
              className={`flex-1 py-2.5 min-h-[44px] text-sm font-medium z-10 transition-colors duration-200 ${
                !isStudent
                  ? "text-slate-900 dark:text-white"
                  : "text-slate-500 dark:text-slate-400"
              }`}
            >
              Professor
            </button>
            <motion.div
              animate={{ x: isStudent ? "0%" : "100%" }}
              transition={{ type: "spring", stiffness: 320, damping: 30 }}
              className="absolute top-1 left-1 bottom-1 w-[calc(50%-4px)] bg-white dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700/60 rounded-lg shadow-sm"
            />
          </div>

          <form onSubmit={handleLogin} className="space-y-5">
            <div className="space-y-3.5">
              <div className="relative group">
                <Mail className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 dark:text-slate-500 group-focus-within:text-indigo-500 transition-colors" />
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="w-full bg-white dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 focus:border-indigo-500 dark:focus:border-slate-600 focus:ring-2 focus:ring-indigo-500/20 rounded-xl py-3.5 pl-10 pr-4 outline-none transition-all placeholder:text-slate-400 dark:placeholder:text-slate-600 text-sm text-slate-900 dark:text-slate-100"
                  placeholder={isStudent ? "cs22001@student.uni.edu" : "alan.turing@uni.edu"}
                  required
                />
              </div>

              <div className="relative group">
                <Lock className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 dark:text-slate-500 group-focus-within:text-indigo-500 transition-colors" />
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full bg-white dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 focus:border-indigo-500 dark:focus:border-slate-600 focus:ring-2 focus:ring-indigo-500/20 rounded-xl py-3.5 pl-10 pr-4 outline-none transition-all placeholder:text-slate-400 dark:placeholder:text-slate-600 text-sm text-slate-900 dark:text-slate-100"
                  placeholder="••••••••"
                  required
                />
              </div>
            </div>

            <AnimatePresence>
              {sessionExpired && !error && (
                <motion.div
                  initial={{ opacity: 0, y: -6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0 }}
                  className="p-3 bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/20 text-amber-700 dark:text-amber-300 rounded-xl text-xs flex items-center gap-2"
                >
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>Your session expired. Please sign in again.</span>
                </motion.div>
              )}
              {error && (
                <motion.div
                  initial={{ opacity: 0, y: -6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0 }}
                  className="p-3 bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/20 text-red-600 dark:text-red-400 rounded-xl text-xs flex items-center gap-2"
                >
                  <ShieldCheck className="w-4 h-4 shrink-0" />
                  <span>{error}</span>
                </motion.div>
              )}
            </AnimatePresence>

            <button
              type="submit"
              disabled={isLoading}
              className={`w-full py-3.5 min-h-[44px] text-white font-semibold rounded-xl transition-all flex items-center justify-center gap-2 group shadow-lg disabled:opacity-60 ${
                isStudent
                  ? "bg-indigo-600 hover:bg-indigo-500 shadow-indigo-500/20"
                  : "bg-emerald-600 hover:bg-emerald-500 shadow-emerald-500/20"
              }`}
            >
              {isLoading ? (
                <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
              ) : (
                <>
                  <span>Sign In as {role}</span>
                  <ArrowRight className="w-4 h-4 group-hover:translate-x-1 transition-transform" />
                </>
              )}
            </button>
          </form>

          <div className="pt-2 text-center space-y-2">
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Demo access is restricted. Credentials are provided upon request.
            </p>
            <p className="text-[10px] text-slate-400 dark:text-slate-600 uppercase tracking-widest">
              Campus Copilot • Zero-Trust Identity Grounding
            </p>
          </div>
        </motion.div>
      </div>
    </div>
  );
};

export default LoginPage;
