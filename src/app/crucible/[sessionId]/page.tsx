"use client";

import { getTrackCompany } from '@/data/companyTrackRegistry';

import React, { useState, useEffect, useCallback, useRef, useContext } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useSearchParams, useRouter, useParams } from "next/navigation";
import { getProblemById, getProblemForRound, ProblemDefinition } from "@/data/problemsRegistry";
import { PROBLEMS_DATABASE } from "@/data/problemsRegistry";
import { getDebuggingScenario } from "@/data/problems/debuggingProblems";
import DebuggingRoundCockpit from "@/components/workspace/DebuggingRoundCockpit";
import { getCompanyTrackData } from "@/data/companyTracks";
import ScorecardShareModal from "@/components/scorecard/ScorecardShareModal";
import ProctoringCameraTile, { type ProctoringWarning } from "@/components/crucible/ProctoringCameraTile";
import ProctorRecoveryNotice from "@/components/crucible/ProctorRecoveryNotice";
import { clearProctoringSession, getProctoringFaceIdentity, getProctoringStream, readProctoringGrant } from "@/lib/crucible/proctoringSession";
import type { FaceIdentityReference } from "@/lib/crucible/proctoringVision";
import { getRoundDurationSeconds } from "@/lib/crucible/roundTiming";
import { MAX_PROCTOR_WARNINGS, shouldFailForWarningCount } from "@/lib/crucible/proctoringPolicy";
import { AmazonRole, AMAZON_TRACKS, getAmazonQuestionSet } from "@/data/amazonTracks";
import { ProblemOverrideContext } from "@/lib/problemOverrideContext";
import { executeCandidateCode, EvaluationReport } from "@/utils/codeRunner";
import { runInSandbox } from "@/utils/remoteRunner";
import {
  decideGate,
  classifyCandidateMessage,
  buildReaskReply,
  buildClarificationReply,
  NUDGE_REPLIES,
  MAX_CONSECUTIVE_NON_ANSWERS,
  type GatePhase
} from "@/lib/crucible/answerGate";
import {
  Play,
  Send,
  Terminal,
  ShieldCheck,
  CheckCircle2,
  AlertCircle,
  Clock,
  ChevronDown,
  ChevronUp,
  Lock,
  ArrowRight,
  Eye,
  Trophy,
  Bot,
  Volume2,
  VolumeX,
  Mic,
  MicOff,
  SendHorizonal,
  Loader2,
  Award,
  Maximize2,
  Minimize2
} from "lucide-react";

const Editor = dynamic(() => import("@monaco-editor/react"), { ssr: false });

type SupportedLanguage = "cpp" | "python" | "java" | "javascript";
type ConsoleTab = "interviewer" | "cases" | "hidden" | "results";

// Answer gate (Rounds 2 and 3 only): messages that exist only on screen and never reach the model.
type DialogueKind = "non_answer" | "clarification" | "reask" | "nudge";
const GATE_ONLY_KINDS: ReadonlyArray<string> = ["non_answer", "clarification", "reask", "nudge"];

type ControlIntent = "conclude" | "move_on" | "retry" | "clarify" | null;

function parseControlIntent(message: string, lastInterviewerMessage: string): ControlIntent {
  const text = message.toLowerCase().trim().replace(/[.!?]+$/g, "");
  const words = text.split(/\s+/).filter(Boolean);
  if (!text || words.length > 9) return null;

  if (/^(?:please\s+)?(?:i\s+(?:want|would like)\s+to\s+)?(?:conclude|finish|end(?: the assessment)?|scorecard|show(?: me)? (?:my )?scorecard)(?:\s+(?:the )?(?:round|assessment))?$/.test(text)
    || /^(?:please\s+)?(?:yes[, ]+)?(?:conclude|finish|scorecard)\b/.test(text)) {
    return "conclude";
  }
  if (/^(?:please\s+)?(?:yes[, ]+)?(?:move(?:\s+on)?|next|skip|proceed)(?:\s+(?:to\s+)?(?:the\s+)?(?:next|second|question|problem))?$/.test(text)
    || /^(?:please\s+)?(?:yes[, ]+)?(?:move\s+on|go\s+to\s+the\s+next|next\s+question|next\s+problem|skip\s+this)\b/.test(text)) {
    return "move_on";
  }
  if (/^(?:please\s+)?(?:retry|revise|resubmit|try again)(?:\s+(?:the\s+)?(?:code|solution|implementation))?$/.test(text)) return "retry";

  if (/^(?:yes|yeah|yep|sure|okay|ok|please do|do that|yes please)$/.test(text)) {
    const prompt = lastInterviewerMessage.toLowerCase();
    const asksRetry = /\b(retry|revise|try again|resubmit)\b/.test(prompt);
    const asksMove = /\b(move on|next question|next problem|proceed)\b/.test(prompt);
    const asksConclude = /\b(conclude|finish|scorecard)\b/.test(prompt);
    if (asksRetry && (asksMove || asksConclude)) return "clarify";
    if (asksMove && asksConclude) return "clarify";
    if (asksConclude) return "conclude";
    if (asksMove) return "move_on";
    if (asksRetry) return "retry";
  }
  return null;
}

// History as it would be had the candidate never typed a non-answer. A no-op when nothing is tagged.
function modelHistory<T extends { kind?: string }>(list: T[]): T[] {
  return (list || []).filter(m => !(m && m.kind && GATE_ONLY_KINDS.includes(m.kind)));
}

function FormatText({ text }: { text: string }) {
  if (!text) return null;
  const tokens = [
    "beginWord", "endWord", "wordList", "numCourses", "prerequisites",
    "grid", "instructions", "true", "false", "k", "s_i", "s_k", "BUY", "SELL", "CANCEL"
  ];

  const regex = new RegExp("(\\b(?:" + tokens.join("|") + ")\\b|\\[.*?\\]|\\(.*?\\))", "g");
  const parts = text.split(regex);

  return (
    <>
      {parts.map((part, i) => {
        if (!part) return null;
        const isTarget = part.startsWith("[") || part.startsWith("(") || tokens.includes(part);
        if (isTarget) {
          return (
            <code
              key={i}
              className="bg-[#2D2D2D] text-[#E6E6E6] font-mono text-[14px] px-1.5 py-0.5 rounded border border-white/5 mx-0.5"
            >
              {part}
            </code>
          );
        }
        return <span key={i}>{part}</span>;
      })}
    </>
  );
}

export default function CrucibleCockpitPage() {
  const params = useParams<{ sessionId: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const overrideData = useContext(ProblemOverrideContext);
  const companySlug = searchParams.get("company") || "google";
  const isGoogle = (companySlug || "").toLowerCase() === "google";
  // Generated-track companies (Google, Accenture, Zomato): roles, sets and rounds come from the registry.
  const trackCo = getTrackCompany(companySlug);
  const roundSlug = searchParams.get("round") || "round-1";
  const isDebuggingRound = roundSlug.toLowerCase() === "round-debug" || roundSlug.toLowerCase() === "debugging";

  // Check current round stages
  const getIsRound1 = (): boolean => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search).get("round");
      if (p) return p.toLowerCase() === "round-1" || p.toLowerCase() === "oa";
    }
    const r = searchParams.get("round");
    return !r || r.toLowerCase() === "round-1" || r.toLowerCase() === "oa";
  };
  const isRound1 = getIsRound1();

  const getIsRound2 = (): boolean => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search).get("round");
      if (p) return p.toLowerCase() === "round-2" || p.toLowerCase() === "technical_viva" || p.toLowerCase() === "dsa_deep_dive" || p.toLowerCase() === "viva";
    }
    return roundSlug ? (roundSlug.toLowerCase() === "round-2" || roundSlug.toLowerCase() === "technical_viva" || roundSlug.toLowerCase() === "dsa_deep_dive" || roundSlug.toLowerCase() === "viva") : false;
  };
  const isRound2 = getIsRound2();

  const getIsRound3 = (): boolean => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search).get("round");
      if (p) return p.toLowerCase() === "round-3" || p.toLowerCase() === "lld" || p.toLowerCase() === "architecture";
    }
    const r = searchParams.get("round");
    return r ? (r.toLowerCase() === "round-3" || r.toLowerCase() === "lld" || r.toLowerCase() === "architecture") : false;
  };
  const isRound3 = getIsRound3();

  const getIsRound4 = (): boolean => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search).get("round");
      if (p) return p.toLowerCase() === "round-4" || p.toLowerCase() === "bar-raiser";
    }
    const r = searchParams.get("round");
    return r ? (r.toLowerCase() === "round-4" || r.toLowerCase() === "bar-raiser") : false;
  };
  const isRound4 = getIsRound4();

  const [proctorMode, setProctorMode] = useState<"strict" | "practice" | null>(null);
  const isStrict = proctorMode === "strict";
  const [proctorGateReady, setProctorGateReady] = useState(false);
  const [proctorStream, setProctorStream] = useState<MediaStream | null>(null);
  const [proctorFaceIdentity, setProctorFaceIdentity] = useState<FaceIdentityReference | null>(null);
  const [proctorWarnings, setProctorWarnings] = useState<ProctoringWarning[]>([]);
  const [proctorWarningCount, setProctorWarningCount] = useState(0);
  const [proctorFailed, setProctorFailed] = useState(false);
  const [proctorFailureMessage, setProctorFailureMessage] = useState("");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [recoveryNotice, setRecoveryNotice] = useState<{ code: string; message: string } | null>(null);
  const warningCooldownRef = useRef<Record<string, number>>({});
  const warningCountRef = useRef(0);
  const proctorFailedRef = useRef(false);
  const cleanupTimerRef = useRef<number | null>(null);
  const recoveryWarningRef = useRef<Record<string, { code: string; message: string; at?: number }>>({});
  const refreshRecoveryNotice = useCallback(() => {
    const all = Object.values(recoveryWarningRef.current);
    const next = all.find((item) => item.code === "fullscreen-exit") || all[0];
    setRecoveryNotice(next ? { code: next.code, message: next.message } : null);
  }, []);
  const clearRecoveryNotice = useCallback((code?: string) => {
    if (code) delete recoveryWarningRef.current[code];
    else recoveryWarningRef.current = {};
    refreshRecoveryNotice();
  }, [refreshRecoveryNotice]);
  // Evidence log: events are queued and sent in small batches. It never blocks or breaks the interview.
  const proctorQueueRef = useRef<Array<{ code: string; detail: string; counted: boolean; at: string }>>([]);
  const flushProctorEvents = useCallback(() => {
    const events = proctorQueueRef.current.splice(0, 50);
    if (!events.length) return;
    try {
      void fetch("/api/proctor/events", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: params.sessionId, company: companySlug, round: roundSlug, events }) }).catch(() => undefined);
    } catch { /* logging is best effort */ }
  }, [params.sessionId, companySlug, roundSlug]);
  const logProctorEvent = useCallback((code: string, detail: string, counted: boolean) => {
    if (!isStrict) return;
    proctorQueueRef.current.push({ code, detail, counted, at: new Date().toISOString() });
    if (proctorQueueRef.current.length >= 10) flushProctorEvents();
  }, [isStrict, flushProctorEvents]);
  useEffect(() => {
    if (!isStrict) return;
    const timer = window.setInterval(flushProctorEvents, 8000);
    const onHide = () => flushProctorEvents();
    window.addEventListener("pagehide", onHide);
    return () => { window.clearInterval(timer); window.removeEventListener("pagehide", onHide); flushProctorEvents(); };
  }, [isStrict, flushProctorEvents]);
  const terminateProctorAssessment = useCallback((message: string) => {
    if (proctorFailedRef.current) return;
    proctorFailedRef.current = true;
    flushProctorEvents();
    setProctorFailureMessage(message + " If you think this was a mistake, contact " + (process.env.NEXT_PUBLIC_CONTACT_EMAIL || "us (see the Privacy page)") + " and quote reference " + params.sessionId + ". A person will review the recorded events.");
    setProctorFailed(true);
    clearRecoveryNotice();
    setProctorStream(null);
    clearProctoringSession(params.sessionId);
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
  }, [clearRecoveryNotice, params.sessionId]);
  const recordProctorWarning = useCallback((code: string, message: string) => {
    if (!isStrict || proctorFailedRef.current) return;
    const now = Date.now();
    if (now - (warningCooldownRef.current[code] || 0) < 2000) return;
    warningCooldownRef.current[code] = now;
    logProctorEvent(code, message, true);
    const nextCount = warningCountRef.current + 1;
    warningCountRef.current = nextCount;
    setProctorWarningCount(nextCount);
    setProctorWarnings((previous) => [
      ...previous,
      { id: `${code}-${now}`, code, message, at: new Date(now).toLocaleTimeString() },
    ].slice(-10));
    if (shouldFailForWarningCount(nextCount)) {
      terminateProctorAssessment(`Your round was terminated after reaching the warning limit (${nextCount} warnings).`);
    }
  }, [isStrict, terminateProctorAssessment, logProctorEvent]);
  const beginRecoveryNotice = useCallback((code: string, message: string) => {
    if (!isStrict || proctorFailedRef.current) return;
    const existing = recoveryWarningRef.current[code];
    if (existing) return;
    recordProctorWarning(code, message);
    if (proctorFailedRef.current) return;
    recoveryWarningRef.current[code] = { code, message, at: Date.now() };
    refreshRecoveryNotice();
  }, [clearRecoveryNotice, isStrict, recordProctorWarning, refreshRecoveryNotice, terminateProctorAssessment]);
  // Safety net: a notice never lingers. Non-fullscreen notices expire a few seconds after the last
  // time the condition was seen, so a later recurrence warns again. Fullscreen clears when it returns.
  useEffect(() => {
    if (!isStrict) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      let changed = false;
      for (const code of Object.keys(recoveryWarningRef.current)) {
        const item = recoveryWarningRef.current[code];
        if (code === "fullscreen-exit") {
          if (document.fullscreenElement) { delete recoveryWarningRef.current[code]; changed = true; }
        } else if (now - (item.at || 0) > 5000) {
          delete recoveryWarningRef.current[code]; changed = true;
        }
      }
      if (changed) refreshRecoveryNotice();
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isStrict, refreshRecoveryNotice]);
  const handleProctorWarning = useCallback((code: string, message: string) => {
    if (["camera-ended", "camera-muted", "camera-frame-blank", "camera-face-missing", "camera-face-obscured", "microphone-ended", "microphone-muted", "fullscreen-exit", "face-missing", "multiple-faces", "identity-mismatch", "head-away", "phone-detected"].includes(code)) {
      beginRecoveryNotice(code, message);
    } else {
      recordProctorWarning(code, message);
    }
  }, [beginRecoveryNotice, recordProctorWarning]);
  const clearCameraRecovery = useCallback(() => {
    Object.keys(recoveryWarningRef.current).filter((code) => code.startsWith("camera-")).forEach(clearRecoveryNotice);
  }, [clearRecoveryNotice]);
  const handleProctorEvidence = useCallback((code: string, detail: string) => logProctorEvent(code, detail, false), [logProctorEvent]);
  const handleProctorRecovery = useCallback((code: string) => {
    if (code === "camera") clearCameraRecovery();
    else clearRecoveryNotice(code);
  }, [clearCameraRecovery, clearRecoveryNotice]);

  useEffect(() => {
    const grant = readProctoringGrant(params.sessionId);
    const stream = getProctoringStream(params.sessionId);
    const faceIdentity = getProctoringFaceIdentity(params.sessionId);
    const videoReady = stream?.getVideoTracks().some((track) => track.readyState === "live") ?? false;
    const audioReady = stream?.getAudioTracks().some((track) => track.readyState === "live") ?? false;

    if (!grant || (grant.mode === "strict" && (!videoReady || !audioReady || !faceIdentity))) {
      const setupParams = new URLSearchParams();
      const role = searchParams.get("role");
      const set = searchParams.get("set");
      if (role) setupParams.set("role", role);
      if (set) setupParams.set("set", set);
      const setupQuery = setupParams.toString();
      router.replace(`/tracks/${companySlug}/${roundSlug}/setup${setupQuery ? `?${setupQuery}` : ""}`);
      return;
    }

    setProctorMode(grant.mode);
    setProctorStream(grant.mode === "strict" ? stream : null);
    setProctorFaceIdentity(grant.mode === "strict" ? faceIdentity : null);
    setIsFullscreen(Boolean(document.fullscreenElement));
    setProctorGateReady(true);
  }, [params.sessionId, companySlug, roundSlug, router, searchParams]);

  useEffect(() => {
    if (!proctorGateReady || !isStrict) return;

    let hadFullscreen = Boolean(document.fullscreenElement);
    let lastAwayWarningAt = 0;
    if (!hadFullscreen) {
      beginRecoveryNotice("fullscreen-exit", "Strict monitoring requires fullscreen. Re-enter fullscreen to continue.");
    }
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") {
        const now = Date.now();
        if (now - lastAwayWarningAt > 1500) {
          beginRecoveryNotice("tab-switch", "The assessment tab became hidden. Return to the interview window and keep it in focus.");
        }
        lastAwayWarningAt = now;
      } else {
        clearRecoveryNotice("tab-switch");
      }
    };
    const onBlur = () => {
      const now = Date.now();
      if (document.visibilityState === "visible" && now - lastAwayWarningAt > 1500) {
        lastAwayWarningAt = now;
        beginRecoveryNotice("window-blur", "The assessment window lost focus. Return to the interview window.");
      }
    };
    const onFocus = () => clearRecoveryNotice("window-blur");
    const onFullscreenChange = () => {
      const isNowFullscreen = Boolean(document.fullscreenElement);
      setIsFullscreen(isNowFullscreen);
      if (hadFullscreen && !isNowFullscreen) {
        beginRecoveryNotice("fullscreen-exit", "Fullscreen was exited during strict monitoring. Re-enter fullscreen to continue.");
      } else if (!hadFullscreen && isNowFullscreen) {
        clearRecoveryNotice("fullscreen-exit");
      }
      hadFullscreen = isNowFullscreen;
    };
    const onPaste = (event: ClipboardEvent) => {
      event.preventDefault();
      recordProctorWarning("paste-blocked", "Pasting is disabled during strict monitoring. Enter your work directly in the assessment.");
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    document.addEventListener("paste", onPaste, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      document.removeEventListener("paste", onPaste, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, [proctorGateReady, isStrict, recordProctorWarning, beginRecoveryNotice, clearRecoveryNotice]);

  useEffect(() => {
    if (cleanupTimerRef.current !== null) window.clearTimeout(cleanupTimerRef.current);
    const onPageHide = () => clearProctoringSession(params.sessionId);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      cleanupTimerRef.current = window.setTimeout(() => clearProctoringSession(params.sessionId), 500);
    };
  }, [params.sessionId]);
  const problemParam = searchParams.get("problem");

  const getResolvedProblemId = (c: string, r: string, role: string, setNum: number, override?: string | null) => {
    if (override && PROBLEMS_DATABASE && PROBLEMS_DATABASE[override]) return override;
    const overrideIds = overrideData.sets[c.toLowerCase() + "|" + role + "|" + r + "|" + setNum];
    if (overrideIds && overrideIds.length > 0 && (overrideData.problems[overrideIds[0]] || PROBLEMS_DATABASE[overrideIds[0]])) return overrideIds[0];

    // Generated tracks (Google, Accenture, Zomato): resolve from the registry and fall back to Set 1.
    const tc = getTrackCompany(c);
    if (tc) {
      const fallbackId = tc.getQuestionSet(role, "round-1", 1).problemIds[0];
      const targetSet = tc.getQuestionSet(role, r, setNum);
      const trackProblemId = targetSet && targetSet.problemIds ? targetSet.problemIds[0] : "";
      return trackProblemId && PROBLEMS_DATABASE && PROBLEMS_DATABASE[trackProblemId] ? trackProblemId : fallbackId;
    }
    if (c && c.toLowerCase() === "amazon" && typeof AMAZON_TRACKS !== "undefined") {
      const track = (AMAZON_TRACKS as any)[role];
      if (track && track.rounds) {
        const roundObj = track.rounds.find((rnd: any) => rnd.roundId === r) || track.rounds.find((rnd: any) => rnd.roundId === "round-1");
        if (roundObj && roundObj.sets) {
          const targetSet = roundObj.sets.find((s: any) => s.setId === setNum) || roundObj.sets[0];
          if (targetSet && targetSet.problemIds && targetSet.problemIds.length > 0) {
            const trackProblemId = targetSet.problemIds[0];
            if (PROBLEMS_DATABASE && PROBLEMS_DATABASE[trackProblemId]) {
              return trackProblemId;
            }
          }
        }
      }

      const prefixMap: Record<string, string> = {
        sde_intern: "intern",
        sde_1: "sde1",
        sde_2: "sde2",
        sde_3: "sde3",
        principal: "principal"
      };
      const prefix = prefixMap[role] || "sde1";
      const key = "amz-" + prefix + "-s" + (setNum || 1) + "-q1";
      if (PROBLEMS_DATABASE && PROBLEMS_DATABASE[key]) return key;
    }

    const def = getProblemForRound(c, r);
    return def ? def.id : (PROBLEMS_DATABASE ? Object.keys(PROBLEMS_DATABASE)[0] : "amz-sde1-s1-q1");
  };

  const getInitialParam = (key: string, fallback: string): string => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search).get(key);
      if (p) return p;
    }
    return searchParams.get(key) || fallback;
  };

  const roleParam = (trackCo ? trackCo.normalizeRole(getInitialParam("role", trackCo.defaultRole)) : getInitialParam("role", "sde_1")) as AmazonRole;
  const setParam = parseInt(getInitialParam("set", "1"), 10);

  const [selectedRole, setSelectedRole] = useState<AmazonRole>(roleParam);
  const [selectedSetId, setSelectedSetId] = useState<number>(setParam);
  // Google Rounds 2-4 have one problem per set; Round 1 has two tasks.
  const singleTask = !!trackCo && !isRound1;
  const getQSet = () => {
    const baseSet = trackCo ? trackCo.getQuestionSet(selectedRole, roundSlug, selectedSetId) : getAmazonQuestionSet(selectedRole, roundSlug, selectedSetId);
    const key = companySlug.toLowerCase() + "|" + selectedRole + "|" + roundSlug + "|" + selectedSetId;
    const ids = overrideData.sets[key];
    if (!ids || ids.length === 0 || baseSet.problemIds.some((id) => !overrideData.problems[id] && !PROBLEMS_DATABASE[id])) return baseSet;
    return { ...baseSet, problemIds: ids };
  };
  const [currentQuestionIndex, setCurrentQuestionIndex] = useState<number>(0);
  const [taskScores, setTaskScores] = useState<[number, number]>([0, 0]);
  const [allSetHistory, setAllSetHistory] = useState<any[]>([]);
  const [questionCompleted, setQuestionCompleted] = useState<boolean>(false);
  const [isSetFinished, setIsSetFinished] = useState<boolean>(false);

  const companyData = getCompanyTrackData(companySlug);

  const [currentProblemId, setCurrentProblemId] = useState<string>(
    getResolvedProblemId(companySlug, roundSlug, selectedRole, selectedSetId, problemParam)
  );

  useEffect(() => {
    setCurrentProblemId(getResolvedProblemId(companySlug, roundSlug, selectedRole, selectedSetId, problemParam));
  }, [companySlug, roundSlug, selectedRole, selectedSetId, problemParam, overrideData]);

  const rawProblem = overrideData.problems[currentProblemId] || getProblemById(currentProblemId);
  const problem: ProblemDefinition =
    rawProblem || PROBLEMS_DATABASE["amz-sde1-oa-s1-q1"] || Object.values(PROBLEMS_DATABASE)[0];

  const [language, setLanguage] = useState<SupportedLanguage>("cpp");
  const [code, setCode] = useState<string>(problem?.starterTemplates?.cpp || "");

  const [leftWidthPercent, setLeftWidthPercent] = useState<number>(44);
  const [isDraggingH, setIsDraggingH] = useState<boolean>(false);
  const [isConsoleCollapsed, setIsConsoleCollapsed] = useState<boolean>(false);
  const [consoleHeight, setConsoleHeight] = useState<number>(340);
  const [isDraggingV, setIsDraggingV] = useState<boolean>(false);

  const [activeConsoleTab, setActiveConsoleTab] = useState<ConsoleTab>(isRound1 ? "cases" : "interviewer");
  const [selectedCaseIdx, setSelectedCaseIdx] = useState<number>(0);

  const [vivaPhase, setVivaPhase] = useState<"INITIAL" | "CODING" | "FOLLOW_UPS" | "VERDICT">("INITIAL");
  const [followUpCount, setFollowUpCount] = useState<number>(0);

  // Answer gate bookkeeping (Rounds 2 and 3 only).
  const gateStrikesRef = useRef<number>(0);
  const gateClarRef = useRef<number>(0);
  const gateReaskTotalRef = useRef<number>(0);
  const nonAnswerCountRef = useRef<number>(0);
  const unansweredRef = useRef<string[]>([]);
  const aiRequestInFlightRef = useRef<boolean>(false);
  const resetGate = () => {
    gateStrikesRef.current = 0;
    gateClarRef.current = 0;
  };

  const [isVoiceActive, setIsVoiceActive] = useState<boolean>(true);
  const [aiVoiceMuted, setAiVoiceMuted] = useState<boolean>(false);
  const [isAiSpeaking, setIsAiSpeaking] = useState<boolean>(false);
  const [isAiThinking, setIsAiThinking] = useState<boolean>(false);
  const [isTranscribing, setIsTranscribing] = useState<boolean>(false);

  const [dialogue, setDialogue] = useState<Array<{ id: string; sender: "ai" | "candidate"; text: string; time: string; kind?: DialogueKind }>>(() => {
    if (isRound1) return [];
    const pTitle = problem?.title || "Technical Problem";
    const isGoogleRound = isGoogle || (companyData?.companyName || "").toLowerCase().includes("google");
    const compName = isGoogleRound ? "Google" : (companyData?.companyName || "Amazon");

    let greet = "";
    if (trackCo && (isRound2 || isRound3 || isRound4)) {
      greet = trackCo.greet(isRound2 ? 2 : isRound3 ? 3 : 4, pTitle);
    } else if (isGoogleRound) {
      if (isRound2) {
        greet = "Hello! I am your Google Technical Interviewer for this Data Structures & Algorithms Screen. We will be working on " + pTitle + ". Before writing any code, walk me through your high-level algorithm, invariant guarantees, and expected Big-O time and space complexity.";
      } else if (isRound3) {
        greet = "Welcome to your Google Round 3 Technical Loop: " + pTitle + ". We are evaluating algorithmic rigor and optimal asymptotic scaling. Outline your approach and edge-case handling before writing code.";
      } else if (isRound4) {
        greet = "Hello. I am your Googleyness & Leadership Evaluator for this session. We are assessing how you navigate ambiguity, collaborate effectively, take ownership, and approach real-world engineering challenges. We will begin with: " + pTitle + ". Please walk me through how you approach this scenario, focusing on trade-offs, intellectual humility, and your personal decision-making.";
      } else {
        greet = "Hello. Welcome to your Google technical interview. We will be analyzing " + pTitle + ". Walk me through your design approach.";
      }
    } else {
      if (isRound2) {
        greet = "Hello! I am your Amazon Technical Interviewer for this DSA Viva session. We will be working on " + pTitle + ". Before writing any code, walk me through your high-level algorithm, data structures, and expected time and space complexity.";
      } else if (isRound3) {
        greet = "Welcome to your Amazon Round 3 Technical Loop: " + pTitle + ". First, outline your core class interfaces, thread-safe data structures, and backpressure strategy in the editor above.";
      } else if (isRound4) {
        greet = "Hello. I am your Amazon Bar Raiser for this session. As an independent evaluator, my goal is to assess your alignment with Amazon's Leadership Principles and your technical decision-making in real-world scenarios. We will begin with: " + pTitle + ". Please walk me through your Situation and Task using the STAR framework, focusing strictly on your individual actions ('I', not 'we') and measurable metrics.";
      } else {
        greet = "Hello. Welcome to the " + compName + " technical round. You are solving " + pTitle + ". Before writing code, state your intended algorithm and data structure.";
      }
    }

    return [{
      id: "init-msg-" + Date.now(),
      sender: "ai",
      text: greet,
      time: "Just now"
    }];
  });

  const [isRecording, setIsRecording] = useState<boolean>(false);
  const [recordingSeconds, setRecordingSeconds] = useState<number>(0);
  const [candidateInputText, setCandidateInputText] = useState<string>("");
  const audioChunksRef = useRef<BlobPart[]>([]);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);

  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [testResults, setTestResults] = useState<EvaluationReport | null>(null);

  const [showNextModal, setShowNextModal] = useState<boolean>(false);
  const [showCompletionScorecard, setShowCompletionScorecard] = useState<boolean>(false);
  const [behavioralScorecard, setBehavioralScorecard] = useState<any>(null);
  const [isGeneratingScorecard, setIsGeneratingScorecard] = useState<boolean>(false);
  const scorecardRoundNumber = isRound4 ? 4 : isRound3 ? 3 : isRound2 ? 2 : 1;
  const scorecardRoundTitle = companyData?.roles[selectedRole]?.rounds?.[scorecardRoundNumber - 1]?.title
    || ["Online Assessment", "Technical Screen & Viva", "System Design / LLD", "Bar Raiser"][scorecardRoundNumber - 1];
  const scorecardRoleTitle = companyData?.roles[selectedRole]?.roleTitle
    || selectedRole.replace(/[_-]/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
  const scorecardTaskPoints = currentQuestionIndex === 0 ? taskScores[0] : taskScores[0] + taskScores[1];
  const scorecardTaskMaximum = currentQuestionIndex === 0 ? 50 : 100;
  const scorecardScore = Number(behavioralScorecard?.score ?? Math.round((scorecardTaskPoints / scorecardTaskMaximum) * 100));
  const scorecardVerdict = behavioralScorecard?.verdict
    || (scorecardScore >= 75 ? "Hire" : scorecardScore >= 50 ? "Leaning Hire" : "No Hire");
  const roundOneVerdict = scorecardScore >= 70 ? "Verified" : scorecardScore >= 40 ? "Borderline" : "Failed";
  const roundDurationSeconds = getRoundDurationSeconds(companySlug, selectedRole, roundSlug);
  const [timeLeftSeconds, setTimeLeftSeconds] = useState<number>(roundDurationSeconds);
  const [timeExpired, setTimeExpired] = useState(false);
  const roundLocked = timeExpired || proctorFailed;
  const timerDeadlineRef = useRef<number | null>(null);
  const formatTimer = (totalSeconds: number) => {
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };


  const dialogueContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (dialogueContainerRef.current) {
      dialogueContainerRef.current.scrollTop = dialogueContainerRef.current.scrollHeight;
    }
  }, [dialogue]);

  useEffect(() => {
    if (!proctorGateReady || roundLocked) return;
    if (timerDeadlineRef.current === null) {
      timerDeadlineRef.current = Date.now() + roundDurationSeconds * 1000;
    }
    const updateRemaining = () => {
      if (timerDeadlineRef.current === null) return;
      setTimeLeftSeconds(Math.max(0, Math.ceil((timerDeadlineRef.current - Date.now()) / 1000)));
    };
    updateRemaining();
    const timer = window.setInterval(updateRemaining, 250);
    document.addEventListener("visibilitychange", updateRemaining);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", updateRemaining);
    };
  }, [proctorGateReady, roundDurationSeconds, roundLocked]);

  useEffect(() => {
    if (proctorGateReady && timeLeftSeconds === 0) setTimeExpired(true);
  }, [proctorGateReady, timeLeftSeconds]);

  useEffect(() => {
    let interval: ReturnType<typeof setInterval> | null = null;
    if (isRecording) {
      interval = setInterval(() => {
        setRecordingSeconds((prev) => prev + 1);
      }, 1000);
    } else {
      setRecordingSeconds(0);
    }
    return () => {
      if (interval) clearInterval(interval);
    };
  }, [isRecording]);

  const selectOptimalBarRaiserVoice = (synth: SpeechSynthesis): SpeechSynthesisVoice | null => {
    const voices = synth.getVoices();
    if (!voices || voices.length === 0) return null;

    const preferredNames = [
      "Microsoft Guy Online (Natural) - English (United States)",
      "Microsoft Christopher Online (Natural) - English (United States)",
      "Google US English",
      "Microsoft David - English (United States)",
      "Daniel",
      "Samantha",
      "Alex"
    ];

    for (const name of preferredNames) {
      const match = voices.find(v => v.name.includes(name));
      if (match) return match;
    }

    return voices.find(v => v.lang.startsWith("en-US")) || voices.find(v => v.lang.startsWith("en")) || voices[0];
  };

  const speakText = useCallback((text: string) => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    if (aiVoiceMuted || !isVoiceActive) return;

    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.rate = 1.02;
    utterance.pitch = 0.96;
    const bestVoice = selectOptimalBarRaiserVoice(window.speechSynthesis);
    if (bestVoice) {
      utterance.voice = bestVoice;
    }
    window.speechSynthesis.speak(utterance);
  }, [aiVoiceMuted, isVoiceActive]);

  const postAiMessage = useCallback((text: string, kind?: DialogueKind) => {
    if (!text || text.trim().length === 0) return;

    setDialogue(prev => [
      ...prev,
      {
        id: Math.random().toString(36).substring(2, 9),
        sender: "ai",
        text,
        time: "Just now",
        ...(kind ? { kind } : {})
      }
    ]);

    speakText(text);
  }, [speakText]);

  // Voice hygiene: never keep talking after the candidate leaves the interview (back arrow, close, navigate away).
  useEffect(() => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const stop = () => { try { window.speechSynthesis.cancel(); } catch { /* ignore */ } };
    window.addEventListener("pagehide", stop);
    window.addEventListener("beforeunload", stop);
    window.addEventListener("popstate", stop);
    return () => {
      window.removeEventListener("pagehide", stop);
      window.removeEventListener("beforeunload", stop);
      window.removeEventListener("popstate", stop);
      stop();
    };
  }, []);

  // Speak the opening message of every round (and the Question 2 intro) once, like all later AI messages.
  const spokenOpeningRef = useRef<string>("");
  useEffect(() => {
    if (!proctorGateReady || proctorFailed || dialogue.length !== 1) return;
    const first = dialogue[0];
    if (first.sender !== "ai" || spokenOpeningRef.current === first.id) return;
    const timer = window.setTimeout(() => { spokenOpeningRef.current = first.id; speakText(first.text); }, 700);
    return () => window.clearTimeout(timer);
  }, [proctorGateReady, proctorFailed, dialogue, speakText]);

  const paragraphs = problem?.paragraphs || [];
  const bulletPoints = problem?.bulletPoints || [];
  const examples = (problem?.examples || []) as any[];
  const constraints = problem?.constraints || [];
  const visibleCases = (problem?.visibleTestCases || (problem as any)?.testCases || []) as any[];
  const hiddenCases = (problem?.hiddenTestCases || []) as any[];

  const askAiInterviewer = async (candidateMsg: string) => {
    const lastInterviewerMessage = [...dialogue].reverse().find(m => m.sender === "ai" && !m.kind)?.text || "";
    const intent = parseControlIntent(candidateMsg, lastInterviewerMessage);
    if (intent === "clarify") {
      postAiMessage("Do you want to revise and resubmit your code, move to the next problem, or conclude and generate your scorecard? Please say which one.");
      return;
    }
    if (intent === "conclude") {
      postAiMessage("Understood. Concluding this assessment and generating your evaluation scorecard...");
      setTimeout(() => handleFinishBarRaiserRound(), 500);
      return;
    }
    if (intent === "move_on" && isRound2) {
      if (currentQuestionIndex === 0 && !singleTask) {
        const qSet = getQSet();
        if (qSet && qSet.problemIds && qSet.problemIds.length > 1) {
          handleProceedToNextProblem();
          return;
        }
      }
      postAiMessage("There is no next problem in this set. Say 'conclude' to generate your scorecard.");
      return;
    }
    if (intent === "move_on" && isRound4) {
      if (currentQuestionIndex === 0 && !singleTask && getQSet()?.problemIds?.[1]) {
        postAiMessage("Understood. We’ll leave this scenario unanswered and move to the next one.");
        setTimeout(() => handleProceedToNextProblem(), 500);
      } else {
        postAiMessage("Understood. Concluding this assessment and generating your scorecard...");
        setTimeout(() => handleFinishBarRaiserRound(), 500);
      }
      return;
    }
    if (intent === "retry" && isRound2 && vivaPhase === "CODING") {
      postAiMessage("Take the time you need to revise your implementation, then click 'Submit Solution' to run the stress tests again.");
      return;
    }

    // ANSWER GATE (Rounds 2 and 3 only): arbitrary input never advances the interview.
    // It repeats the same question instead. Fails open: any error means "treat as a normal answer".
    let gateForced = false;
    if ((isRound2 || isRound3 || isRound4) && vivaPhase !== "VERDICT") {
      try {
        const gatePhase: GatePhase = isRound4 ? "BEHAVIORAL" : (isRound3 && vivaPhase === "INITIAL" ? "DRAFTING" : vivaPhase);
        const fallbackQuestion = isRound2 && vivaPhase === "INITIAL"
          ? "Walk me through your approach for " + (problem?.title || "this problem") + ": the algorithm, the data structure, and the expected time and space complexity."
          : "Please walk me through your answer to my last question.";
        const lastQuestion = [...dialogue].reverse().find(m => m.sender === "ai" && !m.kind);
        const currentQuestion = (isRound2 && vivaPhase === "INITIAL") || !lastQuestion
          ? fallbackQuestion
          : lastQuestion.text;

        const decision = decideGate(
          candidateMsg,
          { round: isRound4 ? 4 : isRound2 ? 2 : 3, phase: gatePhase, questionText: currentQuestion, problemTitle: problem?.title },
          { consecutiveNonAnswers: gateStrikesRef.current, clarificationsUsed: gateClarRef.current }
        );
        console.info("[answerGate]", { class: decision.classification, round: isRound4 ? 4 : isRound2 ? 2 : 3, phase: gatePhase, strike: decision.strike });

        const tagLastCandidate = (kind: DialogueKind) => {
          setDialogue(prev => {
            let idx = -1;
            for (let i = prev.length - 1; i >= 0; i--) {
              if (prev[i].sender === "candidate") { idx = i; break; }
            }
            if (idx < 0) return prev;
            const copy = prev.slice();
            copy[idx] = { ...copy[idx], kind };
            return copy;
          });
        };

        if (decision.action === "proceed") {
          if (gatePhase === "CODING" || gatePhase === "DRAFTING") {
            gateStrikesRef.current += 1;
          } else {
            resetGate();
          }
        } else if (decision.action === "nudge") {
          gateStrikesRef.current = decision.strike;
          tagLastCandidate(decision.classification === "clarification" ? "clarification" : "non_answer");
          postAiMessage(gatePhase === "CODING" ? NUDGE_REPLIES.CODING : NUDGE_REPLIES.DRAFTING, "nudge");
          return;
        } else if (decision.action === "clarify") {
          gateClarRef.current = decision.clarificationsUsed;
          gateReaskTotalRef.current += 1;
          tagLastCandidate("clarification");
          postAiMessage(buildClarificationReply(currentQuestion, gateReaskTotalRef.current), "reask");
          return;
        } else if (decision.action === "reask") {
          gateStrikesRef.current = decision.strike;
          gateReaskTotalRef.current += 1;
          nonAnswerCountRef.current += 1;
          tagLastCandidate("non_answer");
          postAiMessage(buildReaskReply(decision.strike, currentQuestion, gateReaskTotalRef.current), "reask");
          return;
        } else if (decision.action === "force_advance") {
          nonAnswerCountRef.current += 1;
          unansweredRef.current = [...unansweredRef.current, currentQuestion];
          if (gatePhase === "BEHAVIORAL") {
            tagLastCandidate("non_answer");
            const hasNextScenario = currentQuestionIndex === 0 && !singleTask && Boolean(getQSet()?.problemIds?.[1]);
            if (hasNextScenario) {
              postAiMessage("We have made several attempts to get a response, so I’m recording this scenario as unanswered and moving to the next one.");
              window.setTimeout(() => handleProceedToNextProblem(), 700);
            } else {
              setQuestionCompleted(true);
              setIsSetFinished(true);
              setVivaPhase("VERDICT");
              postAiMessage("I’m recording this scenario as unanswered and concluding the interview. Your scorecard is ready to generate.");
              window.setTimeout(() => handleFinishBarRaiserRound(), 700);
            }
            return;
          }
          if (gatePhase === "CODING" || gatePhase === "DRAFTING") {
            tagLastCandidate("non_answer");
            setVivaPhase("VERDICT");
            postAiMessage(gatePhase === "CODING"
              ? "I still need a submitted solution before I can assess the technical defense. I’m concluding this attempt now; you can review the scorecard or restart the round."
              : "I still need an architecture in the editor before I can assess the design defense. I’m concluding this attempt now; you can review the scorecard or restart the round.", "nudge");
            window.setTimeout(() => handleFinishBarRaiserRound(), 700);
            return;
          }
          // Safety valve for conversational rounds: mark the answer omitted and advance deterministically.
          gateForced = true;
          resetGate();
        }
      } catch (gateError) {
        console.error("[answerGate] failed open:", gateError);
      }
    }

    // VIVA_LOCK: Round 2 viva cannot start until the code passes every stress test.
    if (isRound2 && vivaPhase === "CODING" && /\b(viva|defen[cs]e|defend|follow[- ]?ups?|start|begin|interview)\b/i.test(candidateMsg)) {
      const lockMsg = (currentQuestionIndex === 0 && !singleTask)
        ? "We cannot start the viva until your solution passes all stress test cases. Please revise your code and click 'Submit Solution' again, or type 'next' to move to the second problem."
        : "We cannot start the viva until your solution passes all stress test cases. Please revise your code and click 'Submit Solution' again, or type 'conclude' to finish the assessment.";
      postAiMessage(lockMsg);
      return;
    }

    // STRICT RULE: If we are in INITIAL phase, ANY (real) answer from candidate immediately
    // commands them to write the code in the editor, and switches phase to CODING.
    if (isRound2 && vivaPhase === "INITIAL") {
      setVivaPhase("CODING");
      const codingOrder = "Understood. Please go ahead and write your implementation in the code editor above. Test your solution against the sample cases, and click 'Submit Solution' when ready.";
      postAiMessage(codingOrder);
      if (typeof speakText === "function") speakText(codingOrder);
      return;
    }

    // Coding and design work must be submitted from the editor; chat text cannot start a viva.
    if (isRound2 && vivaPhase === "CODING") {
      if (gateStrikesRef.current >= MAX_CONSECUTIVE_NON_ANSWERS) {
        postAiMessage("The implementation has not been submitted after several reminders. I’m concluding this attempt and generating the scorecard.", "nudge");
        setVivaPhase("VERDICT");
        window.setTimeout(() => handleFinishBarRaiserRound(), 700);
        return;
      }
      postAiMessage("I’m ready to review your implementation. Please revise it in the editor and click 'Submit Solution'; chat responses do not start the technical defense.", "nudge");
      return;
    }
    if (isRound3 && vivaPhase === "INITIAL") {
      if (gateStrikesRef.current >= MAX_CONSECUTIVE_NON_ANSWERS) {
        postAiMessage("The architecture has not been submitted after several reminders. I’m concluding this attempt and generating the scorecard.", "nudge");
        setVivaPhase("VERDICT");
        window.setTimeout(() => handleFinishBarRaiserRound(), 700);
        return;
      }
      postAiMessage("Please put your architecture in the design editor above and click 'Submit Architecture Defense'. I’ll begin the design questions once it is submitted.", "nudge");
      return;
    }

    setIsAiThinking(true);
    const interviewerRequestAbort = new AbortController();
    const interviewerRequestTimeout = window.setTimeout(() => interviewerRequestAbort.abort(), 30_000);
    try {
      const res = await fetch("/api/crucible/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: interviewerRequestAbort.signal,
        body: JSON.stringify({
          problemId: problem.id,
          company: companySlug,
          roleTitle: companyData?.roles[selectedRole]?.roleTitle || selectedRole,
          problemTitle: problem.title,
          problemDescription: (problem.paragraphs || []).join(" "),
          isRound2: isRound2,
          isRound3: isRound3,
          isRound4: isRound4,
          roundSlug: roundSlug,
          category: isRound4 ? (trackCo ? trackCo.r4Label : "Behavioral") : (problem.category || "Algorithms"),
          difficulty: isRound4 ? (trackCo ? trackCo.r4Difficulty : "Bar Raiser") : (problem.difficulty || "Medium"),
          candidateMessage: candidateMsg,
          dialogueHistory: dialogue.slice(-12),
          ...(gateForced ? { gateForced: true } : {}),
          vivaPhase,
          code,
          questionIndex: currentQuestionIndex,
          totalQuestions: singleTask ? 1 : 2,
          followUpCount,
        })
      });
      const data = await res.json();
      const aiReply = data?.reply || "Understood. Please continue with your implementation.";
      const nextFollowUpCount = vivaPhase === "FOLLOW_UPS" ? followUpCount + 1 : followUpCount;
      const completesViva = vivaPhase === "FOLLOW_UPS" && (data?.isCompleted || nextFollowUpCount >= 3);
      if (!completesViva) postAiMessage(aiReply);

      if (vivaPhase === "FOLLOW_UPS") {
        setFollowUpCount(nextFollowUpCount);
        if (completesViva) {
            setVivaPhase("VERDICT");
            if (isRound3) {
              const finishMsg = "Thank you for the comprehensive architectural defense. You have concluded your Round 3 System Design assessment! Please click 'Conclude & Score' at the top right to finalize your round.";
              postAiMessage(finishMsg);
              if (typeof speakText === "function") speakText(finishMsg);
            } else if (isRound2) {
              const isTask1 = currentQuestionIndex === 0 && !singleTask;
              if (isTask1) {
                const r2FinishMsg = "Thank you for defending your implementation. We have completed Question 1 of this Technical Viva! Please proceed to Question 2.";
                postAiMessage(r2FinishMsg);
                if (typeof speakText === "function") speakText(r2FinishMsg);
                setShowNextModal(true);
              } else {
                const r2FinalMsg = "Excellent defense. You have completed both technical problems and algorithmic grilling for this round! Finalizing your evaluation scorecard now...";
                postAiMessage(r2FinalMsg);
                if (typeof speakText === "function") speakText(r2FinalMsg);
                setTimeout(() => {
                  handleFinishBarRaiserRound();
                }, 1500);
              }
            }
        }
      }
    } catch (err) {
      console.error("[AI INTERVIEWER FETCH ERROR]:", err);
      postAiMessage(isRound4
        ? "I hit a temporary issue preparing the next question. Please send your answer again in a moment, or use 'Conclude & Score' when you are ready."
        : isRound3
          ? "I hit a temporary issue preparing the follow-up. Your architecture is saved; please try your response again in a moment."
          : "I hit a temporary issue preparing the follow-up. Your code is unchanged; please try your response again in a moment.");
    } finally {
      window.clearTimeout(interviewerRequestTimeout);
      setIsAiThinking(false);
    }
  };

  const handleCandidateSubmit = async (textToSend?: string) => {
    if (roundLocked || proctorFailedRef.current) return;
    const text = (textToSend !== undefined ? textToSend : candidateInputText).trim();
    if (!text || aiRequestInFlightRef.current || isAiThinking) return;
    aiRequestInFlightRef.current = true;

    // Round 4: only real answers count toward the 4-turn limit. Rubbish is re-asked by the answer gate.
    const currentCandidateTurns = dialogue.filter(m => m.sender === "candidate" && !m.kind).length;
    const thisIsRealAnswer = classifyCandidateMessage(text, { round: 4, phase: "BEHAVIORAL", problemTitle: problem?.title }).classification === "answer";
    const isFourthTurn = isRound4 && thisIsRealAnswer && (currentCandidateTurns + 1 >= 4);

    const candidateMsg = {
      id: Math.random().toString(36).substring(2, 9),
      sender: "candidate" as const,
      text,
      time: "Just now"
    };

    setCandidateInputText("");

    if (isFourthTurn) {
      setQuestionCompleted(true);
      setVivaPhase("VERDICT");
      const isQuestion1 = (currentQuestionIndex === 0 && !singleTask);

      const finishText = isQuestion1
        ? "Thank you for the thorough walkthrough. We have completed Question 1 of this set! Please click 'Conclude & Score' at the top right to proceed to Question 2."
        : "Thank you. You have successfully completed both scenarios of this Bar Raiser session! Please click 'Conclude & Score' at the top right to finalize your round and review your comprehensive evaluation.";

      if (!isQuestion1) {
        setIsSetFinished(true);
      }

      setDialogue(prev => [
        ...prev,
        candidateMsg,
        {
          id: Math.random().toString(36).substring(2, 9),
          sender: "ai" as const,
          text: finishText,
          time: "Just now"
        }
      ]);

      if (typeof speakText === "function") {
        speakText(finishText);
      }
      aiRequestInFlightRef.current = false;
      return;
    }

    setDialogue(prev => [...prev, candidateMsg]);
    try {
      await askAiInterviewer(text);
    } finally {
      aiRequestInFlightRef.current = false;
    }
  };

  const startRecording = async () => {
    if (roundLocked || proctorFailedRef.current) return;
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
      setIsAiSpeaking(false);
    }

    setCandidateInputText("");
    audioChunksRef.current = [];

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;

      const mediaRecorder = new MediaRecorder(stream, { mimeType: "audio/webm" });
      mediaRecorderRef.current = mediaRecorder;

      mediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          audioChunksRef.current.push(e.data);
        }
      };

      mediaRecorder.start(200);
      setIsRecording(true);
    } catch (err) {
      console.error("Microphone error:", err);
      alert("Microphone permission was not granted or device is in use. Please check browser permissions or type your answer.");
    }
  };

  const stopAndSubmitRecording = async () => {
    setIsRecording(false);

    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      mediaRecorderRef.current.stop();
    }

    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach(t => t.stop());
      mediaStreamRef.current = null;
    }

    await new Promise(r => setTimeout(r, 300));

    if (audioChunksRef.current.length > 0) {
      setIsTranscribing(true);
      try {
        const audioBlob = new Blob(audioChunksRef.current, { type: "audio/webm" });
        const formData = new FormData();
        formData.append("audio", audioBlob);

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 7000);
        const res = await fetch("/api/crucible/transcribe", {
          signal: controller.signal,
          method: "POST",
          body: formData,
        });
        clearTimeout(timeoutId);

        if (res.ok) {
          const data = await res.json();
          const spoken = (data.text || "").trim();
          if (spoken.length > 0) {
            handleCandidateSubmit(spoken);
            return;
          }
        }
      } catch (e) {
        console.error("Transcription call error:", e);
      } finally {
        setIsTranscribing(false);
      }
    }

    postAiMessage("I couldn't hear any speech from your microphone. Please make sure your mic is selected properly or type your response in the box.");
  };

  const handleRunCode = () => {
    if (roundLocked || proctorFailedRef.current) return;
    setIsRunning(true);
    setIsConsoleCollapsed(false);
    setActiveConsoleTab("results");

    setTimeout(async () => {
      const evaluation =
        (await runInSandbox({ language, code, problemId: problem.id, company: String((problem as any)?.company || ""), includeHidden: false, visible: visibleCases })) ??
        executeCandidateCode(problem.id, code, language, visibleCases);
      setTestResults(evaluation);
      setIsRunning(false);

      if (evaluation.status !== "Accepted") {
        postAiMessage("Your test cases failed: " + ((evaluation.cases.find((c) => !c.passed) || evaluation.cases[0])?.output || "Output mismatched") + ". Refine your implementation in the editor.");
      } else {
        postAiMessage("Your visible test cases passed. When ready, click 'Submit Solution' to start the technical defense.");
      }
    }, 600);
  };

  const handleSubmitCode = () => {
    if (roundLocked || proctorFailedRef.current) return;
    if (isRound3) {
      const trimmedCode = code.trim();
      const architectureWords = trimmedCode.match(/[a-zA-Z]{3,}/g) || [];
      const hasArchitectureConcept = /\b(class|interface|service|component|queue|thread|cache|database|replica|shard|partition|api|endpoint|latency|throughput|failure|retry|backpressure|schema|index|worker|publisher|subscriber|load balanc|consisten|storage|stream|table|entity|module)\b/i.test(trimmedCode);
      if (!trimmedCode || trimmedCode.length < 40 || architectureWords.length < 6 || !hasArchitectureConcept) {
        postAiMessage("Please outline your core class interfaces, concurrency primitives, or architectural components in the editor before submitting for technical defense.");
        setActiveConsoleTab("interviewer");
        return;
      }
      setIsRunning(true);
      setActiveConsoleTab("interviewer");
      setVivaPhase("FOLLOW_UPS");
      setFollowUpCount(0);
      resetGate();

      setTimeout(() => {
        setIsRunning(false);
        const designPrompt = "I have reviewed your architectural specifications and class definitions. Let's dive deep into your design: Walk me through your concurrency model, how you handle subscriber backpressure, and your failure recovery mechanisms.";
        postAiMessage(designPrompt);
        if (typeof speakText === "function") speakText(designPrompt);
      }, 600);
      return;
    }

    setIsRunning(true);
    setIsConsoleCollapsed(false);
    setActiveConsoleTab("results");

    setTimeout(async () => {
      const cleanCode = code.trim();
      const starterTemplate = (problem?.starterTemplates && problem?.starterTemplates[language]) || "";
      
      const isBlankOrUnchanged = 
        !cleanCode || 
        cleanCode.length < 25 || 
        cleanCode === starterTemplate.trim();

      const combinedCases = [...(visibleCases || []), ...(hiddenCases || [])];
      let evaluation: EvaluationReport | null = isBlankOrUnchanged
        ? null
        : await runInSandbox({ language, code, problemId: problem ? problem.id : "q1", company: String((problem as any)?.company || ""), includeHidden: true, visible: visibleCases });
      if (!evaluation) evaluation = executeCandidateCode(problem ? problem.id : "q1", code, language, combinedCases);
      setIsRunning(false);

      if (isBlankOrUnchanged) {
        evaluation = {
          status: "Wrong Answer",
          passedTests: 0,
          totalTests: combinedCases.length,
          visiblePassed: 0,
          visibleTotal: visibleCases.length,
          hiddenPassed: 0,
          hiddenTotal: hiddenCases.length,
          runtimeMs: 0,
          memoryKb: 0,
          cases: visibleCases.map((cs: any, i: number) => ({
            id: cs.id ?? i + 1,
            isHidden: false,
            input: cs.input,
            expected: cs.expectedOutput,
            output: cleanCode.length === 0 ? "Empty code submitted." : "Starter template was unmodified.",
            passed: false,
            runtime: "0ms"
          }))
        } as unknown as EvaluationReport;
      }

      setTestResults(evaluation);

      const passedCases = (evaluation.cases || []).filter((cs: any) => cs.passed).length;
      const totalCount = (evaluation.cases || []).length || combinedCases.length || 1;
      const isAccepted = evaluation.status === "Accepted" && passedCases === totalCount;
      const taskEarned = isAccepted ? 50 : Math.round((passedCases / totalCount) * 50);

      setTaskScores(prev => {
        const updated: [number, number] = [prev[0], prev[1]];
        updated[currentQuestionIndex] = taskEarned;
        return updated;
      });

      if (isRound1) {
        setTimeout(() => {
          setShowCompletionScorecard(true);
        }, 900);
      } else {
        if (isAccepted) {
          setActiveConsoleTab("interviewer");
          setVivaPhase("FOLLOW_UPS");
          setFollowUpCount(0);
          resetGate();
          const passMsg = "Your code passed all stress tests. Let's begin your technical defense: explain the runtime and space bounds of your solution.";
          postAiMessage(passMsg);
          if (typeof speakText === "function") speakText(passMsg);
        } else {
          setActiveConsoleTab("interviewer");
          const isTask1 = currentQuestionIndex === 0 && !singleTask;
          const failMsg = isTask1
            ? `Your solution did not pass all stress test cases (${passedCases}/${totalCount} passed). In this technical round, we cannot conduct the viva defense until your implementation passes. Would you like to revise your code, or would you prefer to move to the second problem?`
            : `Your solution did not pass all stress test cases (${passedCases}/${totalCount} passed). Because this is the final problem of Round 2, we cannot conduct the viva defense on failing code. Would you like to revise your implementation, or conclude the assessment and generate your scorecard?`;
          postAiMessage(failMsg);
          if (typeof speakText === "function") speakText(failMsg);
        }
      }
    }, 700);
  };

  const handleProceedToNextProblem = () => {
    const qSet = getQSet();
    if (qSet && qSet.problemIds && qSet.problemIds.length > 1) {
      const nextProblemId = qSet.problemIds[1];

      // Archive current dialogue history before switching
      setAllSetHistory(prev => [...prev, ...dialogue]);

      setCurrentProblemId(nextProblemId);
      setCurrentQuestionIndex(1);
      setShowNextModal(false);
      setTestResults(null);
      setVivaPhase("INITIAL");
      resetGate();
      setActiveConsoleTab(isRound1 ? "cases" : "interviewer");

      const p = getProblemById(nextProblemId);
      if (p && p.starterTemplates && p.starterTemplates[language]) {
        setCode(p.starterTemplates[language]);
      }

      // Start fresh dialogue for Question 2
      const nextTitle = p?.title || "Question 2";
      setDialogue([{
        id: "q2-init-" + Date.now(),
        sender: "ai",
        text: isRound4
          ? "Thank you. Let's move to our second Leadership Principle scenario: " + nextTitle + ". Walk me through a situation where you faced this challenge, focusing on your individual ownership and the end result."
          : "Hello! We are now on Question 2: " + nextTitle + ". Before writing any code, walk me through your planned algorithm, data structures, and expected time and space complexity.",
        time: "Just now"
      }]);
    }
  };

  const handleFinishBarRaiserRound = async () => {
    if (proctorFailedRef.current) return;
    setIsGeneratingScorecard(true);
    setShowCompletionScorecard(true);
    try {
      const res = await fetch("/api/crucible/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: code || "",
          isRound2: isRound2,
          isRound3: isRound3,
          isRound4: isRound4,
          roundSlug: roundSlug,
          problemId: problem ? problem.id : "",
          company: companySlug,
          problemTitle: problem ? problem.title : "Technical Round",
          problemDescription: problem ? (problem.paragraphs || []).join(" ") : "",
          dialogueHistory: modelHistory([...(allSetHistory || []), ...(dialogue || [])]),
          candidateTestScore: singleTask ? (taskScores[0] || 0) : ((taskScores[0] || 0) / 2) + ((taskScores[1] || 0) / 2),
          ...(nonAnswerCountRef.current > 0 ? { nonAnswerCount: nonAnswerCountRef.current, unansweredQuestions: unansweredRef.current } : {}),
          evaluateScorecard: true
        })
      });
      const data = await res.json();
      if (data?.scorecard) {
        setBehavioralScorecard(data.scorecard);
        fetch("/api/history", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ company: companySlug, role: selectedRole, round: roundSlug, setId: selectedSetId, score: data.scorecard.score ?? null, verdict: data.scorecard.verdict ?? null }) }).catch(() => undefined);
      }
    } catch (e) {
      console.error("Failed to generate scorecard:", e);
    } finally {
      setIsGeneratingScorecard(false);
    }
  };

  const handleReturnToPipeline = () => {
    clearProctoringSession(params.sessionId);
    if (typeof document !== "undefined" && document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    }
    const flag = isRound1
      ? "round1Completed=true"
      : isRound2
      ? "round2Completed=true"
      : isRound3
      ? "round3Completed=true"
      : "round4Completed=true";
    router.push(`/tracks/${companySlug}?${flag}`);
  };

  const handleProctorFailureReturn = () => {
    clearProctoringSession(params.sessionId);
    if (typeof document !== "undefined" && document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    }
    router.replace(`/tracks/${companySlug}`);
  };

  const handleMouseDownH = () => setIsDraggingH(true);
  const handleMouseDownV = () => setIsDraggingV(true);

  const handleMouseMove = useCallback(
    (e: MouseEvent) => {
      if (isDraggingH) {
        const newPercent = (e.clientX / window.innerWidth) * 100;
        if (newPercent > 25 && newPercent < 75) setLeftWidthPercent(newPercent);
      }
      if (isDraggingV) {
        const newHeight = window.innerHeight - e.clientY;
        if (newHeight > 100 && newHeight < window.innerHeight * 0.75) {
          setConsoleHeight(newHeight);
          setIsConsoleCollapsed(false);
        }
      }
    },
    [isDraggingH, isDraggingV]
  );

  const handleMouseUp = useCallback(() => {
    setIsDraggingH(false);
    setIsDraggingV(false);
  }, []);

  useEffect(() => {
    if (isDraggingH || isDraggingV) {
      window.addEventListener("mousemove", handleMouseMove);
      window.addEventListener("mouseup", handleMouseUp);
    }
    return () => {
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseup", handleMouseUp);
    };
  }, [isDraggingH, isDraggingV, handleMouseMove, handleMouseUp]);

  const tabClass = (tab: ConsoleTab, activeColor: string) =>
    "flex items-center gap-1.5 py-1 cursor-pointer " +
    (activeConsoleTab === tab && !isConsoleCollapsed
      ? "text-white border-b-2 " + activeColor
      : "text-slate-400 hover:text-slate-200");

  const toggleFullscreen = () => {
    if (typeof document === "undefined") return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => recordProctorWarning("fullscreen-error", "The browser could not exit fullscreen."));
    } else if (document.documentElement.requestFullscreen) {
      // Called straight from a click so the browser allows it. A refusal is not counted as a warning.
      void document.documentElement.requestFullscreen().then(() => { clearRecoveryNotice("fullscreen-exit"); setIsFullscreen(true); }).catch(() => {
        window.alert("Your browser blocked fullscreen. Press F11 (or use the browser menu) to go fullscreen, then continue.");
      });
    } else {
      recordProctorWarning("fullscreen-unavailable", "Fullscreen is not supported by this browser.");
    }
  };

  if (!proctorGateReady) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-[#1A1A1A] px-6 text-center text-slate-100">
        <div className="max-w-md space-y-3">
          <ShieldCheck className="mx-auto h-10 w-10 text-amber-400" />
          <h1 className="text-xl font-black">Preparing your assessment</h1>
          <p className="text-sm text-slate-400">We’re checking your pre-flight selection and camera access before opening the round.</p>
        </div>
      </main>
    );
  }

  if (isDebuggingRound && (companySlug.toLowerCase() === "google" || companySlug.toLowerCase() === "amazon")) {
    const requestedDebugId = searchParams.get("problem") || `${companySlug.toLowerCase()}-debug-01`;
    const debugScenario = getDebuggingScenario(requestedDebugId)
      || getDebuggingScenario(`${companySlug.toLowerCase()}-debug-01`);
    if (debugScenario) {
      return <DebuggingRoundCockpit
        scenario={debugScenario}
        companyName={companyData.companyName || debugScenario.company}
        roleTitle={companyData.roles[selectedRole]?.roleTitle || selectedRole}
        strict={isStrict}
        stream={proctorStream}
        faceIdentity={proctorFaceIdentity}
        warnings={proctorWarnings}
        warningCount={proctorWarningCount}
        warningLimit={MAX_PROCTOR_WARNINGS}
        failed={proctorFailed}
        failureMessage={proctorFailureMessage}
        locked={roundLocked}
        timeLeftSeconds={timeLeftSeconds}
        onWarning={handleProctorWarning}
        recoveryNotice={recoveryNotice}
        onRecovery={handleProctorRecovery}
      />;
    }
  }

  return (
    <div className="h-screen w-screen bg-[#1A1A1A] text-slate-200 flex flex-col overflow-hidden font-sans select-none">

      {/* ───────── Header ───────── */}
      <header className="h-12 bg-[#262626] border-b border-black/40 px-4 flex items-center justify-between shrink-0 z-30">
        <div className="flex items-center gap-3">
          {isStrict && !proctorFailed && !showCompletionScorecard ? (
            <span aria-disabled="true" title="Finish the proctored assessment before leaving this round" className="flex cursor-not-allowed items-center gap-2 opacity-80">
              <span className="font-extrabold text-sm text-white tracking-tight">
                DAY-ZERO // <span className="text-amber-500 uppercase">{companyData?.companyName || "OA"}</span>
              </span>
            </span>
          ) : (
            <Link href={"/tracks/" + companySlug} className="flex items-center gap-2 group">
              <span className="font-extrabold text-sm text-white tracking-tight">
                DAY-ZERO // <span className="text-amber-500 uppercase">{companyData?.companyName || "OA"}</span>
              </span>
            </Link>
          )}
          <span className="h-4 w-[1px] bg-white/20 mx-1" />
          <div className="flex items-center gap-2">
            <span className="text-xs font-mono font-bold text-slate-300 bg-[#333333] px-2.5 py-1 rounded-md border border-white/10">
              Set {selectedSetId} • Task {currentQuestionIndex + 1}/{problem?.totalTasks || 2}
            </span>
            <span className="text-xs font-semibold text-amber-400 bg-amber-950/40 border border-amber-500/30 px-3 py-1 rounded-md">
              {problem?.title || "Amazon Assessment Problem"}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <button
            onClick={() => setIsVoiceActive(!isVoiceActive)}
            className={"flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all cursor-pointer " + (isVoiceActive ? "bg-indigo-600/30 border-indigo-500/40 text-indigo-300" : "bg-[#333333] border-white/10 text-slate-400 hover:text-slate-200")}
          >
            {isVoiceActive ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
            <span>{isVoiceActive ? "AI Voice On" : "AI Voice Muted"}</span>
          </button>

            {isStrict && (
            <span className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold text-rose-400 bg-rose-950/40 border border-rose-500/30">
              <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse" />
                <span>STRICT MONITORING</span>
            </span>
          )}

            {isStrict && (
              <span className="rounded-lg border border-amber-500/40 bg-amber-950/40 px-2.5 py-1.5 text-[10px] font-bold text-amber-300" aria-live="polite">
                {Math.max(0, MAX_PROCTOR_WARNINGS - proctorWarningCount)} WARNINGS LEFT
              </span>
            )}

            <button
              type="button"
              onClick={toggleFullscreen}
              className="flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#333333] px-2.5 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700"
              title={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
            >
              {isFullscreen ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
              <span className="hidden sm:inline">{isFullscreen ? "Fullscreen" : "Go fullscreen"}</span>
            </button>

          <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-mono font-bold bg-[#333333] border border-white/10 text-amber-400">
            <Clock className="h-3.5 w-3.5" />
              <span className={timeLeftSeconds <= 300 ? "text-rose-300" : undefined} aria-live="off">{formatTimer(timeLeftSeconds)}</span>
          </div>

          <div className="flex items-center gap-2">
            {!isRound3 && (
              <button
                onClick={handleRunCode}
                disabled={isRunning || roundLocked}
                className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-bold text-slate-100 bg-[#3D3D3D] hover:bg-[#4A4A4A] border border-white/10 cursor-pointer disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5 text-emerald-400" />
                <span>Run</span>
              </button>
            )}
            <button
              onClick={handleSubmitCode}
              disabled={isRunning || roundLocked}
              className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-500 shadow-md cursor-pointer disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              <span>{isRound3 ? "Submit Architecture Defense" : "Submit Solution"}</span>
            </button>
            {isRound3 && (
              <button
                onClick={handleFinishBarRaiserRound}
                disabled={isRunning || isGeneratingScorecard || roundLocked}
                className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-bold text-white bg-gradient-to-r from-amber-600 to-orange-600 hover:from-amber-500 hover:to-orange-500 border border-amber-400/30 shadow-md cursor-pointer disabled:opacity-50 transition-all"
                title="Conclude assessment and review evaluation scorecard"
              >
                <Award className="h-3.5 w-3.5 text-amber-200" />
                <span>Conclude &amp; Score</span>
              </button>
            )}
              {isRound1 && (
                <button
                  onClick={() => {
                      const clean = (code || "").trim();
                      const hasValidCode = clean.length > 25 && (clean.includes("return") || clean.includes("def ") || clean.includes("function") || clean.includes("class"));
                      const totalVisible = (visibleCases && visibleCases.length) || 2;
                      const totalHidden = (hiddenCases && hiddenCases.length) || 3;
                      const totalCases = totalVisible + totalHidden;
                      // If candidate skipped without valid code, earned is 0; otherwise evaluate partial credit (1 test passed)
                      const passedCount = hasValidCode ? 1 : 0;
                      const earned = Math.round((passedCount / totalCases) * 50);

                      setTaskScores(prev => {
                        const updated: [number, number] = [prev[0], prev[1]];
                        updated[currentQuestionIndex] = earned;
                        return updated;
                      });

                      if (currentQuestionIndex === 0) {
                        setShowCompletionScorecard(true);
                      } else {
                        setIsSetFinished(true);
                        setShowCompletionScorecard(true);
                      }
                    }}
                  disabled={isRunning || roundLocked}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-300 bg-slate-800 hover:bg-slate-700 border border-white/10 shadow-sm cursor-pointer disabled:opacity-50 transition-all"
                  title="Advance to next task or finish with current test case results"
                >
                  <span>{currentQuestionIndex === 0 ? "Skip to Task 2 →" : "Finish Assessment"}</span>
                </button>
              )}
            {(isRound2 || isRound4) && (
              <button
                onClick={handleFinishBarRaiserRound}
                disabled={isRunning || isGeneratingScorecard}
                className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-bold text-white bg-gradient-to-r from-amber-600 to-orange-600 hover:from-amber-500 hover:to-orange-500 border border-amber-400/30 shadow-md cursor-pointer disabled:opacity-50 transition-all"
                title="Conclude assessment and review evaluation scorecard"
              >
                <Award className="h-3.5 w-3.5 text-amber-200" />
                <span>Conclude &amp; Score</span>
              </button>
            )}
          </div>
        </div>
      </header>

      {isStrict && recoveryNotice && (
        <ProctorRecoveryNotice
          code={recoveryNotice.code}
          message={recoveryNotice.message}
          warningsLeft={Math.max(0, MAX_PROCTOR_WARNINGS - proctorWarningCount)}
          showFullscreenButton={!isFullscreen}
          onReenterFullscreen={toggleFullscreen}
        />
      )}


      {/* ───────── Main Content Split Panes ───────── */}
      <div className="flex-1 flex min-h-0 relative">
        {/* Left Pane: Problem Description */}
        <section
          style={{ width: `${leftWidthPercent}%` }}
          className="h-full bg-[#1F1F1F] border-r border-black/40 overflow-y-auto p-6 space-y-6"
        >
          <div>
            <div className="flex items-center gap-2 mb-2">
              <span className="text-xs font-bold uppercase tracking-wider text-amber-500 font-mono">
                {isRound4 ? (trackCo ? trackCo.r4Label : "Behavioral Leadership Principle") : isRound3 ? (trackCo ? trackCo.r3Label : "Architecture Specification") : isRound2 ? "Technical Problem & Viva Defense" : (problem?.category || "Problem Description")}
              </span>
            </div>
            <h1 className="text-2xl font-bold text-white">{problem?.title}</h1>
            {isStrict && proctorStream && (
              <ProctoringCameraTile stream={proctorStream} faceIdentity={proctorFaceIdentity} onWarning={handleProctorWarning} onRecovery={handleProctorRecovery} onEvidence={handleProctorEvidence} />
            )}
          </div>

          <div className="space-y-4 text-sm leading-relaxed text-slate-300">
            {paragraphs.map((p, idx) => (
              <p key={idx}><FormatText text={p} /></p>
            ))}

            {bulletPoints.length > 0 && (
              <ul className="list-disc pl-5 space-y-2">
                {bulletPoints.map((b, idx) => (
                  <li key={idx}><FormatText text={b} /></li>
                ))}
              </ul>
            )}
          </div>

          {examples.length > 0 && (
            <div className="space-y-4 pt-4 border-t border-white/5">
              <h2 className="text-xs font-bold uppercase tracking-wider text-slate-400">Examples</h2>
              {examples.map((ex, idx) => (
                <div key={idx} className="bg-[#262626] border border-white/5 rounded-xl p-3.5 space-y-2 text-xs font-mono">
                  <div><span className="text-slate-400">Input:</span> <span className="text-slate-200">{ex.input}</span></div>
                  <div><span className="text-slate-400">Output:</span> <span className="text-emerald-400 font-bold">{ex.output}</span></div>
                  {ex.explanation && <div><span className="text-slate-400">Explanation:</span> <span className="text-slate-300">{ex.explanation}</span></div>}
                </div>
              ))}
            </div>
          )}

          {constraints.length > 0 && (
            <div className="space-y-3 pt-4 border-t border-white/5">
              <h2 className="text-xs font-bold uppercase tracking-wider text-slate-400">Constraints</h2>
              <ul className="list-disc pl-5 space-y-1.5 text-xs text-slate-300 font-mono">
                {constraints.map((c, idx) => (
                  <li key={idx}>{c}</li>
                ))}
              </ul>
            </div>
          )}
        </section>

        {/* Horizontal Drag Handle */}
        <div
          onMouseDown={handleMouseDownH}
          className="w-1.5 bg-black/40 hover:bg-amber-500/60 cursor-col-resize shrink-0 transition-colors z-20"
        />

        {/* Right Pane: Code Editor + Interactive Viva Console */}
        <section
          style={{ width: `${100 - leftWidthPercent}%` }}
          className="h-full flex flex-col min-w-0"
        >
          {/* Monaco Editor */}
          <div className="flex-1 min-h-0">
            <Editor
              height="100%"
              language={language}
              theme="vs-dark"
              value={code}
              onChange={(value) => setCode(value ?? "")}
              options={{
                fontSize: 14,
                minimap: { enabled: false },
                scrollBeyondLastLine: false,
                automaticLayout: true,
                readOnly: roundLocked
              }}
            />
          </div>

          {/* Vertical drag handle */}
          <div
            onMouseDown={handleMouseDownV}
            className="h-1.5 bg-black/40 hover:bg-amber-500/60 cursor-row-resize shrink-0 transition-colors"
          />

          {/* Console */}
          <div
            className="bg-[#262626] border-t border-black/40 flex flex-col shrink-0"
            style={{ height: isConsoleCollapsed ? 44 : consoleHeight }}
          >
            {/* Console tab bar */}
            <div className="h-11 px-4 flex items-center justify-between border-b border-white/5 shrink-0 text-xs font-semibold">
              <div className="flex items-center gap-5">
                {!isRound1 && (
                  <button
                    onClick={() => {
                      setActiveConsoleTab("interviewer");
                      setIsConsoleCollapsed(false);
                    }}
                    className={"flex items-center gap-2 py-1 cursor-pointer " + (
                      activeConsoleTab === "interviewer" && !isConsoleCollapsed
                        ? "text-indigo-400 border-b-2 border-indigo-400 font-bold"
                        : "text-slate-400 hover:text-slate-200"
                    )}
                  >
                    <Bot className="h-4 w-4" />
                    <span>AI Technical Viva ({dialogue.length})</span>
                    {isAiSpeaking && (
                      <span className="flex items-center gap-1 text-[10px] text-cyan-400 font-mono">
                        <span className="inline-block w-1.5 h-3 bg-cyan-400 animate-pulse rounded-full" />
                        <span className="inline-block w-1.5 h-4 bg-cyan-400 animate-pulse delay-75 rounded-full" />
                        <span className="inline-block w-1.5 h-2 bg-cyan-400 animate-pulse delay-150 rounded-full" />
                      </span>
                    )}
                  </button>
                )}

                <button
                  onClick={() => {
                    setActiveConsoleTab("cases");
                    setIsConsoleCollapsed(false);
                  }}
                  className={tabClass("cases", "border-amber-500")}
                >
                  <Eye className="h-3.5 w-3.5 text-emerald-400" />
                  <span>Visible Cases ({visibleCases.length})</span>
                </button>

                <button
                  onClick={() => {
                    setActiveConsoleTab("hidden");
                    setIsConsoleCollapsed(false);
                  }}
                  className={tabClass("hidden", "border-amber-500")}
                >
                  <Lock className="h-3.5 w-3.5 text-amber-400" />
                  <span>Hidden Tests ({hiddenCases.length})</span>
                </button>

                <button
                  onClick={() => {
                    setActiveConsoleTab("results");
                    setIsConsoleCollapsed(false);
                  }}
                  className={tabClass("results", "border-amber-500")}
                >
                  <Terminal className="h-3.5 w-3.5 text-primary" />
                  <span>Test Results</span>
                  {testResults && (
                    <span className={"text-[10px] px-1.5 py-0.5 rounded font-bold " + (
                      testResults.status === "Accepted" ? "bg-emerald-500/20 text-emerald-400" : "bg-rose-500/20 text-rose-400"
                    )}>
                      {testResults.status}
                    </span>
                  )}
                </button>
              </div>

              <button
                onClick={() => setIsConsoleCollapsed(!isConsoleCollapsed)}
                className="flex items-center gap-1 text-slate-400 hover:text-white text-[11px] cursor-pointer"
              >
                <span>{isConsoleCollapsed ? "Expand" : "Collapse"}</span>
                {isConsoleCollapsed ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
              </button>
            </div>

            {/* Console body */}
            {!isConsoleCollapsed && (
              <div className="flex-1 p-4 overflow-y-auto text-sm font-sans text-slate-200 flex flex-col justify-between">

                {activeConsoleTab === "interviewer" && (
                  <div className="flex-1 flex flex-col justify-between space-y-3">

                    <div className="flex items-center justify-between p-3 rounded-xl bg-gradient-to-r from-slate-900 via-indigo-950/40 to-slate-900 border border-indigo-500/40 shadow-md">
                      <div className="flex items-center gap-3">
                        <div className={"relative w-11 h-11 rounded-2xl flex items-center justify-center transition-all shadow-md " + (
                          isAiSpeaking
                            ? "bg-gradient-to-br from-indigo-500 to-cyan-500 shadow-indigo-500/50 scale-105"
                            : "bg-[#1E1E2E] border border-indigo-500/40"
                        )}>
                          <Bot className={"h-6 w-6 " + (isAiSpeaking ? "text-white animate-bounce" : "text-indigo-400")} />
                          {isAiSpeaking && (
                            <span className="absolute -inset-1 rounded-2xl bg-cyan-500/30 animate-ping pointer-events-none" />
                          )}
                        </div>

                        <div>
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-black text-white tracking-wide">
                              DAY-ZERO AI BAR-RAISER
                            </span>
                            <span className="text-[10px] font-mono px-2 py-0.5 rounded font-bold bg-indigo-950 text-indigo-300 border border-indigo-700">
                              {vivaPhase === "FOLLOW_UPS" ? ("Follow-up " + (followUpCount + 1) + " of 3") : (vivaPhase === "CODING" ? "Coding Phase" : "Initial Evaluation")}
                            </span>
                          </div>

                          <div className="flex items-center gap-2 mt-0.5">
                            {isAiSpeaking ? (
                              <div className="flex items-center gap-1 text-xs text-cyan-400 font-mono font-bold">
                                <span className="inline-block w-1.5 h-3 bg-cyan-400 animate-pulse rounded-full" />
                                <span className="inline-block w-1.5 h-5 bg-cyan-400 animate-pulse delay-75 rounded-full" />
                                <span className="inline-block w-1.5 h-3.5 bg-cyan-400 animate-pulse delay-150 rounded-full" />
                                <span className="inline-block w-1.5 h-2 bg-cyan-400 animate-pulse delay-200 rounded-full" />
                                <span className="ml-1 text-[11px] uppercase tracking-wider">Speaking to you...</span>
                              </div>
                            ) : isTranscribing ? (
                              <div className="flex items-center gap-1.5 text-xs text-cyan-400 font-mono animate-pulse">
                                <Loader2 className="h-3 w-3 animate-spin" />
                                <span>Transcribing your speech via Gemini...</span>
                              </div>
                            ) : isAiThinking ? (
                              <div className="flex items-center gap-1.5 text-xs text-indigo-400 font-mono animate-pulse">
                                <Loader2 className="h-3 w-3 animate-spin" />
                                <span>Bar Raiser is evaluating...</span>
                              </div>
                            ) : (
                              <div className="text-xs text-slate-400 font-mono flex items-center gap-2">
                                <span>🟢 Ready for your response</span>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>

                      <button
                        onClick={isRecording ? stopAndSubmitRecording : startRecording}
                        disabled={isTranscribing || roundLocked}
                        className={"flex items-center gap-2 px-4 py-2.5 rounded-xl font-bold text-xs transition-all shadow-md cursor-pointer disabled:opacity-50 " + (
                          isRecording
                            ? "bg-rose-600 hover:bg-rose-500 text-white animate-pulse shadow-rose-600/50"
                            : "bg-emerald-600 hover:bg-emerald-500 text-white shadow-emerald-600/30"
                        )}
                      >
                        {isRecording ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                        <span>{isRecording ? ("Stop & Submit (" + recordingSeconds + "s)") : "Speak via Microphone"}</span>
                      </button>
                    </div>

                    <div ref={dialogueContainerRef} className="space-y-2.5 max-h-48 overflow-y-auto pr-1">
                      {dialogue.map((item) => (
                        <div
                          key={item.id}
                          className={"p-3 rounded-xl text-sm leading-relaxed border " + (
                            item.sender === "ai"
                              ? "bg-slate-900/90 border-slate-700/80 text-slate-100"
                              : "bg-emerald-950/40 border-emerald-700/60 text-emerald-200 ml-6"
                          )}
                        >
                          <div className="flex items-center justify-between text-[11px] font-mono font-bold uppercase mb-1 text-slate-400">
                            <span>{item.sender === "ai" ? "Evaluator Query:" : "Your Response:"}</span>
                            <span>{item.time}</span>
                          </div>
                          <div>{item.text}</div>
                        </div>
                      ))}
                    </div>

                    <div className="flex items-center gap-2 pt-2 border-t border-white/5">
                      <input
                        type="text"
                        value={candidateInputText}
                        disabled={roundLocked}
                        onChange={(e) => setCandidateInputText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !e.shiftKey) {
                            e.preventDefault();
                            handleCandidateSubmit();
                          }
                        }}
                        placeholder="Type your response to the interviewer..."
                        className="flex-1 bg-[#1A1A1A] border border-white/10 rounded-xl px-4 py-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                      />
                      <button
                        onClick={() => handleCandidateSubmit()}
                        disabled={!candidateInputText.trim() || isAiThinking || roundLocked}
                        className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs rounded-xl flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        <SendHorizonal className="h-3.5 w-3.5" />
                        <span>Send</span>
                      </button>
                    </div>
                  </div>
                )}

                {activeConsoleTab === "cases" && (
                  <div className="space-y-3">
                    <div className="flex items-center gap-2 mb-3">
                      {visibleCases.map((c: any, i: number) => (
                        <button
                          key={i}
                          onClick={() => setSelectedCaseIdx(i)}
                          className={"px-3 py-1.5 rounded-lg text-xs font-mono font-bold border " + (selectedCaseIdx === i ? "bg-[#333333] border-emerald-500 text-emerald-400" : "bg-[#1F1F1F] border-white/5 text-slate-400 hover:text-white")}
                        >
                          Case {i + 1}
                        </button>
                      ))}
                    </div>
                    {visibleCases[selectedCaseIdx] && (
                      <div className="bg-[#1A1A1A] p-4 rounded-xl border border-white/5 font-mono text-xs space-y-3">
                        <div>
                          <span className="text-slate-400">Input:</span>
                          <pre className="text-slate-200 mt-1">{visibleCases[selectedCaseIdx].input}</pre>
                        </div>
                        <div>
                          <span className="text-slate-400">Expected Output:</span>
                          <pre className="text-emerald-400 font-bold mt-1">{visibleCases[selectedCaseIdx].expectedOutput}</pre>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {activeConsoleTab === "hidden" && (
                  <div className="space-y-3">
                    <div className="bg-[#1A1A1A] p-4 rounded-xl border border-white/5 font-mono text-xs space-y-2">
                      <div className="flex items-center gap-2 text-amber-400 font-bold">
                        <Lock className="h-4 w-4" />
                        <span>Hidden Test Suite Locked</span>
                      </div>
                      <p className="text-slate-400">
                        {hiddenCases.length} hidden edge testcases will be executed automatically against your solution when you submit.
                      </p>
                    </div>
                  </div>
                )}

                {activeConsoleTab === "results" && (
                  <div className="space-y-4">
                    {!testResults && !isRunning && (
                      <div className="text-xs text-slate-400 font-mono text-center py-6">
                        Click &quot;Run&quot; to test your code against visible vectors, or &quot;Submit Solution&quot; to test against the full suite.
                      </div>
                    )}

                    {isRunning && (
                      <div className="flex items-center justify-center gap-2 py-8 text-xs font-mono text-indigo-400 animate-pulse">
                        <Loader2 className="h-4 w-4 animate-spin" />
                        <span>Executing test sandbox...</span>
                      </div>
                    )}

                    {testResults && !isRunning && (
                      <div className="space-y-4">
                        <div className="flex items-center gap-4 p-3 rounded-xl bg-[#1A1A1A] border border-white/5">
                          <span className="text-white text-xs font-mono">
                            Visible Cases: {testResults.visiblePassed}/{testResults.visibleTotal}
                          </span>
                          <span className="text-white text-xs font-mono">
                            Hidden Suite: {testResults.hiddenPassed}/{testResults.hiddenTotal}
                          </span>
                          <span className="text-slate-400 text-xs font-mono">
                            Runtime: {testResults.runtimeMs}ms
                          </span>
                        </div>

                        <div className="space-y-2">
                          {testResults.cases.map((c: any, i: number) => (
                            <div
                              key={c.id ?? i}
                              className={
                                "p-3 rounded-lg border flex items-center justify-between text-xs font-mono " +
                                (c.passed
                                  ? "bg-emerald-950/20 border-emerald-800 text-emerald-300"
                                  : "bg-rose-950/20 border-rose-800 text-rose-300")
                              }
                            >
                              <div className="flex items-center gap-2">
                                {c.passed ? (
                                  <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
                                ) : (
                                  <AlertCircle className="h-4 w-4 text-rose-400 shrink-0" />
                                )}
                                <span className="font-bold">
                                  {c.isHidden ? "Hidden Case #" + (i + 1) : "Visible Case #" + (c.id ?? i + 1)}
                                </span>
                              </div>
                              <span className="font-bold">{c.output}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

              </div>
            )}
          </div>
        </section>
      </div>

      {proctorFailed && (
        <div role="alertdialog" aria-modal="true" aria-labelledby="proctor-failed-title" className="fixed inset-0 z-[80] flex items-center justify-center bg-black/90 p-5 backdrop-blur-md">
          <div className="w-full max-w-md space-y-4 rounded-2xl border-2 border-rose-500/70 bg-[#1E293B] p-6 text-center shadow-2xl">
            <ShieldCheck className="mx-auto h-11 w-11 text-rose-400" />
            <p className="text-xs font-black uppercase tracking-[0.18em] text-rose-300">Strict monitoring ended this attempt</p>
            <h2 id="proctor-failed-title" className="text-xl font-black text-white">Your round has been terminated</h2>
            <p className="text-sm leading-relaxed text-slate-300">
              {proctorFailureMessage || "Strict proctoring requirements were not met."}
            </p>
            <p className="text-xs font-bold text-rose-300">Warnings recorded: {proctorWarningCount}/{MAX_PROCTOR_WARNINGS}</p>
            <button type="button" onClick={handleProctorFailureReturn} className="w-full rounded-xl bg-rose-600 px-4 py-3 text-sm font-black text-white hover:bg-rose-500">
              Return to pipeline
            </button>
          </div>
        </div>
      )}

      {timeExpired && !showCompletionScorecard && !proctorFailed && (
        <div role="dialog" aria-modal="true" aria-labelledby="time-expired-title" className="fixed inset-0 z-[60] flex items-center justify-center bg-black/85 p-5 backdrop-blur-sm">
          <div className="w-full max-w-md space-y-4 rounded-2xl border border-amber-500/50 bg-[#1E293B] p-6 text-center shadow-2xl">
            <Clock className="mx-auto h-10 w-10 text-amber-400" />
            <h2 id="time-expired-title" className="text-xl font-black text-white">Round time has ended</h2>
            <p className="text-sm text-slate-300">Your work is saved in this session. Generate the scorecard to finish this round.</p>
            <button
              type="button"
              onClick={() => {
                if (isRound1) setShowCompletionScorecard(true);
                else void handleFinishBarRaiserRound();
              }}
              disabled={isGeneratingScorecard}
              className="w-full rounded-xl bg-amber-500 px-4 py-3 text-sm font-black text-slate-950 hover:bg-amber-400 disabled:opacity-50"
            >
              {isGeneratingScorecard ? "Generating scorecard…" : "Generate scorecard"}
            </button>
          </div>
        </div>
      )}

      {/* ───────── Modal: Next problem ───────── */}
      {showNextModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-6">
          <div className="bg-[#262626] border-2 border-emerald-500 rounded-2xl max-w-md w-full p-6 shadow-2xl text-center space-y-4">
            <div className="w-14 h-14 bg-emerald-500/20 text-emerald-400 rounded-full flex items-center justify-center mx-auto border-2 border-emerald-500/40">
              <CheckCircle2 className="h-8 w-8" />
            </div>

            <div>
              <span className="text-xs font-mono font-bold text-emerald-400 tracking-wider uppercase">
                Problem {problem?.taskIndex || 1} Passed · All Testcases Verified
              </span>
              <h3 className="text-xl font-bold text-white mt-1">
                Optimal Solution Accepted
              </h3>
              <p className="text-xs text-slate-300 mt-2 font-medium">
                Your code has passed all automated test vectors for the {companyData?.companyName || "technical"} rubric. Ready for Problem {(problem?.taskIndex || 1) + 1} of {problem?.totalTasks || 2}?
              </p>
            </div>

            <div className="pt-2 flex items-center justify-center gap-3">
              <button
                onClick={() => setShowNextModal(false)}
                className="px-4 py-2.5 rounded-xl text-xs font-bold text-slate-300 hover:text-white bg-[#333] border border-white/10 cursor-pointer"
              >
                Review Solution
              </button>
              <button
                onClick={handleProceedToNextProblem}
                className="px-5 py-2.5 rounded-xl text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-500 shadow-md flex items-center gap-2 cursor-pointer"
              >
                <span>Next Problem</span> <ArrowRight className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ───────── Modal: Completion Scorecard ───────── */}
      {showCompletionScorecard && (
        <div className="fixed inset-0 bg-black/85 backdrop-blur-md z-50 flex items-center justify-center p-6">
          <div className="bg-[#1E293B] border-2 border-primary rounded-2xl max-w-lg w-full max-h-[90vh] overflow-y-auto p-6 md:p-8 shadow-2xl text-center space-y-5 my-auto">
            <div className="rounded-xl border border-slate-700/80 bg-slate-900/70 px-4 py-3 text-left">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-amber-400">{companyData?.companyName || "DayZero"} Interview Scorecard</span>
                <span className="rounded-full border border-slate-700 bg-slate-800 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-300">Round {String(scorecardRoundNumber).padStart(2, "0")}</span>
              </div>
              <h2 className="mt-1 text-lg font-black leading-tight text-white">{scorecardRoundTitle}</h2>
              <p className="mt-1 text-xs text-slate-400">{scorecardRoleTitle}</p>
            </div>
            {isRound4 && currentQuestionIndex === 0 && !singleTask && (
              <div className="space-y-2">
                <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 text-xs font-bold uppercase tracking-wider">
                  Task 1 Completed
                </div>
                <h2 className="text-xl font-black text-white">Question 1 Milestone Reached</h2>
                <p className="text-xs text-slate-400">
                  You have completed all 5 response turns for Question 1. Ready to proceed to Question 2 of this set?
                </p>
              </div>
            )}
            <div className="w-16 h-16 bg-primary/20 text-primary-light rounded-full flex items-center justify-center mx-auto border-2 border-primary/40 shadow-inner">
              <Trophy className="h-9 w-9 text-amber-400" />
            </div>

            {isRound3 && behavioralScorecard ? (
              <div className="space-y-4 text-left">
                <div className="text-center pb-2 border-b border-white/10">
                  <span className="text-xs font-mono font-bold tracking-wider uppercase px-3 py-1 rounded-full bg-amber-500/10 text-amber-400 border border-amber-500/30">
                    ROUND 3: SYSTEM DESIGN & LLD ARCHITECTURE EVALUATION
                  </span>
                  <div className="mt-3 flex items-center justify-center gap-4">
                    <div className="text-5xl font-black font-mono text-white">
                      {behavioralScorecard.score ?? 0}<span className="text-2xl text-slate-400">/100</span>
                    </div>
                    <div className={"px-3 py-1 rounded-lg text-xs font-bold uppercase " + (
                      (behavioralScorecard.verdict === "Strong Hire" || behavioralScorecard.verdict === "Hire")
                        ? "bg-emerald-500/20 text-emerald-400 border border-emerald-500/40"
                        : behavioralScorecard.verdict === "Leaning No Hire"
                        ? "bg-amber-500/20 text-amber-400 border border-amber-500/40"
                        : "bg-rose-500/20 text-rose-400 border border-rose-500/40"
                    )}>
                      Verdict: {behavioralScorecard.verdict || "Evaluated"}
                    </div>
                  </div>
                  <div className="mt-3 grid grid-cols-2 sm:grid-cols-4 gap-2">
                    <div className="bg-slate-900/50 p-2 rounded border border-white/5 text-center">
                      <div className="text-[9px] text-slate-400 uppercase font-bold">Modeling</div>
                      <div className="text-xs font-bold text-white">{behavioralScorecard.codeModelingScore ?? 25}/25</div>
                    </div>
                    <div className="bg-slate-900/50 p-2 rounded border border-white/5 text-center">
                      <div className="text-[9px] text-slate-400 uppercase font-bold">Concurrency</div>
                      <div className="text-xs font-bold text-white">{behavioralScorecard.concurrencyScore ?? 25}/25</div>
                    </div>
                    <div className="bg-slate-900/50 p-2 rounded border border-white/5 text-center">
                      <div className="text-[9px] text-slate-400 uppercase font-bold">Resilience</div>
                      <div className="text-xs font-bold text-white">{behavioralScorecard.backpressureScore ?? 25}/25</div>
                    </div>
                    <div className="bg-slate-900/50 p-2 rounded border border-white/5 text-center">
                      <div className="text-[9px] text-slate-400 uppercase font-bold">Defense</div>
                      <div className="text-xs font-bold text-white">{behavioralScorecard.defenseScore ?? 25}/25</div>
                    </div>
                  </div>
                </div>

                <div className="bg-[#13161C] p-3.5 rounded-xl border border-white/5 space-y-2 text-xs">
                  <div className="font-bold text-slate-200 uppercase tracking-wider text-[11px]">Architectural Breakdown:</div>
                  <div className="text-slate-300"><strong className="text-amber-400">Interface Modeling:</strong> {behavioralScorecard.starBreakdown?.situationAndTask}</div>
                  <div className="text-slate-300"><strong className="text-amber-400">Concurrency & Performance:</strong> {behavioralScorecard.starBreakdown?.actionDepth}</div>
                  <div className="text-slate-300"><strong className="text-amber-400">Fault Tolerance & Scale:</strong> {behavioralScorecard.starBreakdown?.resultAndMetrics}</div>
                </div>

                <div className="grid grid-cols-2 gap-3 text-xs">
                  <div className="bg-emerald-950/30 border border-emerald-800/40 p-3 rounded-xl">
                    <div className="font-bold text-emerald-400 mb-1">Key Strengths</div>
                    <ul className="list-disc pl-4 space-y-1 text-slate-300">
                      {(behavioralScorecard.strengths || []).map((s: string, idx: number) => (
                        <li key={idx}>{s}</li>
                      ))}
                    </ul>
                  </div>
                  <div className="bg-rose-950/30 border border-rose-800/40 p-3 rounded-xl">
                    <div className="font-bold text-rose-400 mb-1">Areas for Improvement</div>
                    <ul className="list-disc pl-4 space-y-1 text-slate-300">
                      {(behavioralScorecard.areasForImprovement || []).map((a: string, idx: number) => (
                        <li key={idx}>{a}</li>
                      ))}
                    </ul>
                  </div>
                </div>

                <div className="bg-[#181C24] p-3 rounded-xl border border-white/10 text-xs text-slate-300">
                  <strong className="text-white">Bar Raiser Summary: </strong>
                  {behavioralScorecard.barRaiserDebriefNote}
                </div>
              </div>
            ) : isRound4 && behavioralScorecard ? (
              <div className="space-y-4 text-left">
                <div className="text-center pb-2 border-b border-white/10">
                  <span className="text-xs font-mono font-bold tracking-wider uppercase px-3 py-1 rounded-full bg-amber-500/10 text-amber-400 border border-amber-500/30">
                    {companyData?.companyName || "Company"} {scorecardRoundTitle} Evaluation
                  </span>
                  <div className="mt-3 flex items-center justify-center gap-4">
                    <div className="text-5xl font-black font-mono text-white">
                      {behavioralScorecard.score}<span className="text-2xl text-slate-400">/100</span>
                    </div>
                    <div className={"px-3 py-1 rounded-lg text-xs font-bold uppercase " + (
                      behavioralScorecard.score >= 75 ? "bg-emerald-500/20 text-emerald-400 border border-emerald-500/40" : "bg-rose-500/20 text-rose-400 border border-rose-500/40"
                    )}>
                      Verdict: {behavioralScorecard.verdict || "Evaluated"}
                    </div>
                  </div>
                </div>

                <div className="bg-[#13161C] p-3.5 rounded-xl border border-white/5 space-y-2 text-xs">
                  <div className="font-bold text-slate-200 uppercase tracking-wider text-[11px]">STAR Method Breakdown:</div>
                  <div className="text-slate-300"><strong className="text-amber-400">S &amp; T:</strong> {behavioralScorecard.starBreakdown?.situationAndTask}</div>
                  <div className="text-slate-300"><strong className="text-amber-400">Action:</strong> {behavioralScorecard.starBreakdown?.actionDepth}</div>
                  <div className="text-slate-300"><strong className="text-amber-400">Result:</strong> {behavioralScorecard.starBreakdown?.resultAndMetrics}</div>
                </div>

                <div className="grid grid-cols-2 gap-3 text-xs">
                  <div className="bg-emerald-950/30 border border-emerald-800/40 p-3 rounded-xl">
                    <div className="font-bold text-emerald-400 mb-1">Key Strengths</div>
                    <ul className="list-disc pl-4 space-y-1 text-slate-300">
                      {(behavioralScorecard.strengths || []).map((s: string, idx: number) => (
                        <li key={idx}>{s}</li>
                      ))}
                    </ul>
                  </div>
                  <div className="bg-rose-950/30 border border-rose-800/40 p-3 rounded-xl">
                    <div className="font-bold text-rose-400 mb-1">Areas for Improvement</div>
                    <ul className="list-disc pl-4 space-y-1 text-slate-300">
                      {(behavioralScorecard.areasForImprovement || []).map((a: string, idx: number) => (
                        <li key={idx}>{a}</li>
                      ))}
                    </ul>
                  </div>
                </div>

                <div className="bg-[#181C24] p-3 rounded-xl border border-white/10 text-xs text-slate-300">
                  <strong className="text-white">Bar Raiser Summary: </strong>
                  {behavioralScorecard.barRaiserDebriefNote}
                </div>
              </div>
            ) : isRound2 && behavioralScorecard ? (
              <div className="space-y-4 text-left">
                <div className="text-center pb-2 border-b border-white/10">
                  <span className="text-xs font-mono font-bold tracking-wider uppercase px-3 py-1 rounded-full bg-amber-500/10 text-amber-400 border border-amber-500/30">
                    {companyData?.companyName || "Company"} {scorecardRoundTitle} Evaluation
                  </span>
                  <div className="mt-3 flex items-center justify-center gap-4">
                    <div className="text-5xl font-black font-mono text-white">
                      {behavioralScorecard.score}<span className="text-2xl text-slate-400">/100</span>
                    </div>
                    <div className={"px-3 py-1 rounded-lg text-xs font-bold uppercase " + (
                      behavioralScorecard.score >= 75 ? "bg-emerald-500/20 text-emerald-400 border border-emerald-500/40" : "bg-rose-500/20 text-rose-400 border border-rose-500/40"
                    )}>
                      Verdict: {behavioralScorecard.verdict || "Evaluated"}
                    </div>
                  </div>
                </div>

                <div className="bg-[#13161C] p-3.5 rounded-xl border border-white/5 space-y-2 text-xs">
                  <div className="font-bold text-slate-200 uppercase tracking-wider text-[11px]">STAR Method Breakdown:</div>
                  <div className="text-slate-300"><strong className="text-amber-400">S &amp; T:</strong> {behavioralScorecard.starBreakdown?.situationAndTask}</div>
                  <div className="text-slate-300"><strong className="text-amber-400">Action:</strong> {behavioralScorecard.starBreakdown?.actionDepth}</div>
                  <div className="text-slate-300"><strong className="text-amber-400">Result:</strong> {behavioralScorecard.starBreakdown?.resultAndMetrics}</div>
                </div>

                <div className="grid grid-cols-2 gap-3 text-xs">
                  <div className="bg-emerald-950/30 border border-emerald-800/40 p-3 rounded-xl">
                    <div className="font-bold text-emerald-400 mb-1">Key Strengths</div>
                    <ul className="list-disc pl-4 space-y-1 text-slate-300">
                      {(behavioralScorecard.strengths || []).map((s: string, idx: number) => (
                        <li key={idx}>{s}</li>
                      ))}
                    </ul>
                  </div>
                  <div className="bg-rose-950/30 border border-rose-800/40 p-3 rounded-xl">
                    <div className="font-bold text-rose-400 mb-1">Areas for Improvement</div>
                    <ul className="list-disc pl-4 space-y-1 text-slate-300">
                      {(behavioralScorecard.areasForImprovement || []).map((a: string, idx: number) => (
                        <li key={idx}>{a}</li>
                      ))}
                    </ul>
                  </div>
                </div>

                <div className="bg-[#181C24] p-3 rounded-xl border border-white/10 text-xs text-slate-300">
                  <strong className="text-white">Bar Raiser Summary: </strong>
                  {behavioralScorecard.barRaiserDebriefNote}
                </div>
              </div>
            ) : (
              <>
                {isRound1 && (
                  <div>
                    {(() => {
  const isTask1 = currentQuestionIndex === 0 && !singleTask;
  const currentScore = (isTask1 || singleTask) ? taskScores[0] : (taskScores[0] + taskScores[1]);
  const maxScore = (isTask1 || singleTask) ? 50 : 100;
  const percentage = Math.round((currentScore / maxScore) * 100);
  const isPassed = percentage >= 70;
  const isBorderline = percentage >= 40 && percentage < 70;

  const statusColor = isPassed ? "text-emerald-400" : isBorderline ? "text-amber-400" : "text-rose-400";
  const statusText = isPassed ? "Verified" : isBorderline ? "Borderline" : "Failed";
  const slaText = isPassed ? "Optimal" : isBorderline ? "Suboptimal" : "Unmet";

  return (
    <div>
      <span className={"text-xs font-mono font-bold tracking-wider uppercase px-3 py-1 rounded-full border " + (isPassed ? "text-emerald-400 bg-emerald-950/70 border-emerald-800" : isBorderline ? "text-amber-400 bg-amber-950/70 border-amber-800" : "text-rose-400 bg-rose-950/70 border-rose-800")}>
        {isTask1 ? "TASK 01 EVALUATION COMPLETE" : isRound2 ? "ROUND 02 TECHNICAL VIVA COMPLETE" : isRound1 ? "ROUND 01 EVALUATION COMPLETE" : "EVALUATION COMPLETE"}
      </span>
      <h2 className="text-2xl font-black text-white mt-3">
        {isTask1
          ? (isPassed ? "Task 1 Verification Passed" : "Task 1 Tests Incomplete")
          : (isPassed ? ((companyData && companyData.companyName) || "Amazon") + " Algorithmic Screen Passed" : ((companyData && companyData.companyName) || "Amazon") + " Algorithmic Screen Incomplete")}
      </h2>
      <p className="text-xs text-slate-300 mt-1.5 font-medium">
        {isPassed
          ? "Automated HackerRank OA test vectors and complexity bounds verified."
          : "Some test cases failed or were skipped during evaluation."}
      </p>
      <div className="grid grid-cols-3 gap-3 p-4 mt-4 rounded-xl bg-slate-900/90 border border-slate-700 text-left font-mono">
        <div className="p-2">
          <div className="text-[10px] text-slate-400 uppercase font-bold">Total Score</div>
          <div className={"text-lg font-black mt-0.5 " + statusColor}>
            {currentScore} / {maxScore}
          </div>
        </div>
        <div className="p-2 border-x border-slate-800">
          <div className="text-[10px] text-slate-400 uppercase font-bold">OA Status</div>
          <div className={"text-lg font-black mt-0.5 " + statusColor}>
            {statusText}
          </div>
        </div>
        <div className="p-2">
          <div className="text-[10px] text-slate-400 uppercase font-bold">Runtime SLA</div>
          <div className={"text-lg font-black mt-0.5 " + (isPassed ? "text-amber-400" : "text-slate-400")}>
            {slaText}
          </div>
        </div>
      </div>
    </div>
  );
})()}
                  </div>
                )}
              </>
            )}

            <div className="pt-2 flex flex-col sm:flex-row items-stretch gap-3">
              {(isRound1 || ((isRound2 || isRound4) && !singleTask)) && currentQuestionIndex === 0 && !roundLocked ? (
                <button
                  onClick={() => {
                    setAllSetHistory(prev => [...prev, ...dialogue]);

                    const prefixMap: Record<string, string> = {
                      sde_intern: "intern",
                      sde_1: "sde1",
                      sde_2: "sde2",
                      sde_3: "sde3",
                      principal: "principal"
                    };
                    const prefix = prefixMap[selectedRole] || "sde1";
                    let q2Id = "";
                    if (trackCo) {
                      q2Id = getQSet().problemIds[1] || getQSet().problemIds[0];
                    } else if (isRound4) {
                      q2Id = "amz-" + prefix + "-r4-s" + (selectedSetId || 1) + "-q2";
                      if (typeof AMAZON_TRACKS !== "undefined") {
                        const track = (AMAZON_TRACKS as any)[selectedRole];
                        const r4 = track?.rounds?.find((r: any) => r.roundId === "round-4");
                        const s = r4?.sets?.find((s: any) => s.setId === selectedSetId);
                        if (s?.problemIds && s.problemIds[1]) {
                          q2Id = s.problemIds[1];
                        }
                      }
                    } else {
                      q2Id = "amz-" + prefix + "-s" + (selectedSetId || 1) + "-q2";
                    }

                    setCurrentProblemId(q2Id);
                    {
                      // Load Task 2 cleanly: its own starter code, no stale results or viva state from Task 1.
                      const np2 = getProblemById(q2Id);
                      const st2 = np2?.starterTemplates ? np2.starterTemplates[language] : undefined;
                      if (st2) setCode(st2);
                      setTestResults(null);
                      setVivaPhase("INITIAL");
                      setActiveConsoleTab(isRound1 ? "cases" : "interviewer");
                    }
                    setCurrentQuestionIndex(1);
                    if (!isRound4) resetGate();
                    setShowCompletionScorecard(false);
                    setQuestionCompleted(false);
                    setIsSetFinished(false);

                    const nextProb = typeof getProblemById === "function" ? getProblemById(q2Id) : null;
                    const nextTitle = nextProb?.title || "Task 2 of Set " + selectedSetId;

                    setDialogue([{
                      id: Math.random().toString(36).substring(2, 9),
                      sender: "ai",
                      text: isRound4
        ? "Thank you. Let's move to our second Leadership Principle scenario: " + nextTitle + ". Walk me through a situation where you faced this challenge, focusing on your individual ownership and the end result."
        : "Hello! We are now on Question 2: " + nextTitle + ". Before writing any code, walk me through your planned algorithm, data structures, and expected time and space complexity.",
                      time: "Just now"
                    }]);
                  }}
                  className="flex-1 min-w-0 py-4 rounded-xl text-base font-black text-white bg-emerald-600 hover:bg-emerald-500 shadow-xl flex items-center justify-center gap-2 cursor-pointer transition-all sticky bottom-0 z-10"
                >
                  <span>Proceed to Question 2 of Set →</span>
                  <ArrowRight className="h-4 w-4" />
                </button>
              ) : (
                <button
                  onClick={handleReturnToPipeline}
                  className="flex-1 min-w-0 py-4 rounded-xl text-sm font-black text-white bg-primary hover:bg-primary-hover shadow-lg flex items-center justify-center gap-2 cursor-pointer transition-all"
                >
                  <span>{isRound1 ? "Return to Pipeline (Unlock Round 02 Viva)" : isRound2 ? "Return to Pipeline (Unlock Round 03 System Design)" : isRound3 ? "Return to Pipeline (Unlock Round 04 " + (isGoogle ? "Googleyness & Leadership" : "Bar Raiser") + ")" : isRound4 ? "Return to Pipeline (View Final Hiring Decision)" : "Return to Pipeline (View Final Decision)"}</span>
                  <ArrowRight className="h-4 w-4" />
                </button>
              )}
              <ScorecardShareModal
                companyName={companyData?.companyName || companySlug}
                role={scorecardRoleTitle}
                roundTitle={scorecardRoundTitle}
                score={scorecardScore}
                verdict={isRound1 ? roundOneVerdict : scorecardVerdict}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
