import { IconChevron, IconChevronLeft, IconPanelLeft, IconPanelRight } from "../components/icons";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useBlocker, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { App as AntApp, Input, Modal, Select, Tooltip } from "antd";
import { apiGet, apiPatch, apiPost, apiPut } from "../api";
import AppHeader from "../components/AppHeader";
import CodeChip from "../components/CodeChip";
import Confetti from "../components/Confetti";
import AIFloat from "../components/AIFloat";
import AnswerFloat from "../components/AnswerFloat";
import SaveStatus from "../components/SaveStatus";
import ScoreViewToggle from "../components/ScoreViewToggle";
import StudentImportModal from "../components/StudentImportModal";
import QuestionEditor from "../components/QuestionEditor";
import TrackingModal from "../components/TrackingModal";
import useTracking from "../utils/useTracking";
import {
  STATUS_META,
  deadlineText,
  fillIssuePlaceholders,
  fmtScore,
  greetingSlot,
  modeLabel,
  ratingTone,
  scoreTone,
  seriesLabel,
} from "../meta";
import { RATINGS, ratingFor } from "../rating";
import { clientLog } from "../utils/clientLog";
import { fp } from "../utils/contentfp";
import { useAuth } from "../contexts/AuthContext";
import { useScoreView } from "../contexts/ScoreViewContext";
import { fmtGpa, gpaForRating } from "../gpa";
import {
  buildFeedbackDoc,
  collapseBlankLines,
  docToHtml,
  docToText,
  issueLinesOf,
  sectionTitle,
  snapshotMatchesDoc,
} from "../utils/feedback";
import "../grading.css";

const PROCESSED_STATUSES = new Set(["已批改", "缺作业", "未交"]); // 唯一未处理状态是「待批改」
const STATUS_OPTIONS = ["已批改", "缺作业", "未交", "待批改"].map((s) => ({ value: s, label: s }));
const GREETING_SLOTS = ["早上", "中午", "下午", "晚上"];
// 「预习有错题」支持选错题数量（1-5），替换话术里的「错了1个小题」（对齐旧版 previewErrorCount）
const PREVIEW_ERROR_PHRASE = "预习有错题";
const PREVIEW_ERROR_COUNTS = [1, 2, 3, 4, 5];
// 十二档 → 评级话术分组（库内 8 组）：A- 并 A，B+/B/B- 并 B，C+/C/C- 并 C；「全对」组由分数=100 触发
const RATING_GROUP_ALIAS = { "A-": "A", "B+": "B", "B": "B", "B-": "B", "C+": "C", "C": "C", "C-": "C" };

export default function Grading() {
  const { assignmentId } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { message, modal } = AntApp.useApp();
  const { user } = useAuth();
  const { isGpa } = useScoreView();

  const [assignment, setAssignment] = useState(null);
  const [students, setStudents] = useState([]);
  const [error, setError] = useState(null);
  const [importOpen, setImportOpen] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [currentId, setCurrentId] = useState(null);
  const [celebrate, setCelebrate] = useState(false); // 全班改完撒花（每次进页最多一次）
  const celebratedRef = useRef(false);
  // 勾选与定稿内容只存前端内存，「保存批改」时才落库；初始值取已入库的错题记录
  const [checkedMap, setCheckedMap] = useState({});
  const [previewMap, setPreviewMap] = useState({}); // studentId -> 预习错题题号（1-5，不计分）
  const [notesMap, setNotesMap] = useState({});
  const [scoresMap, setScoresMap] = useState({}); // studentId -> { questionId: 本题得分 }
  const [ratingOverrides, setRatingOverrides] = useState({});
  const [statusDrafts, setStatusDrafts] = useState({});
  const [editingQid, setEditingQid] = useState(null);
  const [breakdownOpen, setBreakdownOpen] = useState(false); // 实时扣分明细小票
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false); // 上次保存失败（状态灯红灯）
  const [phrases, setPhrases] = useState([]);
  const [greetingId, setGreetingId] = useState(null);
  const [slot, setSlot] = useState(() => greetingSlot()); // 问候语时段：默认当前时段，可手选
  const [issuesMap, setIssuesMap] = useState({}); // studentId -> 已勾选 Issue 话术 id 列表
  const [issueParams, setIssueParams] = useState({}); // studentId -> { phraseId: 错题数量 }
  const [ratingPickId, setRatingPickId] = useState(null); // 抽中的评级话术 id（换学生/换分组重抽）
  const [lostSectionsMap, setLostSectionsMap] = useState({}); // studentId -> 失分板块手动改写（空 = 用自动值）
  const [lostOpen, setLostOpen] = useState(false); // 失分板块改写弹窗
  const [lostText, setLostText] = useState("");
  const [noteStudent, setNoteStudent] = useState(null); // 学生备注编辑目标
  const [noteText, setNoteText] = useState("");
  const [noteSaving, setNoteSaving] = useState(false);
  const [retroOpen, setRetroOpen] = useState(false); // 补录弹窗（线下已批，回填数据）
  const [retroText, setRetroText] = useState("");
  const [clearOpen, setClearOpen] = useState(false); // 清空勾选二次确认
  const [transferOpen, setTransferOpen] = useState(false);
  const [transferTargetId, setTransferTargetId] = useState(null);
  const [transferring, setTransferring] = useState(false);
  const [snapshotMap, setSnapshotMap] = useState({}); // studentId -> 最新反馈快照原文（落库真值）
  const [dirtyMap, setDirtyMap] = useState({}); // studentId -> 有未保存的表单编辑（脏标记）
  const [thresholds, setThresholds] = useState(null); // 生效分数线（null=用默认校准值）
  const [trackingOpen, setTrackingOpen] = useState(false);
  const [switchTargetId, setSwitchTargetId] = useState(null);
  const [switchGuardOpen, setSwitchGuardOpen] = useState(false);
  const [registrationGuardOpen, setRegistrationGuardOpen] = useState(false);
  const activityRef = useRef(new Set());
  const {
    tracking,
    error: trackingError,
    saveFailed: trackingSaveFailed,
    reload: reloadTracking,
    toggleCell: toggleTrackingCell,
    confirmTracking,
    pendingCells: trackingPendingCells,
  } = useTracking(assignmentId);

  useEffect(() => {
    Promise.all([
      apiGet(`/assignments/${assignmentId}`),
      apiGet(`/assignments/${assignmentId}/students`),
      apiGet("/phrases").catch(() => []), // 话术失败不拖垮整页，Issue/问候语区退化为空
      apiGet("/rating-thresholds").catch(() => null), // 分数线失败回退默认
    ])
      .then(([a, s, p, t]) => {
        activityRef.current = new Set();
        setAssignment(a);
        setStudents(s);
        setPhrases(p);
        if (Array.isArray(t) && t.length) setThresholds(t.map((x) => [x.rating, x.min]));
        // 问候语按当前时段随机取一条，存 state 保持稳定（换一条才变）
        const list = p.filter((x) => x.category === `问候语·${greetingSlot()}`);
        if (list.length) setGreetingId(list[Math.floor(Math.random() * list.length)].id);
        const checked = {};
        const notes = {};
        const scores = {};
        const snapshots = {};
        const preview = {};
        for (const stu of s) {
          checked[stu.id] = [...stu.error_question_ids];
          notes[stu.id] = { ...stu.error_notes };
          scores[stu.id] = { ...stu.error_scores };
          snapshots[stu.id] = stu.feedback_text ?? null;
          preview[stu.id] = [...(stu.submission?.preview_wrong || [])];
        }
        setCheckedMap(checked);
        setNotesMap(notes);
        setScoresMap(scores);
        setSnapshotMap(snapshots);
        setPreviewMap(preview);
        // 预习错题已入库的学生：「预习有错题」话术自动勾上并按错数填 N（可手动取消/改数）
        const pvPhrase = p.find((x) => x.category === "Issue 模板" && x.name === PREVIEW_ERROR_PHRASE);
        if (pvPhrase) {
          const initIssues = {};
          const initParams = {};
          for (const stu of s) {
            const n = preview[stu.id].length;
            if (n > 0) {
              initIssues[stu.id] = [pvPhrase.id];
              initParams[stu.id] = { [pvPhrase.id]: n };
            }
          }
          setIssuesMap(initIssues);
          setIssueParams(initParams);
        }
        setDirtyMap({}); // 重新加载 = 与库内一致，全部干净
        const firstTodo = s.find((stu) => !stu.submission || stu.submission.status === "待批改");
        // 支持 ?student= 定位（题库答错名单跳来）；无参数或找不到回退原逻辑
        const want = Number(searchParams.get("student"));
        const target = want ? s.find((stu) => stu.id === want) : null;
        setCurrentId((target || firstTodo || s[0] || {}).id ?? null);
      })
      .catch((e) => setError(e.message));
  }, [assignmentId, reloadKey]);

  const questionById = useMemo(() => {
    const map = {};
    for (const sec of assignment?.sections || []) {
      for (const q of sec.questions) map[q.id] = q;
    }
    return map;
  }, [assignment]);

  const totalQuestions = Object.keys(questionById).length;
  const totalWeight = assignment?.total_weight || 0;

  const current = students.find((s) => s.id === currentId) || null;
  const currentIndex = students.findIndex((s) => s.id === currentId);
  const transferStudents = students.filter((s) => {
    if (s.id === currentId || dirtyMap[s.id]) return false;
    const sub = s.submission;
    const emptySubmission =
      !sub ||
      (sub.status === "待批改" &&
        sub.score == null &&
        !sub.rating &&
        !sub.rating_override &&
        !(sub.preview_wrong || []).length);
    return emptySubmission && !s.error_question_ids.length && !s.feedback_text;
  });
  const transferTarget = transferStudents.find((s) => s.id === transferTargetId) || null;
  const transferNameWidth = Math.max(4, ...transferStudents.map((s) => s.name.length));

  function finishStudentSwitch(targetId) {
    setCurrentId(targetId);
    setSwitchTargetId(null);
    setSwitchGuardOpen(false);
    setRegistrationGuardOpen(false);
    setTrackingOpen(false);
  }

  function continueStudentSwitch(targetId, studentToCheck = current) {
    if (!targetId || !studentToCheck) return;
    if (trackingPendingCells.size > 0) {
      modal.warning({
        title: "登记正在保存",
        content: "请等待保存完成后再切换学生。",
        okText: "继续等待",
        centered: true,
      });
      return;
    }
    const trackingStudent = tracking?.students.find((student) => student.id === studentToCheck.id);
    const hasCustomItems = Boolean(tracking?.items.some((item) => !item.is_main));
    const hasActivity =
      activityRef.current.has(studentToCheck.id) ||
      Boolean(studentToCheck.submission && PROCESSED_STATUSES.has(studentToCheck.submission.status));
    if (hasCustomItems && hasActivity && trackingStudent && !trackingStudent.confirmed_at) {
      setSwitchGuardOpen(false);
      setRegistrationGuardOpen(true);
      clientLog.operation("tracking_switch_guard", "show", {
        student: studentToCheck.id,
        target: targetId,
      });
      return;
    }
    finishStudentSwitch(targetId);
  }

  function requestStudentSwitch(targetId) {
    if (!current || targetId === current.id) return;
    setSwitchTargetId(targetId);
    if (dirtyMap[current.id]) {
      setSwitchGuardOpen(true);
      clientLog.operation("grading_switch_guard", "show", {
        student: current.id,
        target: targetId,
      });
      return;
    }
    continueStudentSwitch(targetId);
  }

  function stepStudent(offset) {
    const next = students[currentIndex + offset];
    if (next) requestStudentSwitch(next.id);
  }

  async function saveCurrentAndSwitch() {
    const targetId = switchTargetId;
    if (!targetId || saving) return;
    clientLog.operation("grading_switch_guard", "save", {
      student: currentId,
      target: targetId,
    });
    await saveGrading(null, () => continueStudentSwitch(targetId));
  }

  async function completeTrackingAndSwitch(studentId) {
    const confirmed = await confirmTracking(studentId);
    if (!confirmed) return;
    const targetId = switchTargetId;
    if (targetId) finishStudentSwitch(targetId);
    else setTrackingOpen(false);
  }

  function closeTracking() {
    setTrackingOpen(false);
    setSwitchTargetId(null);
  }

  const checkedIds = current ? checkedMap[current.id] || [] : [];
  const checkedSet = useMemo(() => new Set(checkedIds), [checkedIds]);
  const currentNotes = current ? notesMap[current.id] || {} : {};
  const currentScores = current ? scoresMap[current.id] || {} : {};
  // 预习：独立答题卡与解析 + 当前学生错题集合（不计分，驱动计数与参考解析反馈）
  const previewAnswers = assignment?.preview_answers || [];
  const previewExplanations = assignment?.preview_explanations || [];
  const previewChecked = current ? previewMap[current.id] || [] : [];
  const previewSet = useMemo(() => new Set(previewChecked), [previewChecked]);

  // 存量快照剥离旧问候语：首行与任一「问候语·*」话术逐字匹配才剥（连同其后空行），
  // 误伤面为零；问候语不再进快照（见 saveGrading），此逻辑只为兼容 V0.2.0 前的存量
  function stripSnapshotGreeting(text) {
    if (!text) return text;
    const pool = phrases
      .filter((p) => p.category.startsWith("问候语·"))
      .map((p) => p.content.trim());
    const firstLine = text.split("\n", 1)[0].trim();
    if (!pool.includes(firstLine)) return text;
    return text.slice(text.indexOf("\n") + 1).replace(/^\n+/, "");
  }

  // 预览三态：有存档快照且未 dirty → 快照原文；无快照或表单已改 → 实时拼装
  const snapshotRaw = current ? snapshotMap[current.id] || null : null;
  const snapshot = snapshotRaw ? stripSnapshotGreeting(snapshotRaw) : null;
  const showSnapshot = Boolean(snapshot) && !dirtyMap[current?.id];

  function awardedFor(qid) {
    const weight = questionById[qid]?.score_weight || 0;
    const raw = Number(currentScores[qid] ?? 0);
    return Math.min(weight, Math.max(0, Number.isFinite(raw) ? raw : 0));
  }

  // 总分 100 按权重归一化：勾错题按本题得分计算扣分（0=全错，中间值=部分得分）
  const deductedWeight = checkedIds.reduce((sum, qid) => {
    const weight = questionById[qid]?.score_weight || 0;
    return sum + (weight - awardedFor(qid));
  }, 0);
  const score =
    totalWeight > 0 ? ((100 * (totalWeight - deductedWeight)) / totalWeight).toFixed(2) : "100.00";
  const autoRating = ratingFor(Number(score), thresholds || undefined);
  const rating = (current && ratingOverrides[current.id]) || autoRating;
  const currentGpa = gpaForRating(rating);

  // 本次保存要写入的提交状态：默认沿用已入库状态，未批过时默认「已批改」
  const statusDraft = current
    ? statusDrafts[current.id] ??
      (current.submission && current.submission.status !== "待批改"
        ? current.submission.status
        : "已批改")
    : "已批改";

  const issuePhrases = useMemo(() => phrases.filter((p) => p.category === "Issue 模板"), [phrases]);
  const ratingPhrases = useMemo(() => phrases.filter((p) => p.category === "评级话术"), [phrases]);

  // 评级话术实时跟随：未交无话术；预览分 100 = 全对（优先于等级，手动覆盖等级不改变全对事实）；
  // 否则按生效等级（含手动覆盖）并档映射。100 分 ⇔ 未勾任何错题（权重恒正），预览分不含预习扣分
  const isPerfect = Number(score) === 100;
  const ratingGroup =
    statusDraft === "未交" ? null : isPerfect ? "全对" : RATING_GROUP_ALIAS[rating] || rating;

  // 失分板块自动值：勾选错题所在板块 → 剥「Task N · / Task N 」前缀 → 去重 → 按扣分权重降序
  const autoLostSections = useMemo(() => {
    if (!assignment) return "";
    const weightByName = new Map();
    for (const sec of assignment.sections) {
      let w = 0;
      for (const q of sec.questions) if (checkedSet.has(q.id)) w += q.score_weight;
      if (w <= 0) continue;
      const name =
        sec.section.replace(/^Task\s*\d+\s*[·•\-—.]?\s*/i, "").trim() || sec.section;
      weightByName.set(name, (weightByName.get(name) || 0) + w);
    }
    return [...weightByName.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n).join("、");
  }, [assignment, checkedSet]);

  // 生效失分板块：手动改写优先（勾选变化不清除——定性归纳），空则回落自动值
  const manualLostSections = current ? lostSectionsMap[current.id] || "" : "";
  const lostSections = manualLostSections.trim() || autoLostSections;

  const ratingPhrase = useMemo(() => {
    const list = ratingPhrases.filter((p) => p.name === ratingGroup);
    const picked = list.find((p) => p.id === ratingPickId) || list[0];
    if (!picked) return "";
    return picked.content.replaceAll("{lost_sections}", lostSections || "部分题目");
  }, [ratingPhrases, ratingGroup, ratingPickId, lostSections]);

  // 分组或学生切换时从该组随机抽一条（与问候语 greetingId 同模式，避免 render 中随机的跳变）
  useEffect(() => {
    if (!ratingGroup) return;
    const list = ratingPhrases.filter((p) => p.name === ratingGroup);
    if (list.length) setRatingPickId(list[Math.floor(Math.random() * list.length)].id);
  }, [ratingGroup, currentId, ratingPhrases]);

  // 防丢保护：未保存批改或登记请求进行中时，所有离开路径都要确认
  const trackingSaving = trackingPendingCells.size > 0;
  const blocking = Object.values(dirtyMap).some(Boolean) || trackingSaving;

  // ① 页面内导航拦截（返回批次/面包屑/任意路由跳转；useBlocker 需 data router）
  const blocker = useBlocker(blocking);
  useEffect(() => {
    if (blocker.state !== "blocked") return;
    modal.confirm({
      title: trackingSaving ? "登记正在保存" : "有未保存的修改",
      content: trackingSaving
        ? "保存尚未完成，确定离开？这次登记的结果可能无法确认。"
        : "确定离开？未保存的修改将丢失。",
      okText: "离开",
      cancelText: "继续等待",
      centered: true,
      okButtonProps: { danger: true },
      onOk: () => blocker.proceed(),
      onCancel: () => blocker.reset(),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blocker.state]);

  // ② 浏览器关标签/刷新拦截（无未保存改动/卸载时移除监听）
  useEffect(() => {
    if (!blocking) return;
    const handler = (e) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [blocking]);
  const urging = phrases.find((p) => p.category === "催交")?.content || "";
  const greetingList = phrases.filter((p) => p.category === `问候语·${slot}`);
  const greeting =
    greetingList.find((p) => p.id === greetingId)?.content || greetingList[0]?.content || "";
  const hasGreetings = phrases.some((p) => p.category.startsWith("问候语·"));

  const processedCount = students.filter(
    (s) => s.submission && PROCESSED_STATUSES.has(s.submission.status)
  ).length;

  // 全班改完撒花：仅当「本次保存」把处理数从 <总数 推到 =总数 时触发，每次进页最多一次
  function maybeCelebrate(fresh) {
    if (celebratedRef.current || !assignment) return;
    const total = fresh.length;
    if (total === 0) return;
    const nowDone = fresh.filter((s) => s.submission && PROCESSED_STATUSES.has(s.submission.status)).length;
    if (nowDone !== total || processedCount >= total) return;
    celebratedRef.current = true;
    setCelebrate(true);
    clientLog.add("ui", `全班批改完成庆祝：${assignment.unit_label}（${total} 人）`);
    modal.confirm({
      title: "全班批改完成 🎉",
      content: `${assignment.class ? `${seriesLabel(assignment.class.series)} ${assignment.class.name} · ` : ""}${assignment.unit_label}，全部 ${total} 份作业已处理。${user?.nickname || ""}老师辛苦了！`,
      okText: "回到批次",
      cancelText: "留在这里",
      centered: true,
      onOk: () => navigate(`/assignments/${assignment.slug || assignment.id}`),
    });
  }

  function setCheckedFor(studentId, updater) {
    setCheckedMap((prev) => ({ ...prev, [studentId]: updater(prev[studentId] || []) }));
  }

  // 任何表单编辑动作都把当前学生标脏：有快照但 dirty 时预览切回实时拼装
  function markDirty() {
    if (!current) return;
    activityRef.current.add(current.id);
    setDirtyMap((prev) => (prev[current.id] ? prev : { ...prev, [current.id]: true }));
  }

  function toggleChip(qid) {
    if (!current) return;
    // 已勾选的芯片点击 = 弹出统一编辑窗；未勾选点击 = 勾上
    if (checkedSet.has(qid)) {
      setEditingQid(qid);
      return;
    }
    setCheckedFor(current.id, (ids) => [...ids, qid]);
    markDirty();
    // 勾选变化后回到自动预选，清除手动覆盖
    setRatingOverrides((prev) => {
      const next = { ...prev };
      delete next[current.id];
      return next;
    });
  }

  function toggleGroup(section) {
    if (!current) return;
    const ids = section.questions.map((q) => q.id);
    const allOn = ids.every((qid) => checkedSet.has(qid));
    setCheckedFor(current.id, (prev) =>
      allOn ? prev.filter((x) => !ids.includes(x)) : [...new Set([...prev, ...ids])]
    );
    markDirty();
  }

  function pickRating(r) {
    if (!current) return;
    setRatingOverrides((prev) => ({ ...prev, [current.id]: r }));
    markDirty();
  }

  // 预习错题勾选：记录 + 联动「预习有错题」话术（照评级「自动预填 + 勾选变化回落」范式）
  // n>0 自动勾上话术并按 n 填计数（清掉手动改的 N）；n=0 自动取消勾选
  function togglePreview(seq) {
    if (!current) return;
    const next = [...(previewSet.has(seq) ? previewChecked.filter((x) => x !== seq) : [...previewChecked, seq])].sort(
      (a, b) => a - b
    );
    setPreviewMap((prev) => ({ ...prev, [current.id]: next }));
    markDirty();
    const phrase = issuePhrases.find((p) => p.name === PREVIEW_ERROR_PHRASE);
    if (!phrase) return;
    const n = next.length;
    setIssuesMap((prev) => {
      const ids = prev[current.id] || [];
      const has = ids.includes(phrase.id);
      if (n > 0 && !has) return { ...prev, [current.id]: [...ids, phrase.id] };
      if (n === 0 && has) return { ...prev, [current.id]: ids.filter((x) => x !== phrase.id) };
      return prev;
    });
    setIssueParams((prev) => {
      const mine = { ...(prev[current.id] || {}) };
      if (n > 0) mine[phrase.id] = n;
      else delete mine[phrase.id];
      return { ...prev, [current.id]: mine };
    });
  }

  function saveNote(qid, note, awardedScore) {
    if (!current) return;
    setNotesMap((prev) => ({
      ...prev,
      [current.id]: { ...(prev[current.id] || {}), [qid]: note },
    }));
    setScoresMap((prev) => ({
      ...prev,
      [current.id]: {
        ...(prev[current.id] || {}),
        [qid]: awardedScore ?? prev[current.id]?.[qid] ?? 0,
      },
    }));
    setEditingQid(null);
    markDirty();
  }

  function uncheckFromEditor(qid) {
    if (!current) return;
    setCheckedFor(current.id, (ids) => ids.filter((x) => x !== qid));
    setEditingQid(null);
    markDirty();
  }

  function toggleIssue(phraseId) {
    if (!current) return;
    markDirty();
    const ids = issuesMap[current.id] || [];
    const unchecking = ids.includes(phraseId);
    setIssuesMap((prev) => ({
      ...prev,
      [current.id]: unchecking ? ids.filter((x) => x !== phraseId) : [...ids, phraseId],
    }));
    if (unchecking) {
      // 取消勾选时清掉该话术的参数
      setIssueParams((prev) => {
        const mine = { ...(prev[current.id] || {}) };
        delete mine[phraseId];
        return { ...prev, [current.id]: mine };
      });
    }
  }

  function setIssueCount(phraseId, n) {
    if (!current) return;
    setIssueParams((prev) => ({
      ...prev,
      [current.id]: { ...(prev[current.id] || {}), [phraseId]: n },
    }));
    markDirty();
  }

  function rerollGreeting() {
    if (greetingList.length < 2) return;
    const rest = greetingList.filter((p) => p.id !== greetingId);
    setGreetingId(rest[Math.floor(Math.random() * rest.length)].id);
  }

  function pickSlot(next) {
    setSlot(next);
    // 切换时段取该池第一条
    const list = phrases.filter((p) => p.category === `问候语·${next}`);
    setGreetingId(list[0]?.id ?? null);
  }

  // 反馈标题规则由后端定义（feedback.py），此处按返回字段拼装：
  // 厚少 {学生} U{n}L{m} 练习反馈；厚中 {学生} U{n}Day{m}[&U{n}B Preview] 伴学手册反馈
  function feedbackTitle() {
    if (!current || !assignment) return "";
    return `${current.name} ${assignment.unit_progress} ${assignment.class?.feedback_type || "反馈"}`;
  }

  // 反馈装配单一数据源（utils/feedback.js）：doc → 预览 / 纯文本 / HTML 三形态
  // 勾选的 Issue 话术 + 未交自动催交，追加到正文尾部（跟随保存进 final_text）；format 随话术走
  const issueTexts = useMemo(() => {
    if (!current || !assignment) return [];
    const ids = issuesMap[current.id] || [];
    const params = issueParams[current.id] || {};
    const lines = issuePhrases
      .filter((p) => ids.includes(p.id))
      .map((p) => {
        let text = fillIssuePlaceholders(p.content, assignment, assignment.class);
        // 仅对选了数量的「预习有错题」替换计数，不误伤其他话术
        const n = params[p.id];
        if (n && p.name === PREVIEW_ERROR_PHRASE) {
          text = text.replace("错了1个小题", `错了${n}个小题`);
        }
        return { text, format: p.format || "", name: p.name };
      });
    if (statusDraft === "未交" && urging) lines.push({ text: urging, format: "", name: "" });
    return lines;
  }, [current, assignment, issuesMap, issueParams, issuePhrases, statusDraft, urging]);

  const doc = useMemo(() => {
    const previewIssue = issueTexts.find((item) => item.name === PREVIEW_ERROR_PHRASE);
    const preview = previewIssue && previewChecked.length
      ? {
          ...previewIssue,
          items: previewChecked.map((seq) => ({
            seq,
            answer: previewAnswers[seq - 1] || "",
            explanation: previewExplanations[seq - 1] || "",
          })),
        }
      : null;
    return buildFeedbackDoc({
      title: feedbackTitle(),
      ratingPhrase,
      sections: assignment?.sections,
      checkedSet,
      notes: currentNotes,
      issueTexts: issueTexts.filter((item) => item.name !== PREVIEW_ERROR_PHRASE),
      preview,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assignment, current, checkedSet, currentNotes, ratingPhrase, issueTexts, previewChecked, previewAnswers, previewExplanations]);

  // 快照判定：一致（正常保存）→ 结构化重渲染；不一致（补录/历史）→ 回退纯文本
  const snapshotMatches = showSnapshot && snapshotMatchesDoc(snapshot, doc);
  const snapshotDisplay = snapshot ? collapseBlankLines(snapshot) : null;

  function buildPlainText() {
    if (!current || !assignment) return "";
    return docToText(doc);
  }

  async function copyAll() {
    try {
      // 「复制反馈」双格式：text/html 保留加粗（微信笔记），text/plain 兜底；
      // 快照视图复制存档原文（剥离问候语后），结构一致时 HTML 走当前装配
      const text = showSnapshot ? snapshot : docToText(doc);
      const html =
        showSnapshot && !snapshotMatches
          ? snapshot
              .split("\n")
              .map((l) => l.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"))
              .join("<br>")
          : docToHtml(doc);
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": new Blob([text], { type: "text/plain" }),
          "text/html": new Blob([html], { type: "text/html" }),
        }),
      ]);
      message.success("已复制反馈正文");
    } catch {
      // 老浏览器/权限问题回落纯文本
      try {
        await navigator.clipboard.writeText(showSnapshot ? snapshot : docToText(doc));
        message.success("已复制反馈正文");
      } catch {
        message.error("复制失败，请检查浏览器剪贴板权限");
      }
    }
  }

  async function copyGreeting() {
    try {
      await navigator.clipboard.writeText(greeting);
      message.success("已复制问候语");
    } catch {
      message.error("复制失败，请检查浏览器剪贴板权限");
    }
  }

  // 学生备注（仅自己可见）：批改页内直接编辑，成功后更新本地名单
  async function saveStudentNote() {
    if (!noteStudent) return;
    setNoteSaving(true);
    try {
      await apiPatch(`/students/${noteStudent.id}`, { note: noteText.trim() });
      setStudents((prev) =>
        prev.map((s) => (s.id === noteStudent.id ? { ...s, note: noteText.trim() } : s))
      );
      message.success("备注已保存");
      setNoteStudent(null);
    } catch (e) {
      message.error(e.message);
    } finally {
      setNoteSaving(false);
    }
  }

  // 失分板块手动改写：空串 = 回自动值（勾选变化不清除手动值，与等级覆盖的清除行为有意不同）
  function saveLostSections() {
    if (!current) return;
    setLostSectionsMap((prev) => ({ ...prev, [current.id]: lostText.trim() }));
    setLostOpen(false);
    markDirty();
  }

  // 清空当前学生勾选与已定稿内容（只动当前学生；标 dirty，保存时才落库）
  function clearCurrent() {
    if (!current) return;
    setCheckedMap((prev) => ({ ...prev, [current.id]: [] }));
    setNotesMap((prev) => ({ ...prev, [current.id]: {} }));
    markDirty();
    setClearOpen(false);
  }

  // 批改落库：分数/等级由后端按 score_weight 复算，成功后学生状态灯与分数改由后端数据驱动
  // finalOverride：补录模式粘贴的已有反馈全文（白名单——预览区始终只读，编辑只发生在表单弹窗）
  async function saveGrading(finalOverride = null, afterSaved = null) {
    if (!current || saving) return false;
    const complete = async () => {
      const success = await doSaveGrading(finalOverride, Boolean(afterSaved));
      if (success && afterSaved) afterSaved();
      return success;
    };
    // 改回「待批改」= 完整复位（清除错题/分数/快照），保存时二次确认防呆
    if (
      finalOverride === null &&
      statusDraft === "待批改" &&
      current.submission &&
      current.submission.status !== "待批改"
    ) {
      modal.confirm({
        title: "保存为待批改",
        content: "将清除该学生本次的批改记录（错题、分数、反馈快照），确认继续？",
        okText: "确认复位",
        cancelText: "取消",
        centered: true,
        zIndex: 1010,
        okButtonProps: { danger: true },
        onOk: complete,
      });
      return false;
    }
    return complete();
  }

  async function doSaveGrading(finalOverride = null, suppressCelebrate = false) {
    if (!current || saving) return false;
    setSaving(true);
    try {
      const body = buildPlainText();
      // 问候语不进快照：final_text 只存正文（标题+评级话术+题目+Issue）；
      // 补录模式（finalOverride）不变——老师粘什么存什么
      const finalText = finalOverride !== null ? finalOverride : body;
      // 本次用到的话术（问候/评级/Issue），驱动 use_count 越用越聪明；补录不计数
      const usedIds = finalOverride !== null ? [] : [
        ...(greetingId ? [greetingId] : greetingList[0]?.id ? [greetingList[0].id] : []),
        ...(ratingGroup && ratingPickId ? [ratingPickId] : []),
        ...(issuesMap[current.id] || []),
      ].filter(Boolean);
      await apiPut(`/assignments/${assignment.id}/students/${current.id}/grading`, {
        status: statusDraft,
        checked_question_ids: checkedIds,
        rating_override: ratingOverrides[current.id] || "",
        notes: currentNotes,
        scores: currentScores,
        final_text: finalText,
        used_phrase_ids: usedIds,
        preview_wrong: previewChecked,
      });
      const fresh = await apiGet(`/assignments/${assignmentId}/students`);
      await reloadTracking();
      setStudents(fresh);
      if (!suppressCelebrate) maybeCelebrate(fresh);
      // 快照回显：落库后预览立即显示存档原文；dirty 清除
      setSnapshotMap(Object.fromEntries(fresh.map((s) => [s.id, s.feedback_text ?? null])));
      setDirtyMap((prev) => ({ ...prev, [current.id]: false }));
      activityRef.current.add(current.id);
      const me = fresh.find((s) => s.id === current.id);
      if (me) {
        setCheckedMap((prev) => ({ ...prev, [me.id]: [...me.error_question_ids] }));
        setNotesMap((prev) => ({ ...prev, [me.id]: { ...me.error_notes } }));
        setScoresMap((prev) => ({ ...prev, [me.id]: { ...me.error_scores } }));
        setPreviewMap((prev) => ({ ...prev, [me.id]: [...(me.submission?.preview_wrong || [])] }));
        setStatusDrafts((prev) => ({ ...prev, [me.id]: me.submission?.status || statusDraft }));
      }
      clientLog.add(
        "ui",
        `批改保存：${current.name} · ${assignment.unit_label} len=${finalText.length} fp=${fp(finalText)}`
      );
      setSaveFailed(false);
      message.success(`已保存：${current.name}`);
      return true;
    } catch (e) {
      setSaveFailed(true);
      message.error(e.message);
      return false;
    } finally {
      setSaving(false);
    }
  }

  function openTransfer() {
    if (!current) return;
    setTransferTargetId(null);
    setTransferOpen(true);
    clientLog.add(
      "ui",
      `grading_transfer_open assignment=${assignment.id} source=${current.id} errors=${checkedIds.length} dirty=${Boolean(dirtyMap[current.id])}`
    );
  }

  async function transferGrading() {
    if (!current || !transferTarget || transferring) return;
    setTransferring(true);
    const finalText = showSnapshot ? snapshot : buildPlainText();
    try {
      const result = await apiPost(`/assignments/${assignment.id}/students/${current.id}/transfer`, {
        target_student_id: transferTarget.id,
        grading: {
          status: statusDraft,
          checked_question_ids: checkedIds,
          rating_override: ratingOverrides[current.id] || "",
          notes: currentNotes,
          scores: currentScores,
          final_text: finalText,
          used_phrase_ids: [],
          preview_wrong: previewChecked,
        },
      });
      const fresh = await apiGet(`/assignments/${assignmentId}/students`);
      await reloadTracking();
      const sourceFresh = fresh.find((s) => s.id === current.id);
      const targetFresh = fresh.find((s) => s.id === transferTarget.id);
      if (!sourceFresh || !targetFresh) throw new Error("迁移已保存，名单刷新失败，请刷新页面");

      setStudents(fresh);
      setSnapshotMap(Object.fromEntries(fresh.map((s) => [s.id, s.feedback_text ?? null])));
      setCheckedMap((prev) => ({
        ...prev,
        [sourceFresh.id]: [...sourceFresh.error_question_ids],
        [targetFresh.id]: [...targetFresh.error_question_ids],
      }));
      setNotesMap((prev) => ({
        ...prev,
        [sourceFresh.id]: { ...sourceFresh.error_notes },
        [targetFresh.id]: { ...targetFresh.error_notes },
      }));
      setScoresMap((prev) => ({
        ...prev,
        [sourceFresh.id]: { ...sourceFresh.error_scores },
        [targetFresh.id]: { ...targetFresh.error_scores },
      }));
      setPreviewMap((prev) => ({
        ...prev,
        [sourceFresh.id]: [...(sourceFresh.submission?.preview_wrong || [])],
        [targetFresh.id]: [...(targetFresh.submission?.preview_wrong || [])],
      }));
      setStatusDrafts((prev) => ({
        ...prev,
        [sourceFresh.id]: "待批改",
        [targetFresh.id]: targetFresh.submission?.status || statusDraft,
      }));
      setRatingOverrides((prev) => ({
        ...prev,
        [sourceFresh.id]: "",
        [targetFresh.id]: targetFresh.submission?.rating_override || "",
      }));
      setLostSectionsMap((prev) => ({ ...prev, [sourceFresh.id]: "", [targetFresh.id]: "" }));
      const pvPhrase = phrases.find(
        (p) => p.category === "Issue 模板" && p.name === PREVIEW_ERROR_PHRASE
      );
      const targetPreviewCount = targetFresh.submission?.preview_wrong?.length || 0;
      setIssuesMap((prev) => ({
        ...prev,
        [sourceFresh.id]: [],
        [targetFresh.id]: pvPhrase && targetPreviewCount ? [pvPhrase.id] : [],
      }));
      setIssueParams((prev) => ({
        ...prev,
        [sourceFresh.id]: {},
        [targetFresh.id]: pvPhrase && targetPreviewCount ? { [pvPhrase.id]: targetPreviewCount } : {},
      }));
      setDirtyMap((prev) => ({ ...prev, [sourceFresh.id]: false, [targetFresh.id]: false }));
      activityRef.current.add(targetFresh.id);
      setCurrentId(targetFresh.id);
      setSwitchTargetId(targetFresh.id);
      setTransferOpen(false);
      setTransferTargetId(null);
      setSaveFailed(false);
      continueStudentSwitch(targetFresh.id, targetFresh);
      clientLog.add(
        "ui",
        `grading_transfer_success assignment=${assignment.id} source=${sourceFresh.id} target=${targetFresh.id} errors=${targetFresh.error_question_ids.length} len=${result.target.final_text_length} fp=${result.target.final_text_fingerprint}`
      );
      message.success(`已迁移：${current.name} → ${transferTarget.name}`);
    } catch (e) {
      setSaveFailed(true);
      clientLog.add(
        "ui",
        `grading_transfer_error assignment=${assignment.id} source=${current.id} target=${transferTarget.id} error=${e.message}`
      );
      message.error(e.message);
    } finally {
      setTransferring(false);
    }
  }

  useEffect(() => {
    function onKeyDown(event) {
      if (event.repeat || event.isComposing || (!event.metaKey && !event.ctrlKey)) return;
      const target = event.target;
      if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"], .ant-select')) return;
      if (document.querySelector(".ant-modal-wrap:not(.ant-modal-wrap-hidden)")) return;
      if (event.key.toLowerCase() === "s") {
        event.preventDefault();
        saveGrading();
      } else if ((event.key === "ArrowUp" || event.key === "ArrowDown") && currentIndex >= 0) {
        event.preventDefault();
        stepStudent(event.key === "ArrowUp" ? -1 : 1);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [saveGrading, currentIndex, students]);

  if (error)
    return (
      <div className="page-enter">
        <div className="page-error">加载失败：{error}</div>
      </div>
    );
  if (!assignment) {
    // 三栏骨架：数据未就绪时先占位，消灭白屏闪；与内容态同根节点，骨架→内容是内层替换不二次播放
    return (
      <div className="page-enter">
        <AppHeader compact />
        <main className="grading-main">
          {[0, 1, 2].map((i) => (
            <section className="panel" key={i}>
              <div className="panel-head">
                <div className="skel skel-line" />
              </div>
              <div style={{ padding: "var(--s4)" }}>
                <div className="skel skel-block" />
                <div className="skel skel-block" style={{ marginTop: "var(--s3)" }} />
              </div>
            </section>
          ))}
        </main>
      </div>
    );
  }

  const c = assignment.class;
  const isTemp = Boolean(c?.is_temp);
  const tempEmpty = isTemp && students.length === 0;
  const editingQuestion = editingQid ? questionById[editingQid] : null;
  // 扣分明细小票：只保留真正产生扣分的题目与板块（未扣分一律不显示）
  const deductionSections = (assignment?.sections || [])
    .map((sec) => ({
      ...sec,
      items: sec.questions.filter((q) => checkedSet.has(q.id) && q.score_weight - awardedFor(q.id) > 0),
    }))
    .filter((sec) => sec.items.length > 0);

  return (
    <div className="page-enter">
      {celebrate && <Confetti />}
      {!tempEmpty && <AIFloat assignmentId={assignment.id} />}
      <AppHeader
        compact
        crumbs={[
          { label: "工作台", to: "/" },
          ...(isTemp
            ? [{ label: "临时批改", to: "/temp" }]
            : c
              ? [{ label: `${seriesLabel(c.series)} ${c.name}`, to: `/classes/${c.id}` }]
              : []),
          {
            label: `${assignment.unit_label} ${assignment.content}`.trim(),
            to: `/assignments/${assignment.slug || assignment.id}`,
          },
          { label: "批改" },
        ]}
      >
        {!isTemp && deadlineText(assignment.class_time) && (
          <span className="deadline">{deadlineText(assignment.class_time)}</span>
        )}
      </AppHeader>

      {tempEmpty ? (
        <main className="wrap">
          <Link className="back" to={`/assignments/${assignment.slug || assignment.id}`}>
            <IconChevronLeft />返回批次
          </Link>
          <div className="empty-state" style={{ marginTop: "var(--s3)" }}>
            <p>本批还没有名单</p>
            <div className="btn-row" style={{ justifyContent: "center" }}>
              <button className="btn primary" onClick={() => setImportOpen(true)}>
                添加本批名单
              </button>
              <Link className="btn" to={`/assignments/${assignment.slug || assignment.id}/quick`}>
                返回答案速查
              </Link>
            </div>
          </div>
        </main>
      ) : (
      <main className={`grading-main${leftCollapsed ? " left-collapsed" : ""}${rightCollapsed ? " right-collapsed" : ""}`}>
        {/* 左栏：学生名单 */}
        <section className="panel grading-students">
          <button
            type="button"
            className="panel-rail"
            aria-label="展开学生名单"
            aria-expanded={false}
            title="展开学生名单"
            onClick={() => setLeftCollapsed(false)}
          >
            <IconPanelLeft />
            <span>学生名单</span>
          </button>
          <div className="panel-back">
            <Link className="back" to={`/assignments/${assignment.slug || assignment.id}`}>
              <IconChevronLeft />返回批次
            </Link>
            <button
              type="button"
              className="panel-toggle"
              aria-label="收起学生名单"
              aria-expanded={!leftCollapsed}
              title="收起学生名单"
              onClick={() => setLeftCollapsed(true)}
            >
              <IconPanelLeft />
            </button>
          </div>
          <div className="panel-head">
            <div className="student-list-title">
              <span>学生名单</span>
              <div className="student-nav">
                <span className="student-nav-count">{currentIndex >= 0 ? `${currentIndex + 1}/${students.length}` : "—"}</span>
                <button
                  type="button"
                  className="panel-toggle"
                  aria-label="上一位学生"
                  title="上一位（Cmd/Ctrl+↑）"
                  disabled={currentIndex <= 0}
                  onClick={() => stepStudent(-1)}
                >
                  <IconChevron style={{ transform: "rotate(180deg)" }} />
                </button>
                <button
                  type="button"
                  className="panel-toggle"
                  aria-label="下一位学生"
                  title="下一位（Cmd/Ctrl+↓）"
                  disabled={currentIndex < 0 || currentIndex === students.length - 1}
                  onClick={() => stepStudent(1)}
                >
                  <IconChevron />
                </button>
              </div>
            </div>
            <div className="progress-track">
              <div
                className="progress-fill"
                style={{ width: students.length ? `${(processedCount / students.length) * 100}%` : 0 }}
              />
            </div>
            <div className="progress-num">
              已处理 {processedCount} / {students.length}
            </div>
          </div>
          {students.map((s) => {
            const sub = s.submission;
            const status = sub ? sub.status : "待批改";
            const state = (STATUS_META[status] || STATUS_META["待批改"]).state;
            return (
              <Tooltip
                key={s.id}
                placement="right"
                mouseEnterDelay={1}
                title={
                  <span className="qg-tip">
                    {s.code && <span className="qg-tip-code">{s.code}</span>}
                    {s.recent_scores?.length ? (
                      <>
                        {s.recent_scores.map((r) => (
                          <span className="qg-tip-row" key={r.unit_label}>
                            <span>{r.unit_label}</span>
                            <b>{isGpa ? fmtGpa(r.gpa) : Number(r.score).toFixed(2)}</b>
                          </span>
                        ))}
                        {(isGpa ? s.recent_avg_gpa != null : s.recent_avg_5 != null) && (
                          <span className="qg-tip-avg">{isGpa ? "近 5 次平均 GPA" : "近 5 次平均"} {isGpa ? fmtGpa(s.recent_avg_gpa) : s.recent_avg_5}</span>
                        )}
                      </>
                    ) : (
                      "暂无历史分数"
                    )}
                  </span>
                }
              >
                <div
                  className={s.id === currentId ? "stu active" : "stu"}
                  onClick={() => requestStudentSwitch(s.id)}
                >
                  <span className={`state ${state}`} />
                  <span className="name">{s.name}</span>
                  {status === "缺作业" && <span className="tag-lack">缺项</span>}
                  {status === "未交" && <span className="tag-miss">未交</span>}
                  <span
                    className={`score ${
                      s.id === currentId
                        ? statusDraft === "未交"
                          ? ""
                          : scoreTone(score)
                        : sub && sub.score !== null
                          ? scoreTone(sub.score)
                          : ""
                    }`}
                    title={isGpa ? `原分数 ${s.id === currentId ? score : fmtScore(sub?.score)}` : undefined}
                  >
                    {s.id === currentId
                      ? statusDraft === "未交"
                        ? "—"
                        : isGpa ? fmtGpa(currentGpa) : score
                      : sub && sub.score !== null
                        ? isGpa ? fmtGpa(sub.gpa) : fmtScore(sub.score)
                        : "—"}
                  </span>
                </div>
              </Tooltip>
            );
          })}
        </section>

        {/* 中栏：学生信息栏 + 批改区 */}
        <section className="panel">
          {current && (
            <>
              <div className="stu-panel">
                <div className="stu-info">
                  <h1>
                    {current.name} <CodeChip code={current.code} />
                  </h1>
                  <div className="stu-meta">
                    {c ? `${seriesLabel(c.series)} ${c.name}` : ""} · {assignment.unit_label}{" "}
                    {assignment.content}
                    {!isTemp && ` · 第 ${assignment.lesson_no} 次课`} ·{" "}
                    <CodeChip code={assignment.code} />
                  </div>
                  {!isTemp && (
                    <div className="stu-stats">
                      <div className="stat" title={isGpa ? `原平均分 ${fmtScore(current.recent_avg_5)}` : undefined}>
                        <div className="k">{isGpa ? "近 5 次平均 GPA" : "近 5 次平均"}</div>
                        <div className="v">{isGpa ? fmtGpa(current.recent_avg_gpa) : fmtScore(current.recent_avg_5)}</div>
                      </div>
                      <div className="stat" title={isGpa ? `原分数 ${fmtScore(current.last_score)}` : undefined}>
                        <div className="k">{isGpa ? "上一次 GPA" : "上一次"}</div>
                        <div className="v">{isGpa ? fmtGpa(current.last_gpa) : fmtScore(current.last_score)}</div>
                      </div>
                      <div className="stat">
                        <div className="k">本次出勤</div>
                        <div className="v">已到</div>
                      </div>
                    </div>
                  )}
                  {!isTemp && current.weak_sections.length > 0 && (
                    <div className="weak-tags">
                      {current.weak_sections.map((sec) => (
                        <span className="weak-tag" key={sec}>
                          薄弱 · {sec}
                        </span>
                      ))}
                    </div>
                  )}
                  <span
                    className="stu-note clickable"
                    onClick={() => {
                      setNoteStudent(current);
                      setNoteText(current.note || "");
                    }}
                  >
                    {current.note || "+ 添加备注（仅自己可见）"}
                  </span>
                </div>
                <div className="score-hero-stack">
                  <ScoreViewToggle />
                  <button
                    type="button"
                    className="score-hero score-hero-button"
                    onClick={() => setBreakdownOpen(true)}
                    title="查看实时扣分明细"
                  >
                    <div className="lab">{isGpa ? "当前 GPA · 预览" : "当前分数 · 预览"}</div>
                    <div className={`num ${statusDraft === "未交" ? "" : scoreTone(score)}`}>
                      {statusDraft === "未交" ? "—" : isGpa ? fmtGpa(currentGpa) : score}
                    </div>
                    <div className="of">
                      {statusDraft === "未交"
                        ? "未交 · 不计分"
                        : isGpa
                          ? `原分数 ${score} · 点击查明细`
                          : `已勾选 ${checkedIds.length} / ${totalQuestions} 题 · 点击查明细`}
                    </div>
                  </button>
                </div>
              </div>

              {statusDraft !== "未交" && (
                <div className="rating-row">
                  <span className="lab">等级</span>
                  <div className="grade-pick">
                    {RATINGS.map((r) => (
                      <button
                        key={r}
                        className={r === rating ? `on ${ratingTone(r)}`.trim() : ""}
                        onClick={() => pickRating(r)}
                      >
                        {r}
                      </button>
                    ))}
                  </div>
                  <span className="auto-tag">
                    {ratingOverrides[current.id]
                      ? `已手动覆盖为 ${rating} · 自动预选 ${autoRating}`
                      : `已按 ${score} 自动预选 ${autoRating} · 可手动调整`}
                  </span>
                  <span className="rating-save-status">
                    <SaveStatus
                      dirty={Boolean(dirtyMap[current?.id])}
                      saving={saving || transferring}
                      failed={saveFailed}
                    />
                  </span>
                </div>
              )}

              {statusDraft !== "未交" && !isPerfect && (
                <div className="lost-row">
                  <span className="lab">失分板块</span>
                  <button
                    className="lost-value"
                    onClick={() => {
                      setLostText(manualLostSections.trim() || autoLostSections);
                      setLostOpen(true);
                    }}
                  >
                    {lostSections}
                  </button>
                  <span className="auto-tag">
                    {manualLostSections.trim() ? "手动 · 清空恢复自动" : "自动 · 点击改写"}
                  </span>
                </div>
              )}

              <div className="save-row">
                <span className="lab">提交状态</span>
                <Select
                  value={statusDraft}
                  onChange={(v) => {
                    setStatusDrafts((prev) => ({ ...prev, [current.id]: v }));
                    markDirty();
                  }}
                  options={STATUS_OPTIONS}
                  style={{ width: 110 }}
                />
                <button className="btn primary" onClick={() => saveGrading()} disabled={saving || trackingSaving}>
                  {saving ? "保存中…" : "保存批改"}
                </button>
                <button
                  className="btn"
                  disabled={saving || trackingSaving}
                  title="线下已批改：勾选错题只为算分存档，反馈粘贴已发送的原文"
                  onClick={() => {
                    setRetroText("");
                    setRetroOpen(true);
                  }}
                >
                  补录保存
                </button>
                <AnswerFloat assignment={assignment} />
                <button className="btn" onClick={() => setTrackingOpen(true)}>
                  提交登记
                </button>
                <button
                  className="btn"
                  onClick={openTransfer}
                  disabled={saving || trackingSaving || transferring || statusDraft === "待批改"}
                  title="将当前整份批改转给本批次的另一名学生"
                >
                  迁移批改
                </button>
                <button className="btn danger" onClick={() => setClearOpen(true)}>
                  清空勾选
                </button>
                {statusDraft === "未交" && (
                  <span className="save-row-status">
                    <SaveStatus
                      dirty={Boolean(dirtyMap[current?.id])}
                      saving={saving || transferring}
                      failed={saveFailed}
                    />
                  </span>
                )}
              </div>

              {issuePhrases.length > 0 && (
                <div className="group">
                  <div className="group-head">
                    <span className="gname">情况</span>
                  </div>
                  <div className="chips">
                    {issuePhrases.map((p) => {
                      const on = (issuesMap[current.id] || []).includes(p.id);
                      const count = (issueParams[current.id] || {})[p.id] ?? 1;
                      return (
                        <span className="issue-item" key={p.id}>
                          <span
                            className={on ? "chip text on" : "chip text"}
                            onClick={() => toggleIssue(p.id)}
                          >
                            {p.name}
                          </span>
                          {on && p.name === PREVIEW_ERROR_PHRASE && (
                            <span className="slot-pick">
                              {PREVIEW_ERROR_COUNTS.map((n) => (
                                <span
                                  key={n}
                                  className={n === count ? "chip on" : "chip"}
                                  onClick={() => setIssueCount(p.id, n)}
                                >
                                  {n}
                                </span>
                              ))}
                            </span>
                          )}
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}

              {assignment.has_preview && (
                <div className="group">
                  <div className="group-head">
                    <span className="gname">
                      预习 · {assignment.unit_progress?.split("&")[1] || "Preview"}
                    </span>
                    <span className="gmeta">5 题 · 不计分</span>
                  </div>
                  <div className="chips">
                    {previewAnswers.length === 5 ? (
                      [1, 2, 3, 4, 5].map((seq) => (
                        <span
                          key={seq}
                          className={previewSet.has(seq) ? "chip on" : "chip"}
                          onClick={() => togglePreview(seq)}
                        >
                          {seq}·{previewAnswers[seq - 1]}
                        </span>
                      ))
                    ) : (
                      <Link className="chip text" to={`/assignments/${assignment.slug || assignment.id}`}>
                        预习答案未录入
                      </Link>
                    )}
                  </div>
                </div>
              )}

              {assignment.sections.map((sec) => {
                const ids = sec.questions.map((q) => q.id);
                const allOn = ids.length > 0 && ids.every((qid) => checkedSet.has(qid));
                const modes = [...new Set(sec.questions.map((q) => modeLabel(q.mode)))].join(" / ");
                return (
                  <div className="group" key={sec.section}>
                    <div className="group-head">
                      <span className="gname">{sec.section}</span>
                      <span className="gmeta">
                        {sec.question_count} 题 · {modes}
                      </span>
                      <span className="gact" onClick={() => toggleGroup(sec)}>
                        {allOn ? "清空" : "全选"}
                      </span>
                    </div>
                    <div className="chips">
                      {sec.questions.map((q) => (
                        <span
                          key={q.id}
                          className={checkedSet.has(q.id) ? "chip on" : "chip"}
                          onClick={() => toggleChip(q.id)}
                        >
                          {q.seq}
                        </span>
                      ))}
                    </div>
                  </div>
                );
              })}
              <div className="pad-bottom" />
            </>
          )}
        </section>

        {/* 右栏：只读预览 */}
        <section className="panel grading-preview">
          <button
            type="button"
            className="panel-rail"
            aria-label="展开反馈预览"
            aria-expanded={false}
            title="展开反馈预览"
            onClick={() => setRightCollapsed(false)}
          >
            <IconPanelRight />
            <span>反馈预览</span>
          </button>
          <div className="panel-head pv-head">
            反馈预览
            <div className="pv-actions">
              <button className="btn primary" onClick={copyAll}>
                复制反馈
              </button>
              <button
                type="button"
                className="panel-toggle"
                aria-label="收起反馈预览"
                aria-expanded={!rightCollapsed}
                title="收起反馈预览"
                onClick={() => setRightCollapsed(true)}
              >
                <IconPanelRight />
              </button>
            </div>
          </div>
          {hasGreetings && (
            <div className="greeting-box">
              <div className="greeting-bar">
                <span className="slot-pick">
                  {GREETING_SLOTS.map((s) => (
                    <span
                      key={s}
                      className={s === slot ? "chip text on" : "chip text"}
                      onClick={() => pickSlot(s)}
                    >
                      {s}
                    </span>
                  ))}
                </span>
                <span className="btn-row">
                  <button className="btn" onClick={rerollGreeting}>
                    换一条
                  </button>
                  <button className="btn primary" onClick={copyGreeting}>
                    复制问候语
                  </button>
                </span>
              </div>
              {greeting && <div className="greeting-text">{greeting}</div>}
            </div>
          )}
          <div className="preview">
            {showSnapshot && !snapshotMatches ? (
              // 补录/历史快照：回退纯文本（剥问候语 + 折叠连续空行，存档原文不动）
              <>
                <div>
                  <span className="snapshot-tag">已存档快照</span>
                </div>
                <p>{snapshotDisplay}</p>
              </>
            ) : (
              <>
                {showSnapshot && (
                  <div>
                    <span className="snapshot-tag">已存档快照</span>
                  </div>
                )}
                {current && (
                  <h3>
                    <strong>{doc.title}</strong>
                  </h3>
                )}
                {doc.ratingPhrase && <p className="rating-line">{doc.ratingPhrase}</p>}
                {doc.blocks.map((block) => (
                  <div key={block.section}>
                    <h3>
                      <strong>{sectionTitle(block.section)}</strong>
                    </h3>
                    {block.items.map((item) =>
                      item.kind === "answer" ? (
                        <div className="qitem" key={item.id}>
                          <div className="qitem-answer">
                            {item.seq}. <b>{item.answer}</b>
                          </div>
                          <div className="qitem-expl">{item.explanation}</div>
                        </div>
                      ) : item.text ? (
                        <p key={item.id}>{item.text}</p>
                      ) : (
                        <p key={item.id}>
                          <span className="blank">{item.blank}</span>
                        </p>
                      )
                    )}
                  </div>
                ))}
                {/* Issue 话术按话术 format 渲染（title_bold 首行加粗 / body_italic 其余行倾斜） */}
                {doc.issues.map((item, i) => (
                  <p key={i}>
                    {issueLinesOf(item).map((l, j) => (
                      <span key={j}>
                        {j > 0 && "\n"}
                        {l.bold ? <strong>{l.text}</strong> : l.italic ? <em>{l.text}</em> : l.text}
                      </span>
                    ))}
                  </p>
                ))}
                {doc.preview && (
                  <div className="preview-feedback">
                    <p>
                      {issueLinesOf(doc.preview).map((line, index) => (
                        <span key={index}>
                          {index > 0 && "\n"}
                          {line.bold ? <strong>{line.text}</strong> : line.italic ? <em>{line.text}</em> : line.text}
                        </span>
                      ))}
                    </p>
                    <p className="preview-guide">以下是参考解析，小朋友可以对照参考哦：</p>
                    {doc.preview.items.map((item) => (
                      <div className="qitem" key={item.seq}>
                        <div className="qitem-answer">{item.seq}. <b>{item.answer}</b></div>
                        {item.explanation && <div className="qitem-expl">{item.explanation}</div>}
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </section>
      </main>
      )}

      {isTemp && (
        <StudentImportModal
          open={importOpen}
          onClose={() => setImportOpen(false)}
          students={students}
          title="添加本批名单"
          existingLabel="本批已有"
          onImport={(names, allowDuplicates) =>
            apiPost(`/assignments/${assignment.id}/students/batch`, {
              names,
              allow_duplicates: allowDuplicates,
            })
          }
          onImported={() => setReloadKey((key) => key + 1)}
        />
      )}

      <QuestionEditor
        question={editingQuestion}
        note={editingQid ? currentNotes[editingQid] : ""}
        score={editingQid ? currentScores[editingQid] ?? 0 : 0}
        maxScore={editingQuestion?.score_weight || 0}
        studentId={current?.id}
        open={Boolean(editingQid)}
        onClose={() => setEditingQid(null)}
        onSave={(note, awardedScore) => saveNote(editingQid, note, awardedScore)}
        onUncheck={() => uncheckFromEditor(editingQid)}
      />

      <Modal
        centered
        open={breakdownOpen}
        onCancel={() => setBreakdownOpen(false)}
        footer={null}
        width={520}
        title="扣分明细 · 实时"
      >
        <div className="receipt">
          <div className="receipt-head">
            <div className="receipt-title">当前得分 {score}</div>
            <div className="receipt-meta">仅显示扣分项 · 已勾选 {checkedIds.length} / {totalQuestions} 题</div>
          </div>
          {deductionSections.length === 0 && <div className="receipt-sec">暂无扣分</div>}
          {deductionSections.map((sec) => {
            const secLost = sec.items.reduce((sum, q) => sum + (q.score_weight - awardedFor(q.id)), 0);
            return (
              <div className="receipt-sec" key={sec.section}>
                <div className="receipt-sec-t receipt-sec-deduct">
                  <span>{sec.section}</span>
                  <span>扣 {fmtScore(secLost)}</span>
                </div>
                <div className="receipt-bill">
                  {sec.items.map((q) => (
                    <div className="receipt-bill-row" key={q.id}>
                      <span>第 {q.seq} 题</span>
                      <span className="receipt-bill-sum score-receipt-points">
                        <b>{fmtScore(awardedFor(q.id))}</b> / {fmtScore(q.score_weight)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
          {deductionSections.length > 0 && (
            <div className="receipt-sec">
              <div className="receipt-bill">
                <div className="receipt-bill-total">
                  <span>合计扣分</span>
                  <span className="receipt-total-v">扣 {fmtScore(deductedWeight)}</span>
                </div>
              </div>
            </div>
          )}
        </div>
      </Modal>

      <Modal
        centered
        open={lostOpen}
        onCancel={() => setLostOpen(false)}
        onOk={saveLostSections}
        title="失分板块"
        okText="保存"
        cancelText="取消"
        width={400}
        destroyOnHidden
      >
        <Input
          value={lostText}
          onChange={(e) => setLostText(e.target.value)}
          onPressEnter={saveLostSections}
          placeholder="如 造句和语法"
        />
      </Modal>

      <Modal
        centered
        open={retroOpen}
        onCancel={() => setRetroOpen(false)}
        onOk={() => {
          setRetroOpen(false);
          saveGrading(retroText.trim());
        }}
        confirmLoading={saving}
        title={`补录保存 · ${current?.name}`}
        okText="补录落库"
        cancelText="取消"
        width={560}
        destroyOnHidden
      >
        <Input.TextArea
          value={retroText}
          onChange={(e) => setRetroText(e.target.value)}
          rows={10}
          placeholder={
            "粘贴已发送给家长的反馈全文（存档用）\n留空则只保存分数、等级与错题记录"
          }
        />
        <p className="login-hint">
          分数/等级仍按勾选错题自动复算；粘贴的原文原样存入反馈快照。
        </p>
      </Modal>

      <Modal
        centered
        open={transferOpen}
        onCancel={() => !transferring && setTransferOpen(false)}
        onOk={transferGrading}
        confirmLoading={transferring}
        okButtonProps={{ disabled: !transferTarget }}
        cancelButtonProps={{ disabled: transferring }}
        maskClosable={!transferring}
        closable={!transferring}
        keyboard={!transferring}
        title="迁移批改"
        okText="确认迁移"
        cancelText="取消"
        width={480}
        destroyOnHidden
      >
        <p>
          {current?.name} → {transferTarget?.name || "请选择目标学生"} · {checkedIds.length} 道错题 · {statusDraft}
        </p>
        <Select
          value={transferTargetId}
          onChange={setTransferTargetId}
          popupMatchSelectWidth
          styles={{ popup: { root: { width: "min(420px, calc(100vw - 80px))" } } }}
          placeholder="选择目标学生"
          notFoundContent="没有可接收的学生"
          options={transferStudents.map((s) => ({
            value: s.id,
            label: (
              <span className="transfer-option">
                <span className="transfer-option-name" style={{ width: `${transferNameWidth}ch` }}>
                  {s.name}
                </span>
                <span className="transfer-option-code">{s.code}</span>
              </span>
            ),
          }))}
          style={{ width: "100%" }}
        />
        <p className="danger-text">
          迁移后，{current?.name} 将恢复为待批改；当前错题、解析、得分与反馈将保存到目标学生。
        </p>
      </Modal>

      <Modal
        centered
        open={clearOpen}
        onCancel={() => setClearOpen(false)}
        onOk={clearCurrent}
        okButtonProps={{ danger: true }}
        title="清空勾选"
        okText="确认清空"
        cancelText="取消"
        width={400}
        destroyOnHidden
      >
        <p className="danger-text">
          将清空当前学生（{current?.name}）的全部勾选与已定稿内容。
        </p>
      </Modal>

      <Modal
        centered
        open={switchGuardOpen}
        onCancel={() => {
          setSwitchGuardOpen(false);
          setSwitchTargetId(null);
        }}
        footer={null}
        title="当前批改尚未保存"
        width={440}
      >
        <p>
          {current?.name} 的批改有未保存修改，切换到 {students.find((student) => student.id === switchTargetId)?.name || "另一位学生"} 前先选择处理方式。
        </p>
        <div className="modal-actions guard-actions">
          <button
            className="btn"
            disabled={saving}
            onClick={() => {
              setSwitchGuardOpen(false);
              setSwitchTargetId(null);
            }}
          >
            留在当前
          </button>
          <button
            className="btn"
            disabled={saving}
            onClick={() => {
              clientLog.operation("grading_switch_guard", "keep_draft", {
                student: currentId,
                target: switchTargetId,
              });
              setSwitchGuardOpen(false);
              continueStudentSwitch(switchTargetId);
            }}
          >
            保留草稿并切换
          </button>
          <button className="btn primary" disabled={saving} onClick={saveCurrentAndSwitch}>
            {saving ? "保存中…" : "保存并切换"}
          </button>
        </div>
      </Modal>

      <Modal
        centered
        open={registrationGuardOpen}
        onCancel={() => {
          setRegistrationGuardOpen(false);
          setSwitchTargetId(null);
        }}
        footer={null}
        title="切换前完成提交登记"
        width={440}
      >
        <p>{current?.name} 的其他提交项目尚未完成登记确认，主作业自动打勾不等于已完成登记。</p>
        <div className="modal-actions guard-actions">
          <button
            className="btn"
            onClick={() => {
              clientLog.operation("tracking_switch_guard", "continue", {
                student: currentId,
                target: switchTargetId,
              });
              finishStudentSwitch(switchTargetId);
            }}
          >
            继续切换
          </button>
          <button
            className="btn primary"
            onClick={() => {
              setRegistrationGuardOpen(false);
              setTrackingOpen(true);
            }}
          >
            去登记
          </button>
        </div>
      </Modal>

      <TrackingModal
        open={trackingOpen}
        onClose={closeTracking}
        student={tracking?.students.find((student) => student.id === currentId) || null}
        items={tracking?.items || []}
        pendingCells={trackingPendingCells}
        onToggle={toggleTrackingCell}
        onComplete={completeTrackingAndSwitch}
        error={trackingError}
        saveFailed={trackingSaveFailed}
      />

      <Modal
        centered
        open={noteStudent !== null}
        onCancel={() => setNoteStudent(null)}
        onOk={saveStudentNote}
        confirmLoading={noteSaving}
        title={noteStudent ? `${noteStudent.name} 的备注` : "备注"}
        okText="保存"
        cancelText="取消"
        width={400}
        destroyOnHidden
      >
        <Input.TextArea
          value={noteText}
          onChange={(e) => setNoteText(e.target.value)}
          rows={4}
          placeholder="仅自己可见"
        />
      </Modal>
    </div>
  );
}
