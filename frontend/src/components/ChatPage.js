import React, { useState, useEffect, useRef, useCallback } from "react";
import axios from "axios";
import { useNavigate } from "react-router-dom";
import { motion, AnimatePresence } from "framer-motion";
import {
  Orbit,
  Send,
  Lock,
  LogOut,
  Plus,
  Menu,
  X,
  Calendar,
  Clock,
  GraduationCap,
  Briefcase,
  BookOpen,
  Sparkles,
  Copy,
  Check,
  MessageSquare,
  ExternalLink,
  AlertTriangle,
  Cpu,
} from "lucide-react";
import ChangePasswordModal from "./ChangePasswordModal";
import ThemeToggle from "./ThemeToggle";
import {
  isTokenValid,
  clearStoredAuth,
  saveDraftPrompt,
  consumeDraftPrompt,
} from "../utils/auth";
import { generateRequestId, formatErrorWithRef } from "../utils/http";

const API_URL = process.env.REACT_APP_API_URL || "http://localhost:3001";

function isValidTelegramDeepLink(url) {
  if (typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "t.me";
  } catch {
    return false;
  }
}

const STUDENT_PROMPTS = [
  {
    id: "today",
    label: "Today's Schedule",
    subtitle: "Classes, rooms & timings for today",
    prompt: "What is my class schedule for today?",
    icon: Calendar,
  },
  {
    id: "next",
    label: "Next Class",
    subtitle: "When & where my next lecture is",
    prompt: "When and where is my next class?",
    icon: Clock,
  },
  {
    id: "cgpa",
    label: "CGPA & Credits",
    subtitle: "Current GPA & cleared credits",
    prompt: "What is my current CGPA and how many credits have I cleared?",
    icon: GraduationCap,
  },
  {
    id: "placements",
    label: "Eligible Placements",
    subtitle: "Recruiters matching my criteria",
    prompt: "Which recruiting companies am I eligible to apply for?",
    icon: Briefcase,
  },
  {
    id: "courses",
    label: "My Courses",
    subtitle: "Active courses & instructors",
    prompt: "List all the courses I am currently enrolled in.",
    icon: BookOpen,
  },
];

const PROFESSOR_PROMPTS = [
  {
    id: "today",
    label: "Today's Lectures",
    subtitle: "Classes I am teaching today",
    prompt: "What classes am I teaching today?",
    icon: Calendar,
  },
  {
    id: "next",
    label: "Next Class",
    subtitle: "Room & time for my next lecture",
    prompt: "When and where is my next lecture?",
    icon: Clock,
  },
  {
    id: "courses",
    label: "My Courses",
    subtitle: "Assigned courses & sections",
    prompt: "Which courses am I teaching this semester?",
    icon: BookOpen,
  },
  {
    id: "students",
    label: "Student Roster",
    subtitle: "Overview of enrolled students",
    prompt: "Show me the students enrolled in my courses.",
    icon: GraduationCap,
  },
];

function getGreeting() {
  const hour = new Date().getHours();
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

function formatTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function renderInlineFormatting(text) {
  const parts = String(text).split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-slate-900 dark:text-white">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return (
        <code
          key={idx}
          className="px-1.5 py-0.5 rounded bg-slate-200/80 dark:bg-slate-800 text-indigo-700 dark:text-indigo-300 font-mono text-[0.82em]"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return part;
  });
}

const ChatPage = () => {
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [currentThought, setCurrentThought] = useState("Analyzing...");
  const [copiedIdx, setCopiedIdx] = useState(null);
  const [telegramChannel, setTelegramChannel] = useState(null);
  const [isLinkingTelegram, setIsLinkingTelegram] = useState(false);
  const [telegramError, setTelegramError] = useState("");
  const [telegramFallbackLink, setTelegramFallbackLink] = useState(null);

  const navigate = useNavigate();
  const messagesEndRef = useRef(null);
  const textareaRef = useRef(null);
  const isSendingRef = useRef(false);
  const chatAbortRef = useRef(null);
  const requestGenRef = useRef(0);
  const linkAbortRef = useRef(null);
  const channelsAbortRef = useRef(null);
  const copyTimerRef = useRef(null);

  const [user] = useState(() => {
    try {
      const raw = localStorage.getItem("user");
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  });

  const isStudent = user?.role === "Student";
  const quickPrompts = isStudent ? STUDENT_PROMPTS : PROFESSOR_PROMPTS;

  useEffect(() => {
    return () => {
      requestGenRef.current += 1;
      chatAbortRef.current?.abort();
      linkAbortRef.current?.abort();
      channelsAbortRef.current?.abort();
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const token = localStorage.getItem("token");
    if (!isTokenValid(token) || !user) {
      clearStoredAuth();
      navigate("/login", { replace: true });
      return;
    }
    const draft = consumeDraftPrompt();
    if (draft) {
      setInput(draft);
      requestAnimationFrame(() => {
        if (textareaRef.current) {
          textareaRef.current.style.height = "auto";
          textareaRef.current.style.height = `${Math.min(
            textareaRef.current.scrollHeight,
            140
          )}px`;
        }
      });
    }
  }, [navigate, user]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, isLoading, currentThought]);

  useEffect(() => {
    const token = localStorage.getItem("token");
    if (!isTokenValid(token) || !user) return;
    channelsAbortRef.current?.abort();
    const controller = new AbortController();
    channelsAbortRef.current = controller;
    const requestId = generateRequestId();

    axios
      .get(`${API_URL}/api/channels/linked`, {
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Request-Id": requestId,
        },
        timeout: 15000,
        signal: controller.signal,
      })
      .then((res) => {
        if (controller.signal.aborted) return;
        const channels = res.data?.channels || [];
        const tg = channels.find(
          (c) => c.platform === "telegram" && c.is_active !== false
        );
        setTelegramChannel(tg || null);
      })
      .catch((err) => {
        if (axios.isCancel(err) || err?.code === "ERR_CANCELED") return;
        // Non-fatal if channels route is unavailable
      })
      .finally(() => {
        if (channelsAbortRef.current === controller) {
          channelsAbortRef.current = null;
        }
      });

    return () => {
      controller.abort();
    };
  }, [user]);

  useEffect(() => {
    if (!isLoading) return;
    const thoughts = [
      "Checking your campus records...",
      "Querying schedule & database...",
      "Drafting grounded response...",
    ];
    let i = 0;
    setCurrentThought(thoughts[0]);
    const interval = setInterval(() => {
      i = (i + 1) % thoughts.length;
      setCurrentThought(thoughts[i]);
    }, 1400);
    return () => clearInterval(interval);
  }, [isLoading]);

  const handleNewChat = useCallback(() => {
    requestGenRef.current += 1;
    if (chatAbortRef.current) {
      chatAbortRef.current.abort();
      chatAbortRef.current = null;
    }
    isSendingRef.current = false;
    setIsLoading(false);
    setMessages([]);
    setSidebarOpen(false);
  }, []);

  const sendMessage = useCallback(
    async (textToSend) => {
      const trimmed = String(textToSend || "").trim();
      if (!trimmed || isSendingRef.current) return;

      const token = localStorage.getItem("token");
      if (!isTokenValid(token)) {
        saveDraftPrompt(trimmed);
        clearStoredAuth();
        navigate("/login", { replace: true, state: { sessionExpired: true } });
        return;
      }

      isSendingRef.current = true;
      const gen = ++requestGenRef.current;
      chatAbortRef.current?.abort();
      const controller = new AbortController();
      chatAbortRef.current = controller;

      const userMessage = {
        from: "user",
        text: trimmed,
        ts: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, userMessage]);
      setInput("");
      setSidebarOpen(false);
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
      }
      setIsLoading(true);

      const requestId = generateRequestId();

      try {
        const response = await axios.post(
          `${API_URL}/api/chat`,
          { message: trimmed },
          {
            headers: {
              Authorization: `Bearer ${token}`,
              "X-Request-Id": requestId,
            },
            timeout: 65000,
            signal: controller.signal,
          }
        );

        if (gen !== requestGenRef.current || controller.signal.aborted) return;

        setMessages((prev) => [
          ...prev,
          {
            from: "copilot",
            text: response.data?.reply || "",
            metadata: response.data?.metadata || null,
            ts: new Date().toISOString(),
          },
        ]);
      } catch (error) {
        if (
          axios.isCancel(error) ||
          error?.code === "ERR_CANCELED" ||
          gen !== requestGenRef.current ||
          controller.signal.aborted
        ) {
          return;
        }
        const status = error.response?.status;
        if (status === 401) {
          saveDraftPrompt(trimmed);
          clearStoredAuth();
          navigate("/login", {
            replace: true,
            state: { sessionExpired: true },
          });
          return;
        }
        let errText =
          error.response?.data?.error ||
          error.response?.data?.msg ||
          "Could not reach Campus Copilot right now. Please try again.";
        if (
          error?.code === "ECONNABORTED" ||
          error?.code === "ETIMEDOUT" ||
          /timeout/i.test(error?.message || "")
        ) {
          errText =
            "The request timed out. Campus Copilot took too long to respond—please try again.";
        } else if (status === 429) {
          errText =
            error.response?.data?.error ||
            error.response?.data?.msg ||
            "Rate limit or daily AI cap reached. Please wait before sending more messages.";
        } else if (status === 502) {
          errText =
            error.response?.data?.error ||
            "Bad gateway: the AI service returned an invalid response. Please try again.";
        } else if (status === 503) {
          errText =
            "The AI service is temporarily busy or recovering. Please try again in a few seconds.";
        } else if (status === 504) {
          errText =
            "Gateway timeout: the AI service did not respond in time. Please try again.";
        }

        setMessages((prev) => [
          ...prev,
          {
            from: "copilot",
            text: formatErrorWithRef(errText, error, requestId),
            isError: true,
            ts: new Date().toISOString(),
          },
        ]);
      } finally {
        if (gen === requestGenRef.current) {
          chatAbortRef.current = null;
          isSendingRef.current = false;
          setIsLoading(false);
        }
      }
    },
    [navigate]
  );

  const handleConnectTelegram = async () => {
    if (isLinkingTelegram) return;
    const token = localStorage.getItem("token");
    if (!isTokenValid(token)) {
      clearStoredAuth();
      navigate("/login", { replace: true, state: { sessionExpired: true } });
      return;
    }

    setIsLinkingTelegram(true);
    setTelegramError("");
    setTelegramFallbackLink(null);
    linkAbortRef.current?.abort();
    const controller = new AbortController();
    linkAbortRef.current = controller;
    const requestId = generateRequestId();

    try {
      const res = await axios.post(
        `${API_URL}/api/channels/link-token`,
        { platform: "telegram" },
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

      const deepLink = res.data?.deepLink;
      if (!isValidTelegramDeepLink(deepLink)) {
        setTelegramError(
          formatErrorWithRef(
            "Telegram linking is currently unavailable. Please try again later.",
            { response: res },
            requestId
          )
        );
        return;
      }

      const win = window.open(deepLink, "_blank", "noopener,noreferrer");
      if (!win) {
        setTelegramFallbackLink(deepLink);
      }
    } catch (err) {
      if (
        axios.isCancel(err) ||
        err?.code === "ERR_CANCELED" ||
        controller.signal.aborted
      ) {
        return;
      }
      const status = err.response?.status;
      if (status === 401) {
        clearStoredAuth();
        navigate("/login", { replace: true, state: { sessionExpired: true } });
        return;
      }
      if (
        err?.code === "ECONNABORTED" ||
        err?.code === "ETIMEDOUT" ||
        /timeout/i.test(err?.message || "")
      ) {
        setTelegramError(
          formatErrorWithRef(
            "Request timed out while generating your Telegram link. Please try again.",
            err,
            requestId
          )
        );
      } else if (status === 502 || status === 504) {
        setTelegramError(
          formatErrorWithRef(
            "Telegram service is temporarily unreachable. Please try again.",
            err,
            requestId
          )
        );
      } else {
        setTelegramError(
          formatErrorWithRef(
            err.response?.data?.error ||
              err.response?.data?.msg ||
              "Could not generate a Telegram link. Please try again.",
            err,
            requestId
          )
        );
      }
    } finally {
      if (linkAbortRef.current === controller) {
        linkAbortRef.current = null;
        if (!controller.signal.aborted) {
          setIsLinkingTelegram(false);
        }
      }
    }
  };

  const handleCopy = async (text, idx) => {
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedIdx(idx);
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => setCopiedIdx(null), 1600);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  const handleLogout = () => {
    requestGenRef.current += 1;
    chatAbortRef.current?.abort();
    linkAbortRef.current?.abort();
    channelsAbortRef.current?.abort();
    isSendingRef.current = false;
    clearStoredAuth();
    navigate("/login", { replace: true });
  };

  const handleTextareaChange = (e) => {
    setInput(e.target.value);
    const el = e.target;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  };

  const handleKeyDown = (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage(input);
    }
  };

  const renderMessageContent = (raw) => {
    const text =
      typeof raw === "string"
        ? raw
        : (() => {
            try {
              return JSON.stringify(raw, null, 2);
            } catch {
              return String(raw);
            }
          })();

    const lines = text.split("\n");
    return (
      <div className="space-y-1.5 text-sm leading-relaxed text-slate-700 dark:text-slate-200 break-words [overflow-wrap:anywhere] min-w-0">
        {lines.map((line, i) => {
          const trimmed = line.trim();
          if (!trimmed) return <div key={i} className="h-1.5" />;

          if (trimmed.startsWith("### ") || trimmed.startsWith("## ")) {
            const heading = trimmed.replace(/^#{2,3}\s+/, "");
            return (
              <h4
                key={i}
                className="font-semibold text-slate-900 dark:text-white pt-1 text-[0.95rem]"
              >
                {renderInlineFormatting(heading)}
              </h4>
            );
          }

          if (/^[-*•]\s+/.test(trimmed)) {
            return (
              <div
                key={i}
                className="flex items-start gap-2.5 pl-1 py-0.5"
              >
                <span
                  className={`mt-2 w-1.5 h-1.5 rounded-full shrink-0 ${
                    isStudent ? "bg-indigo-500" : "bg-emerald-500"
                  }`}
                />
                <span>{renderInlineFormatting(trimmed.replace(/^[-*•]\s+/, ""))}</span>
              </div>
            );
          }

          const numMatch = trimmed.match(/^(\d+)\.\s+(.*)$/);
          if (numMatch) {
            return (
              <div key={i} className="flex items-start gap-2 pl-1 py-0.5">
                <span className="font-semibold text-xs mt-0.5 text-slate-500 dark:text-slate-400 shrink-0">
                  {numMatch[1]}.
                </span>
                <span>{renderInlineFormatting(numMatch[2])}</span>
              </div>
            );
          }

          return <p key={i}>{renderInlineFormatting(line)}</p>;
        })}
      </div>
    );
  };

  if (!user) return null;

  const initials = (user.name || "U")
    .split(" ")
    .map((w) => w[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  const SidebarContent = () => (
    <div className="flex flex-col h-full bg-white dark:bg-[#030712] border-r border-slate-200 dark:border-slate-800/80">
      {/* Brand + New Chat */}
      <div className="p-4 border-b border-slate-200 dark:border-slate-800/80 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
              <Orbit
                className={`w-5 h-5 ${
                  isStudent
                    ? "text-indigo-600 dark:text-indigo-400"
                    : "text-emerald-600 dark:text-emerald-400"
                }`}
              />
            </div>
            <div>
              <p className="font-bold text-sm tracking-tight text-slate-900 dark:text-white">
                Campus Copilot
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                {user.role} Workspace
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setSidebarOpen(false)}
            className="lg:hidden min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
            aria-label="Close sidebar"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <button
          type="button"
          onClick={handleNewChat}
          className={`w-full flex items-center justify-center gap-2 py-2.5 px-3 min-h-[44px] rounded-xl text-xs font-semibold text-white transition-colors shadow-sm ${
            isStudent
              ? "bg-indigo-600 hover:bg-indigo-500"
              : "bg-emerald-600 hover:bg-emerald-500"
          }`}
        >
          <Plus className="w-4 h-4" />
          New Chat
        </button>
      </div>

      {/* Quick Prompts */}
      <div className="flex-1 overflow-y-auto p-3 space-y-5">
        <div>
          <p className="px-2 mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
            Quick Prompts
          </p>
          <div className="space-y-1">
            {quickPrompts.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={isLoading}
                  onClick={() => sendMessage(item.prompt)}
                  className="w-full flex items-center gap-2.5 px-2.5 py-2 min-h-[44px] rounded-xl text-left text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-900 transition-colors disabled:opacity-50"
                >
                  <Icon
                    className={`w-4 h-4 shrink-0 ${
                      isStudent
                        ? "text-indigo-600 dark:text-indigo-400"
                        : "text-emerald-600 dark:text-emerald-400"
                    }`}
                  />
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Telegram Sync Card */}
        <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
              <MessageSquare className="w-3.5 h-3.5 text-sky-500" />
              Telegram Bot
            </span>
            {telegramChannel ? (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">
                Linked
              </span>
            ) : (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-400">
                Not linked
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
            {telegramChannel
              ? `Synced with ${
                  telegramChannel.external_username
                    ? `@${telegramChannel.external_username}`
                    : "your Telegram chat"
                }.`
              : "Query schedules & grades directly from Telegram."}
          </p>
          <button
            type="button"
            onClick={handleConnectTelegram}
            disabled={isLinkingTelegram}
            className="w-full inline-flex items-center justify-center gap-1.5 py-2 px-3 min-h-[44px] rounded-lg text-xs font-medium border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition-colors disabled:opacity-60"
          >
            <span>
              {isLinkingTelegram
                ? "Generating link..."
                : telegramChannel
                ? "Open Telegram Bot"
                : "Connect Telegram"}
            </span>
            <ExternalLink className="w-3 h-3" />
          </button>
          {telegramError && (
            <p className="text-[11px] text-red-600 dark:text-red-400 leading-snug">
              {telegramError}
            </p>
          )}
          {telegramFallbackLink && (
            <a
              href={telegramFallbackLink}
              target="_blank"
              rel="noopener noreferrer"
              className="block text-center text-[11px] font-medium text-sky-600 dark:text-sky-400 hover:underline leading-snug"
            >
              Popup blocked — open Telegram link
            </a>
          )}
        </div>
      </div>

      {/* User Footer */}
      <div className="p-3 border-t border-slate-200 dark:border-slate-800/80 space-y-2.5">
        <div className="flex items-center gap-2.5 px-1">
          <div
            className={`w-9 h-9 rounded-full flex items-center justify-center text-xs font-bold text-white shrink-0 ${
              isStudent ? "bg-indigo-600" : "bg-emerald-600"
            }`}
          >
            {initials}
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-slate-900 dark:text-white truncate">
              {user.name || "User"}
            </p>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
              {user.email}
            </p>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={() => setIsModalOpen(true)}
            className="flex items-center justify-center gap-1.5 py-2 px-2 min-h-[44px] rounded-lg text-[11px] font-medium border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-900 transition-colors"
          >
            <Lock className="w-3 h-3" />
            Password
          </button>
          <button
            type="button"
            onClick={handleLogout}
            className="flex items-center justify-center gap-1.5 py-2 px-2 min-h-[44px] rounded-lg text-[11px] font-medium border border-slate-200 dark:border-slate-800 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10 transition-colors"
          >
            <LogOut className="w-3 h-3" />
            Logout
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="h-dvh w-full flex bg-slate-50 text-slate-900 dark:bg-[#020617] dark:text-slate-100 overflow-hidden font-sans transition-colors duration-200">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block w-72 shrink-0 h-full">
        <SidebarContent />
      </aside>

      {/* Mobile Sidebar Drawer */}
      <AnimatePresence>
        {sidebarOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-40 lg:hidden flex"
          >
            <div
              className="fixed inset-0 bg-slate-950/60 backdrop-blur-sm"
              onClick={() => setSidebarOpen(false)}
            />
            <motion.aside
              initial={{ x: -280 }}
              animate={{ x: 0 }}
              exit={{ x: -280 }}
              transition={{ type: "spring", damping: 28, stiffness: 280 }}
              className="relative z-10 w-72 max-w-[85vw] h-full"
            >
              <SidebarContent />
            </motion.aside>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Main Workspace */}
      <div className="flex-1 flex flex-col min-w-0 h-full">
        {/* Top Header */}
        <header className="min-h-14 py-1.5 px-4 sm:px-6 border-b border-slate-200 dark:border-slate-800/80 bg-white/80 dark:bg-[#020617]/80 backdrop-blur-md flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              className="lg:hidden min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300"
              aria-label="Open menu"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-slate-900 dark:text-white">
                Campus Copilot
              </span>
              <span
                className={`px-2 py-0.5 rounded-full text-[11px] font-semibold border ${
                  isStudent
                    ? "bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-500/10 dark:text-indigo-300 dark:border-indigo-500/20"
                    : "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-300 dark:border-emerald-500/20"
                }`}
              >
                {user.role}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <ThemeToggle />
            {messages.length > 0 && (
              <button
                type="button"
                onClick={handleNewChat}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-2 min-h-[44px] min-w-[44px] rounded-lg border border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-900 transition-colors"
              >
                <Plus className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Clear</span>
              </button>
            )}
          </div>
        </header>

        {/* Chat Area */}
        <main className="flex-1 overflow-y-auto px-4 sm:px-6 py-6">
          <div className="max-w-3xl mx-auto h-full">
            {messages.length === 0 ? (
              <div className="min-h-full flex flex-col justify-center py-4 space-y-8">
                <div className="text-center space-y-3">
                  <div
                    className={`w-12 h-12 mx-auto rounded-2xl flex items-center justify-center border shadow-sm ${
                      isStudent
                        ? "bg-indigo-50 border-indigo-200 text-indigo-600 dark:bg-indigo-500/10 dark:border-indigo-500/20 dark:text-indigo-400"
                        : "bg-emerald-50 border-emerald-200 text-emerald-600 dark:bg-emerald-500/10 dark:border-emerald-500/20 dark:text-emerald-400"
                    }`}
                  >
                    <Sparkles className="w-6 h-6" />
                  </div>
                  <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
                    {getGreeting()}, {user.name?.split(" ")[0] || "there"}
                  </h1>
                  <p className="text-sm text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                    Ask anything about your live campus records, or pick a quick action below to get started.
                  </p>
                </div>

                {/* Quick-Prompt Cards */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {quickPrompts.slice(0, 4).map((item) => {
                    const Icon = item.icon;
                    return (
                      <motion.button
                        key={item.id}
                        whileHover={isLoading ? undefined : { y: -2 }}
                        whileTap={isLoading ? undefined : { scale: 0.99 }}
                        type="button"
                        disabled={isLoading}
                        onClick={() => sendMessage(item.prompt)}
                        className="p-4 rounded-2xl text-left border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/50 hover:border-indigo-300 dark:hover:border-slate-700 shadow-sm hover:shadow transition-all group disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        <div className="flex items-start gap-3">
                          <div
                            className={`p-2 rounded-xl shrink-0 ${
                              isStudent
                                ? "bg-indigo-50 text-indigo-600 dark:bg-indigo-500/10 dark:text-indigo-400"
                                : "bg-emerald-50 text-emerald-600 dark:bg-emerald-500/10 dark:text-emerald-400"
                            }`}
                          >
                            <Icon className="w-4 h-4" />
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-semibold text-slate-900 dark:text-white group-hover:text-indigo-600 dark:group-hover:text-indigo-400 transition-colors">
                              {item.label}
                            </p>
                            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                              {item.subtitle}
                            </p>
                          </div>
                        </div>
                      </motion.button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="space-y-6 pb-4">
                {messages.map((msg, idx) => {
                  const isUser = msg.from === "user";
                  return (
                    <motion.div
                      key={idx}
                      initial={{ opacity: 0, y: 8 }}
                      animate={{ opacity: 1, y: 0 }}
                      className={`flex gap-3 ${isUser ? "justify-end" : "justify-start"}`}
                    >
                      {!isUser && (
                        <div
                          className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 border mt-0.5 ${
                            msg.isError
                              ? "bg-red-50 border-red-200 text-red-600 dark:bg-red-500/10 dark:border-red-500/20 dark:text-red-400"
                              : isStudent
                              ? "bg-indigo-50 border-indigo-200 text-indigo-600 dark:bg-indigo-500/10 dark:border-indigo-500/20 dark:text-indigo-400"
                              : "bg-emerald-50 border-emerald-200 text-emerald-600 dark:bg-emerald-500/10 dark:border-emerald-500/20 dark:text-emerald-400"
                          }`}
                        >
                          {msg.isError ? (
                            <AlertTriangle className="w-4 h-4" />
                          ) : (
                            <Cpu className="w-4 h-4" />
                          )}
                        </div>
                      )}

                      <div
                        className={`max-w-[85%] sm:max-w-[78%] min-w-0 rounded-2xl px-4 py-3 ${
                          isUser
                            ? isStudent
                              ? "bg-indigo-600 text-white shadow-sm"
                              : "bg-emerald-600 text-white shadow-sm"
                            : msg.isError
                            ? "bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/20 text-red-700 dark:text-red-300"
                            : "bg-white dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 shadow-sm"
                        }`}
                      >
                        {isUser ? (
                          <p className="text-sm whitespace-pre-wrap break-words [overflow-wrap:anywhere] leading-relaxed">
                            {msg.text}
                          </p>
                        ) : (
                          renderMessageContent(msg.text)
                        )}

                        <div
                          className={`mt-2 flex items-center justify-between gap-3 text-[10px] ${
                            isUser
                              ? "text-white/70"
                              : "text-slate-400 dark:text-slate-500"
                          }`}
                        >
                          <span>{formatTime(msg.ts)}</span>
                          {!isUser && !msg.isError && (
                            <div className="flex items-center gap-2">
                              {msg.metadata?.tier && (
                                <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                                  {msg.metadata.tier}
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={() => handleCopy(msg.text, idx)}
                                className="inline-flex items-center gap-1 min-h-[44px] sm:min-h-[28px] px-2 -mr-2 rounded-lg hover:text-slate-700 dark:hover:text-slate-200 transition-colors"
                              >
                                {copiedIdx === idx ? (
                                  <>
                                    <Check className="w-3 h-3 text-emerald-500" />
                                    <span>Copied</span>
                                  </>
                                ) : (
                                  <>
                                    <Copy className="w-3 h-3" />
                                    <span>Copy</span>
                                  </>
                                )}
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    </motion.div>
                  );
                })}

                {isLoading && (
                  <div className="flex gap-3 justify-start">
                    <div
                      className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 border ${
                        isStudent
                          ? "bg-indigo-50 border-indigo-200 text-indigo-600 dark:bg-indigo-500/10 dark:border-indigo-500/20 dark:text-indigo-400"
                          : "bg-emerald-50 border-emerald-200 text-emerald-600 dark:bg-emerald-500/10 dark:border-emerald-500/20 dark:text-emerald-400"
                      }`}
                    >
                      <Cpu className="w-4 h-4 animate-pulse" />
                    </div>
                    <div className="rounded-2xl px-4 py-3 bg-white dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 shadow-sm flex items-center gap-2.5 text-xs text-slate-500 dark:text-slate-400">
                      <span className="flex gap-1">
                        <span className="w-1.5 h-1.5 rounded-full bg-indigo-500 animate-bounce" />
                        <span className="w-1.5 h-1.5 rounded-full bg-indigo-500 animate-bounce [animation-delay:150ms]" />
                        <span className="w-1.5 h-1.5 rounded-full bg-indigo-500 animate-bounce [animation-delay:300ms]" />
                      </span>
                      <span>{currentThought}</span>
                    </div>
                  </div>
                )}

                <div ref={messagesEndRef} />
              </div>
            )}
          </div>
        </main>

        {/* Composer */}
        <footer className="border-t border-slate-200 dark:border-slate-800/80 bg-white/90 dark:bg-[#020617]/90 backdrop-blur-md px-4 sm:px-6 py-3 shrink-0">
          <div className="max-w-3xl mx-auto space-y-2.5">
            {/* Persistent Quick-Prompt Chips */}
            <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 no-scrollbar">
              {quickPrompts.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={isLoading}
                  onClick={() => sendMessage(item.prompt)}
                  className="shrink-0 px-3.5 py-2 min-h-[44px] sm:min-h-[34px] rounded-full text-xs font-medium border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:border-indigo-300 dark:hover:border-slate-700 hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors disabled:opacity-50"
                >
                  {item.label}
                </button>
              ))}
            </div>

            {/* Input Box */}
            <div className="flex items-end gap-2 p-2 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/70 focus-within:border-indigo-500 dark:focus-within:border-slate-600 focus-within:ring-2 focus-within:ring-indigo-500/15 transition-all">
              <textarea
                ref={textareaRef}
                rows={1}
                value={input}
                onChange={handleTextareaChange}
                onKeyDown={handleKeyDown}
                placeholder="Ask about your schedule, grades, courses, or placements..."
                className="flex-1 bg-transparent px-2.5 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 outline-none resize-none max-h-36"
              />
              <button
                type="button"
                disabled={!input.trim() || isLoading}
                onClick={() => sendMessage(input)}
                aria-label="Send message"
                className={`min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-white transition-all disabled:opacity-40 shrink-0 ${
                  isStudent
                    ? "bg-indigo-600 hover:bg-indigo-500"
                    : "bg-emerald-600 hover:bg-emerald-500"
                }`}
              >
                <Send className="w-4 h-4" />
              </button>
            </div>
          </div>
        </footer>
      </div>

      {isModalOpen && (
        <ChangePasswordModal onClose={() => setIsModalOpen(false)} />
      )}
    </div>
  );
};

export default ChatPage;
