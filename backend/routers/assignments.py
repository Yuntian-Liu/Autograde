import hashlib
import json
import logging

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from access import owned_assignment
from auth.dependencies import get_current_user
from auth.models import User
from codes import default_cohort
from database import get_db
from feedback import feedback_title, sync_unit_label, validate_assignment_metadata, validate_unit_fields
from models import (
    AbilityReport,
    Assignment,
    BatchAnalysisReport,
    Class,
    ErrorRecord,
    FeedbackSnapshot,
    Phrase,
    Question,
    Student,
    Submission,
    TrackingCompletion,
    TrackingItem,
    TrackingMark,
    utcnow,
)
from rating import get_thresholds, gpa_for_rating, rating_for
from tracking import (
    TrackingItemIn,
    clear_main_manual_mark,
    custom_tracking_items,
    replace_tracking_items,
    tracking_item_brief,
)
from routers.classes import StudentsBatchIn, _import_students
from serializers import (
    GRADED_STATUSES,
    PROCESSED_STATUSES,
    assignment_brief,
    assignment_roster_stats,
    assignment_status,
    assignment_student_condition,
    class_brief,
    parse_options,
    question_brief,
    student_brief,
    student_participates,
    submission_brief,
)

router = APIRouter(prefix="/api/assignments", tags=["assignments"])
workspace_router = APIRouter(prefix="/api", tags=["temp-workspace"])
logger = logging.getLogger("autograde.grading")
logger.setLevel(logging.INFO)

SUBMISSION_STATUSES = ("待批改", "已批改", "缺作业", "未交")
QUESTION_MODES = ("verbatim", "ai_expand", "manual")
SCORE_MODES = ("binary", "partial")


async def _assignment_progress(db: AsyncSession, a: Assignment) -> dict:
    """进度只统计本批参与学生；免批和无参与关系均不产生待办。"""
    question_count = (
        await db.execute(select(func.count(Question.id)).where(Question.assignment_id == a.id))
    ).scalar_one()
    total_students, by_status = await assignment_roster_stats(db, a)
    unrecorded = total_students - sum(by_status.values())
    return {
        "question_count": question_count,
        "total_students": total_students,
        "graded_count": sum(by_status.get(s, 0) for s in PROCESSED_STATUSES),
        "pending_count": by_status.get("待批改", 0) + unrecorded,
        "missing_count": by_status.get("缺作业", 0),
        "absent_count": by_status.get("未交", 0),
    }


@router.get("")
async def list_assignments(
    limit: int = Query(default=8, ge=1, le=50),
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> list[dict]:
    """最近批次：工作台「最近批次」板块数据源（仅本人班级）。"""
    assignments = (
        await db.execute(
            select(Assignment)
            .join(Class, Assignment.class_id == Class.id)
            .where(Class.owner_uid == user.uid, Class.is_temp.is_(False))
            .order_by(Assignment.created_at.desc())
            .limit(limit)
        )
    ).scalars().all()
    result = []
    for a in assignments:
        c = await db.get(Class, a.class_id)
        result.append(
            {
                **assignment_brief(a),
                "status": await assignment_status(db, a),  # 动态推导，覆盖静态字段
                **await _assignment_progress(db, a),
                "class": class_brief(c, a) if c else None,
            }
        )
    return result


@workspace_router.get("/temp-workspace")
async def get_temp_workspace(
    db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)
) -> dict:
    c = (
        await db.execute(
            select(Class)
            .where(Class.owner_uid == user.uid, Class.is_temp.is_(True))
            .order_by(Class.id)
        )
    ).scalars().first()
    if c is None:
        c = Class(
            owner_uid=user.uid,
            name="临时批改",
            series="TMP",
            level=0,
            term="",
            schedule="",
            cohort=default_cohort(),
            is_temp=True,
        )
        db.add(c)
        await db.commit()

    assignments = (
        await db.execute(
            select(Assignment)
            .where(Assignment.class_id == c.id)
            .order_by(Assignment.created_at.desc())
        )
    ).scalars().all()
    items = []
    for a in assignments:
        progress = await _assignment_progress(db, a)
        items.append(
            {
                **assignment_brief(a),
                "status": await assignment_status(db, a),
                **progress,
                "student_count": progress["total_students"],
                "class": class_brief(c, a),
            }
        )
    return {"id": c.id, "is_temp": True, "assignments": items}


@router.get("/{assignment_id}")
async def get_assignment(
    assignment_id: str,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    a = await owned_assignment(db, assignment_id, user)
    assignment_id = a.id  # slug 入口归一化为主键，正文查询不受影响
    c = await db.get(Class, a.class_id)

    questions = (
        await db.execute(
            select(Question)
            .where(Question.assignment_id == assignment_id)
            .order_by(Question.section, Question.seq)
        )
    ).scalars().all()

    # 逐题正确率：分母 = 已批改（已批改/缺作业）学生数；答错名单随题输出（量小）
    graded_sids = set(
        (
            await db.execute(
                select(Submission.student_id).where(
                    Submission.assignment_id == assignment_id,
                    Submission.status.in_(GRADED_STATUSES),
                )
            )
        ).scalars().all()
    )
    wrong_rows = (
        await db.execute(
            select(ErrorRecord.question_id, ErrorRecord.student_id, Student.name)
            .join(Student, ErrorRecord.student_id == Student.id)
            .join(Question, ErrorRecord.question_id == Question.id)
            .where(Question.assignment_id == assignment_id)
        )
    ).all()
    wrong_by_q: dict[int, list[tuple[int, str]]] = {}
    for qid, sid, name in wrong_rows:
        if sid in graded_sids:  # 未批改/未交学生不进统计
            wrong_by_q.setdefault(qid, []).append((sid, name))
    base = len(graded_sids)

    # 按板块分组（组内保持 seq 序），组间顺序：手动 section_order 优先，缺省按录入顺序（组首题 id）
    groups: dict[str, list] = {}
    for q in questions:
        groups.setdefault(q.section, []).append(q)
    try:
        custom_order = json.loads(a.section_order) if a.section_order else []
    except ValueError:
        custom_order = []
    if custom_order:
        ordered = [n for n in custom_order if n in groups]  # 列表内有效板块按序
        ordered += sorted(
            (n for n in groups if n not in custom_order),
            key=lambda n: min(q.id for q in groups[n]),
        )  # 后录的新板块 append 兜底
    else:
        ordered = sorted(groups, key=lambda n: min(q.id for q in groups[n]))

    sections: list[dict] = []
    for name in ordered:
        sec = {"section": name, "questions": []}
        for q in groups[name]:
            item = question_brief(q)
            wrong = wrong_by_q.get(q.id, [])
            item["correct_rate"] = round(100 * (base - len(wrong)) / base, 2) if base > 0 else None
            item["wrong_students"] = [{"id": sid, "name": name_} for sid, name_ in wrong]
            sec["questions"].append(item)
        sec["question_count"] = len(sec["questions"])
        sec["total_weight"] = round(sum(q["score_weight"] for q in sec["questions"]), 2)
        sections.append(sec)

    return {
        **assignment_brief(a),
        "status": await assignment_status(db, a),  # 动态推导，覆盖静态字段
        **await _assignment_progress(db, a),
        "class": class_brief(c, a) if c else None,
        "sections": sections,
        "tracking_items": [
            tracking_item_brief(item) for item in await custom_tracking_items(db, a.id)
        ],
        "total_weight": round(sum(q.score_weight for q in questions), 2),
    }


@router.get("/{assignment_id}/students")
async def get_assignment_students(
    assignment_id: str,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> list[dict]:
    """批改界面左栏数据源：每个学生带提交状态/分数/等级、已勾选错题、历史数据。"""
    a = await owned_assignment(db, assignment_id, user)
    assignment_id = a.id  # slug 入口归一化为主键，正文查询不受影响

    students = (
        await db.execute(
            select(Student)
            .where(Student.class_id == a.class_id, assignment_student_condition(a))
            .order_by(Student.id)
        )
    ).scalars().all()

    # 最新反馈快照（每生一条，整批一次查询避免 N+1；供批改页快照回显）
    snap_rows = (
        await db.execute(
            select(FeedbackSnapshot.student_id, FeedbackSnapshot.final_text)
            .where(FeedbackSnapshot.assignment_id == assignment_id)
            .order_by(FeedbackSnapshot.id.desc())
        )
    ).all()
    latest_snapshots: dict[int, str] = {}
    for sid, text in snap_rows:
        latest_snapshots.setdefault(sid, text)

    result = []
    for s in students:
        sub = (
            await db.execute(
                select(Submission).where(
                    Submission.student_id == s.id, Submission.assignment_id == assignment_id
                )
            )
        ).scalars().first()

        # 本批次已记录的错题（用于批改界面预勾选）与已定稿的 note
        error_rows = (
            await db.execute(
                select(ErrorRecord)
                .join(Question, ErrorRecord.question_id == Question.id)
                .where(ErrorRecord.student_id == s.id, Question.assignment_id == assignment_id)
            )
        ).scalars().all()
        error_question_ids = [er.question_id for er in error_rows]
        error_notes = {str(er.question_id): er.note for er in error_rows if er.note}
        error_scores = {str(er.question_id): er.awarded_score for er in error_rows}

        # 历史分数：本班其他批次中已批改/缺作业的分数，按课次倒序
        history_rows = (
            await db.execute(
                select(Submission.score, Assignment.unit_label, Submission.rating, Submission.rating_override)
                .join(Assignment, Submission.assignment_id == Assignment.id)
                .where(
                    Submission.student_id == s.id,
                    Submission.assignment_id != assignment_id,
                    Submission.status.in_(GRADED_STATUSES),
                    Submission.score.is_not(None),
                )
                .order_by(Assignment.lesson_no.desc())
            )
        ).all()
        history_scores = [r[0] for r in history_rows]
        recent = [float(x) for x in history_scores[:5]]
        recent_avg_5 = round(sum(recent) / len(recent), 2) if recent else None
        recent_gpas = [gpa_for_rating(override or rating) for _, _, rating, override in history_rows[:5]]
        recent_gpas = [gpa for gpa in recent_gpas if gpa is not None]
        recent_avg_gpa = round(sum(recent_gpas) / len(recent_gpas), 2) if recent_gpas else None
        last_score = round(float(history_scores[0]), 2) if history_scores else None
        last_gpa = gpa_for_rating(history_rows[0][3] or history_rows[0][2]) if history_rows else None
        recent_scores = [
            {
                "unit_label": lbl,
                "score": round(float(sc), 2),
                "gpa": gpa_for_rating(override or rating),
            }
            for sc, lbl, rating, override in history_rows[:3]
        ]

        # 历史薄弱板块：按错题数取前 3
        weak_rows = (
            await db.execute(
                select(Question.section, func.count(ErrorRecord.id))
                .join(ErrorRecord, ErrorRecord.question_id == Question.id)
                .where(ErrorRecord.student_id == s.id)
                .group_by(Question.section)
                .order_by(func.count(ErrorRecord.id).desc())
                .limit(3)
            )
        ).all()
        weak_sections = [section for section, _ in weak_rows]

        result.append(
            {
                **student_brief(s),
                "submission": submission_brief(sub) if sub else None,
                "error_question_ids": error_question_ids,
                "error_notes": error_notes,
                "error_scores": error_scores,
                "feedback_text": latest_snapshots.get(s.id),
                "recent_avg_5": recent_avg_5,
                "recent_avg_gpa": recent_avg_gpa,
                "last_score": last_score,
                "last_gpa": last_gpa,
                "recent_scores": recent_scores,
                "weak_sections": weak_sections,
            }
        )
    return result


@router.post("/{assignment_id}/students/batch", status_code=201)
async def import_temp_students(
    assignment_id: str,
    body: StudentsBatchIn,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    a = await owned_assignment(db, assignment_id, user)
    c = await db.get(Class, a.class_id)
    if not c.is_temp:
        raise HTTPException(status_code=400, detail="仅临时批次支持按批导入学生")
    return await _import_students(db, c, body.names, body.allow_duplicates, a)


class AssignmentPatch(BaseModel):
    unit_no: int | None = None
    lesson_type: str | None = None
    unit_lesson_no: int | None = None
    has_preview: bool | None = None
    preview_unit_no: int | None = None
    preview_half: str | None = None
    preview_answers: list[str] | None = None  # 预习答题卡：恰好 5 个 A/B/C/D
    preview_explanations: list[str] | None = None  # 恰好 5 条，允许空解析
    lesson_no: int | None = None
    class_time: str | None = None
    content: str | None = None
    status: str | None = None
    series: str | None = None
    level: int | None = None
    term: str | None = None
    note: str | None = Field(default=None, max_length=128)
    tracking_items: list[TrackingItemIn] | None = None


@router.patch("/{assignment_id}")
async def update_assignment(
    assignment_id: str,
    body: AssignmentPatch,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    a = await owned_assignment(db, assignment_id, user)
    assignment_id = a.id  # slug 入口归一化为主键，正文查询不受影响
    c = await db.get(Class, a.class_id)

    for field in ("unit_no", "lesson_type", "unit_lesson_no", "has_preview",
                  "preview_unit_no", "preview_half", "lesson_no", "class_time",
                  "content", "status"):
        value = getattr(body, field)
        if value is not None:
            setattr(a, field, value)
    if c.is_temp:
        for field in ("series", "level", "term"):
            value = getattr(body, field)
            if value is not None:
                setattr(a, field, value)
        if body.note is not None:
            a.note = body.note.strip()

    error = validate_assignment_metadata(a, c) or validate_unit_fields(
        c,
        a.unit_no,
        a.lesson_type,
        a.has_preview,
        a.preview_unit_no,
        a.preview_half,
        assignment=a,
    )
    if error:
        raise HTTPException(status_code=400, detail=error)
    if body.preview_answers is not None or body.preview_explanations is not None:
        if not a.has_preview:
            raise HTTPException(status_code=400, detail="该批次无预习，不能录入预习答案与解析")
        raw_answers = body.preview_answers if body.preview_answers is not None else parse_options(a.preview_answers)
        answers = [str(x).strip().upper() for x in raw_answers]
        if len(answers) != 5 or any(x not in ("A", "B", "C", "D") for x in answers):
            raise HTTPException(status_code=400, detail="预习答案须为恰好 5 个 A/B/C/D")
        raw_explanations = (
            body.preview_explanations
            if body.preview_explanations is not None
            else parse_options(a.preview_explanations)
        )
        if body.preview_explanations is None and not raw_explanations:
            raw_explanations = [""] * 5
        explanations = [str(x) for x in raw_explanations]
        if len(explanations) != 5:
            raise HTTPException(status_code=400, detail="预习解析须为恰好 5 条，无解析可留空")
        a.preview_answers = json.dumps(answers, ensure_ascii=False)
        a.preview_explanations = json.dumps(explanations, ensure_ascii=False)
    if not a.has_preview:
        a.preview_half = ""
        if a.preview_answers or a.preview_explanations:
            # 关掉预习：答题卡、解析与该批次所有学生的预习错题一并失效
            a.preview_answers = ""
            a.preview_explanations = ""
            subs = (
                await db.execute(
                    select(Submission).where(Submission.assignment_id == assignment_id)
                )
            ).scalars().all()
            for sub in subs:
                sub.preview_wrong = ""
    sync_unit_label(a)
    try:
        tracking_change = None
        if body.tracking_items is not None:
            tracking_change = await replace_tracking_items(db, a.id, body.tracking_items)
        await db.commit()
    except ValueError as exc:
        await db.rollback()
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception:
        await db.rollback()
        raise
    if tracking_change:
        logger.info(
            "tracking_config uid=%s assignment=%s updated=%s inserted=%s removed=%s",
            user.uid,
            a.id,
            tracking_change["updated"],
            tracking_change["inserted"],
            tracking_change["removed"],
        )
    return assignment_brief(a)


@router.delete("/{assignment_id}", status_code=204)
async def delete_assignment(
    assignment_id: str,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> None:
    a = await owned_assignment(db, assignment_id, user)
    assignment_id = a.id  # slug 入口归一化为主键，正文查询不受影响
    question_ids = select(Question.id).where(Question.assignment_id == assignment_id)
    tracking_item_ids = select(TrackingItem.id).where(TrackingItem.assignment_id == assignment_id)
    await db.execute(
        delete(TrackingCompletion).where(TrackingCompletion.assignment_id == assignment_id)
    )
    await db.execute(delete(TrackingMark).where(TrackingMark.item_id.in_(tracking_item_ids)))
    await db.execute(delete(TrackingItem).where(TrackingItem.assignment_id == assignment_id))
    await db.execute(delete(ErrorRecord).where(ErrorRecord.question_id.in_(question_ids)))
    await db.execute(delete(Submission).where(Submission.assignment_id == assignment_id))
    await db.execute(
        delete(FeedbackSnapshot).where(FeedbackSnapshot.assignment_id == assignment_id)
    )
    await db.execute(
        delete(BatchAnalysisReport).where(BatchAnalysisReport.assignment_id == assignment_id)
    )
    if a.series is not None:
        student_ids = select(Student.id).where(
            Student.class_id == a.class_id, Student.assignment_id == assignment_id
        )
        await db.execute(delete(ErrorRecord).where(ErrorRecord.student_id.in_(student_ids)))
        await db.execute(delete(Submission).where(Submission.student_id.in_(student_ids)))
        await db.execute(
            delete(FeedbackSnapshot).where(FeedbackSnapshot.student_id.in_(student_ids))
        )
        await db.execute(delete(AbilityReport).where(AbilityReport.student_id.in_(student_ids)))
    await db.execute(delete(Question).where(Question.assignment_id == assignment_id))
    if a.series is not None:
        await db.execute(
            delete(Student).where(
                Student.class_id == a.class_id, Student.assignment_id == assignment_id
            )
        )
    await db.delete(a)
    await db.commit()


class SectionRenameIn(BaseModel):
    from_: str = Field(alias="from")
    to: str


@router.patch("/{assignment_id}/sections")
async def rename_section(
    assignment_id: str,
    body: SectionRenameIn,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    """板块整组改名：板块名会进反馈输出标题，必须事务落库生效；section_order 联动换名。"""
    a = await owned_assignment(db, assignment_id, user)
    assignment_id = a.id  # slug 入口归一化为主键，正文查询不受影响
    src, dst = body.from_.strip(), body.to.strip()
    if not src or not dst:
        raise HTTPException(status_code=400, detail="板块名不能为空")
    if src == dst:
        raise HTTPException(status_code=400, detail="板块名未变化")
    result = await db.execute(
        update(Question)
        .where(Question.assignment_id == assignment_id, Question.section == src)
        .values(section=dst)
    )
    if result.rowcount == 0:
        raise HTTPException(status_code=404, detail=f"板块不存在：{src}")
    # 手动顺序里的旧名同步替换，保持板块排序不因改名错位
    try:
        order = json.loads(a.section_order) if a.section_order else []
    except ValueError:
        order = []
    if src in order:
        order = [dst if n == src else n for n in order]
        a.section_order = json.dumps(order, ensure_ascii=False)
    await db.commit()
    return {"from": src, "to": dst, "updated": result.rowcount}


class SectionOrderIn(BaseModel):
    order: list[str]


@router.put("/{assignment_id}/sections-order")
async def update_section_order(
    assignment_id: str,
    body: SectionOrderIn,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    """板块手动排序：order 必须与库内板块集合完全一致（多/缺均 400）。"""
    a = await owned_assignment(db, assignment_id, user)
    assignment_id = a.id  # slug 入口归一化为主键，正文查询不受影响
    current = set(
        (
            await db.execute(
                select(Question.section).where(Question.assignment_id == assignment_id).distinct()
            )
        ).scalars().all()
    )
    incoming = [n.strip() for n in body.order if n.strip()]
    if len(incoming) != len(set(incoming)):
        raise HTTPException(status_code=400, detail="板块顺序存在重复")
    if set(incoming) != current:
        raise HTTPException(
            status_code=400,
            detail=f"板块列表与题库不一致（题库共 {len(current)} 个板块）",
        )
    a.section_order = json.dumps(incoming, ensure_ascii=False)
    await db.commit()
    return {"order": incoming}


class QuestionIn(BaseModel):
    section: str
    seq: int | None = None  # 缺省时按板块内现有最大题号顺延
    mode: str = "verbatim"
    stem: str = ""
    options: list[str] = []  # 选项数组，入库时转 JSON 字符串
    standard_answer: str = ""
    explanation: str = ""
    score_weight: float = 5.0
    score_mode: str = "partial"


class QuestionsBatchIn(BaseModel):
    questions: list[QuestionIn]


@router.post("/{assignment_id}/questions", status_code=201)
async def create_questions(
    assignment_id: str,
    body: QuestionsBatchIn,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> list[dict]:
    """批量录题：人工验收后冻结入库（AI 解析结果也走这里落定）。"""
    a = await owned_assignment(db, assignment_id, user)
    assignment_id = a.id  # slug 入口归一化为主键，正文查询不受影响
    if not body.questions:
        raise HTTPException(status_code=400, detail="题目列表不能为空")
    for item in body.questions:
        if item.mode not in QUESTION_MODES:
            raise HTTPException(status_code=400, detail=f"未知题目模式：{item.mode}")
        if item.score_mode not in SCORE_MODES:
            raise HTTPException(status_code=400, detail=f"未知给分方式：{item.score_mode}")
        if not item.section.strip():
            raise HTTPException(status_code=400, detail="板块名不能为空")

    # 板块内现有最大题号，用于 seq 缺省顺延
    rows = (
        await db.execute(
            select(Question.section, func.max(Question.seq))
            .where(Question.assignment_id == assignment_id)
            .group_by(Question.section)
        )
    ).all()
    next_seq = {section: (max_seq or 0) + 1 for section, max_seq in rows}

    created = []
    for item in body.questions:
        section = item.section.strip()
        seq = item.seq if item.seq is not None else next_seq.get(section, 1)
        next_seq[section] = seq + 1
        q = Question(
            assignment_id=assignment_id,
            seq=seq,
            mode=item.mode,
            section=section,
            stem=item.stem,
            options=json.dumps(item.options, ensure_ascii=False),
            standard_answer=item.standard_answer,
            explanation=item.explanation,
            score_weight=item.score_weight,
            score_mode=item.score_mode,
        )
        db.add(q)
        created.append(q)
    await db.commit()
    return [question_brief(q) for q in created]


class QuestionPutIn(BaseModel):
    id: int | None = None  # 有 id = 更新（保批改引用）；无 id = 新增
    section: str
    seq: int | None = None  # 缺省时按请求内同板块最大题号顺延
    mode: str = "verbatim"
    stem: str = ""
    options: list[str] = []
    standard_answer: str = ""
    explanation: str = ""
    score_weight: float = 5.0
    score_mode: str = "partial"


class QuestionsPutIn(BaseModel):
    questions: list[QuestionPutIn]
    section_order: list[str] | None = None  # 整批编辑的板块顺序（编辑器内上下移的结果）


@router.put("/{assignment_id}/questions")
async def replace_questions(
    assignment_id: str,
    body: QuestionsPutIn,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    """整批编辑（diff 替换）：带 id 的行 UPDATE（id 不变，错题/提交/快照引用全保），
    无 id 的行 INSERT，库内有而请求没有的行 DELETE（级联删该题错题记录）。
    事务内一次落定；section_order 一并写入（板块卡上下移的编辑结果）。"""
    a = await owned_assignment(db, assignment_id, user)
    assignment_id = a.id  # slug 入口归一化为主键，正文查询不受影响
    if not body.questions:
        raise HTTPException(status_code=400, detail="题目列表不能为空")
    for item in body.questions:
        if item.mode not in QUESTION_MODES:
            raise HTTPException(status_code=400, detail=f"未知题目模式：{item.mode}")
        if item.score_mode not in SCORE_MODES:
            raise HTTPException(status_code=400, detail=f"未知给分方式：{item.score_mode}")
        if not item.section.strip():
            raise HTTPException(status_code=400, detail="板块名不能为空")
        if not item.standard_answer.strip():
            raise HTTPException(status_code=400, detail=f"题目缺少标准答案（seq={item.seq or '新'}）")

    existing = (
        await db.execute(select(Question).where(Question.assignment_id == assignment_id))
    ).scalars().all()
    by_id = {q.id: q for q in existing}
    keep_ids = {item.id for item in body.questions if item.id is not None}
    # 请求里的 id 必须属于本批次（防跨批次串改）
    foreign = [i for i in keep_ids if i not in by_id]
    if foreign:
        raise HTTPException(status_code=400, detail=f"题目不属于本批次：{foreign[:5]}")

    try:
        updated = inserted = 0
        # seq 缺省顺延：请求内同板块已出现的最大题号 +1
        next_seq: dict[str, int] = {}
        for item in body.questions:
            section = item.section.strip()
            base = next_seq.get(section, 0)
            if item.seq is not None:
                next_seq[section] = max(base, item.seq)
        for item in body.questions:
            section = item.section.strip()
            seq = item.seq if item.seq is not None else next_seq.get(section, 0) + 1
            next_seq[section] = max(next_seq.get(section, 0), seq)
            payload = dict(
                section=section,
                seq=seq,
                mode=item.mode,
                stem=item.stem,
                options=json.dumps(item.options, ensure_ascii=False),
                standard_answer=item.standard_answer,
                explanation=item.explanation,
                score_weight=item.score_weight,
                score_mode=item.score_mode,
            )
            if item.id is not None:
                q = by_id[item.id]
                for field, value in payload.items():
                    setattr(q, field, value)
                updated += 1
            else:
                db.add(Question(assignment_id=assignment_id, **payload))
                inserted += 1
        # 消失的题：级联删错题记录后删除
        removed_ids = [q.id for q in existing if q.id not in keep_ids]
        if removed_ids:
            await db.execute(delete(ErrorRecord).where(ErrorRecord.question_id.in_(removed_ids)))
            await db.execute(delete(Question).where(Question.id.in_(removed_ids)))
        # 板块顺序（编辑器上下移结果）
        if body.section_order is not None:
            a.section_order = json.dumps(
                [n.strip() for n in body.section_order if n.strip()], ensure_ascii=False
            )
        await db.commit()
    except Exception:
        await db.rollback()
        raise
    return {
        "updated": updated,
        "inserted": inserted,
        "removed": len(removed_ids),
        "total": len(body.questions),
    }


@router.delete("/{assignment_id}/questions", status_code=204)
async def clear_questions(
    assignment_id: str,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> None:
    """一键清空题库：题目 + 错题记录 + 提交记录 + 反馈快照全清，批次保留（回到刚建状态）。"""
    a = await owned_assignment(db, assignment_id, user)
    assignment_id = a.id  # slug 入口归一化为主键，正文查询不受影响
    question_ids = select(Question.id).where(Question.assignment_id == assignment_id)
    await db.execute(delete(ErrorRecord).where(ErrorRecord.question_id.in_(question_ids)))
    await db.execute(delete(Submission).where(Submission.assignment_id == assignment_id))
    await db.execute(delete(FeedbackSnapshot).where(FeedbackSnapshot.assignment_id == assignment_id))
    await db.execute(delete(Question).where(Question.assignment_id == assignment_id))
    a.section_order = ""  # 板块顺序随之失效
    await db.commit()


class GradingIn(BaseModel):
    status: str
    checked_question_ids: list[int] = []
    rating_override: str = ""
    notes: dict[int, str] = {}  # question_id → 该题定稿内容（manual 人工填充 / ai_expand 定稿）
    scores: dict[int, float] | None = None
    final_text: str = ""
    used_phrase_ids: list[int] = []  # 本次用到的话术（问候/评级/Issue），驱动 use_count 越用越聪明
    preview_wrong: list[int] = []  # 预习错题题号（1-5，不算分）


async def _save_grading(
    assignment_id: str,
    student_id: int,
    body: GradingIn,
    db: AsyncSession,
    user: User,
    commit: bool = True,
) -> dict:
    """批改落库：score/rating 由后端按 score_weight 复算（不信前端），
    error_records 先删后插，feedback_snapshots 存档 final_text。"""
    a = await owned_assignment(db, assignment_id, user)
    assignment_id = a.id  # slug 入口归一化为主键，正文查询不受影响
    s = await db.get(Student, student_id)
    if s is None:
        raise HTTPException(status_code=404, detail="学生不存在")
    if s.class_id != a.class_id:
        raise HTTPException(status_code=400, detail="学生不属于该批次的班级")
    expected_assignment_id = a.id if a.series is not None else None
    if s.assignment_id != expected_assignment_id:
        raise HTTPException(status_code=400, detail="学生不属于该批次")
    if not student_participates(s, a):
        raise HTTPException(status_code=400, detail="该学生无需参与本批次")
    if body.status not in SUBMISSION_STATUSES:
        raise HTTPException(status_code=400, detail="未知提交状态")

    # 复位分支：改回「待批改」= 清除该生该批次全部批改记录（登记错学生时用）
    # 错题记录 + 分数/等级 + 反馈快照一并删除，事务包裹；正常保存分支不受影响
    if body.status == "待批改":
        try:
            await db.execute(
                delete(ErrorRecord).where(
                    ErrorRecord.student_id == student_id,
                    ErrorRecord.question_id.in_(
                        select(Question.id).where(Question.assignment_id == assignment_id)
                    ),
                )
            )
            sub = (
                await db.execute(
                    select(Submission).where(
                        Submission.student_id == student_id,
                        Submission.assignment_id == assignment_id,
                    )
                )
            ).scalars().first()
            if sub is None:
                sub = Submission(student_id=student_id, assignment_id=assignment_id)
                db.add(sub)
            sub.status = "待批改"
            sub.graded_at = None
            sub.score = None
            sub.rating = ""
            sub.rating_override = ""
            sub.preview_wrong = ""
            await db.execute(
                delete(FeedbackSnapshot).where(
                    FeedbackSnapshot.student_id == student_id,
                    FeedbackSnapshot.assignment_id == assignment_id,
                )
            )
            if commit:
                await db.commit()
        except Exception:
            await db.rollback()
            raise
        return {"submission": submission_brief(sub), "error_question_ids": []}

    questions = (
        await db.execute(select(Question).where(Question.assignment_id == assignment_id))
    ).scalars().all()
    qmap = {q.id: q for q in questions}
    checked_ids = list(dict.fromkeys(body.checked_question_ids))  # 去重保序
    unknown = [qid for qid in checked_ids if qid not in qmap]
    if unknown:
        raise HTTPException(status_code=400, detail=f"题目不属于本批次：{unknown}")
    unknown_score_ids = [qid for qid in (body.scores or {}) if qid not in qmap]
    if unknown_score_ids:
        raise HTTPException(status_code=400, detail=f"题目不属于本批次：{unknown_score_ids}")

    old_error_rows = (
        await db.execute(
            select(ErrorRecord).where(
                ErrorRecord.student_id == student_id,
                ErrorRecord.question_id.in_(
                    select(Question.id).where(Question.assignment_id == assignment_id)
                ),
            )
        )
    ).scalars().all()
    previous_scores = {er.question_id: er.awarded_score for er in old_error_rows}
    awarded_scores = {
        qid: (
            body.scores.get(qid, 0.0)
            if body.scores is not None
            else previous_scores.get(qid, 0.0)
        )
        for qid in checked_ids
    }
    scores_to_validate = {**awarded_scores, **(body.scores or {})}
    for qid, awarded_score in scores_to_validate.items():
        if not 0 <= awarded_score <= qmap[qid].score_weight:
            raise HTTPException(status_code=400, detail=f"题目得分须在 0 到本题满分之间：{qid}")

    # 预习错题：纯登记不算分；题号限定 1-5，仅预习批次可提交
    preview_wrong = sorted(set(body.preview_wrong))
    if preview_wrong:
        if not a.has_preview:
            raise HTTPException(status_code=400, detail="该批次无预习，不能登记预习错题")
        if any(not isinstance(n, int) or n < 1 or n > 5 for n in preview_wrong):
            raise HTTPException(status_code=400, detail="预习错题题号须在 1-5 之间")

    # 后端复算：总分 100 按权重归一化，只扣错题未得部分
    if body.status in GRADED_STATUSES:
        total_weight = sum(q.score_weight for q in questions)
        deducted_weight = sum(
            qmap[qid].score_weight - awarded_scores[qid] for qid in checked_ids
        )
        score = (
            round(100 * (total_weight - deducted_weight) / total_weight, 2)
            if total_weight > 0
            else 100.0
        )
        rating = body.rating_override or rating_for(score, await get_thresholds(db))
        rating_override = body.rating_override
    else:
        score = None
        rating = ""
        rating_override = ""

    try:
        sub = (
            await db.execute(
                select(Submission).where(
                    Submission.student_id == student_id,
                    Submission.assignment_id == assignment_id,
                )
            )
        ).scalars().first()
        if sub is None:
            sub = Submission(student_id=student_id, assignment_id=assignment_id)
            db.add(sub)
        sub.status = body.status
        sub.graded_at = utcnow()
        sub.score = score
        sub.rating = rating
        sub.rating_override = rating_override
        sub.preview_wrong = json.dumps(preview_wrong)
        if body.status == "未交":
            await clear_main_manual_mark(db, assignment_id, student_id)

        # 错题记录：先删该学生该批次旧记录，再插新
        await db.execute(
            delete(ErrorRecord).where(
                ErrorRecord.student_id == student_id,
                ErrorRecord.question_id.in_(
                    select(Question.id).where(Question.assignment_id == assignment_id)
                ),
            )
        )
        for qid in checked_ids:
            db.add(
                ErrorRecord(
                    student_id=student_id,
                    question_id=qid,
                    awarded_score=awarded_scores[qid],
                    note=body.notes.get(qid, ""),
                )
            )

        if body.final_text:
            snap = (
                await db.execute(
                    select(FeedbackSnapshot).where(
                        FeedbackSnapshot.student_id == student_id,
                        FeedbackSnapshot.assignment_id == assignment_id,
                    )
                )
            ).scalars().first()
            if snap is None:
                snap = FeedbackSnapshot(student_id=student_id, assignment_id=assignment_id)
                db.add(snap)
            snap.final_text = body.final_text

        # 话术使用计数：同一学生同一批次重复保存不重复计（先按本次全量回滚旧计数再累加新计数）
        if body.used_phrase_ids:
            await db.execute(
                update(Phrase)
                .where(Phrase.id.in_(body.used_phrase_ids))
                .values(use_count=Phrase.use_count + 1)
            )

        if commit:
            await db.commit()
    except Exception:
        await db.rollback()
        raise

    if commit:
        fingerprint = hashlib.sha256(body.final_text.encode()).hexdigest()[:8]
        logger.info(
            "grading_save uid=%s assignment=%s student=%s status=%s errors=%s score=%s len=%s fp=%s",
            user.uid,
            assignment_id,
            student_id,
            body.status,
            len(checked_ids),
            sub.score,
            len(body.final_text),
            fingerprint,
        )
    return {
        "submission": submission_brief(sub),
        "error_question_ids": checked_ids,
    }


@router.put("/{assignment_id}/students/{student_id}/grading")
async def save_grading(
    assignment_id: str,
    student_id: int,
    body: GradingIn,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    return await _save_grading(assignment_id, student_id, body, db, user)


class GradingTransferIn(BaseModel):
    target_student_id: int
    grading: GradingIn


@router.post("/{assignment_id}/students/{source_student_id}/transfer")
async def transfer_grading(
    assignment_id: str,
    source_student_id: int,
    body: GradingTransferIn,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    a = await owned_assignment(db, assignment_id, user)
    source = await db.get(Student, source_student_id)
    target = await db.get(Student, body.target_student_id)
    if source is None or target is None:
        raise HTTPException(status_code=404, detail="学生不存在")
    expected_assignment_id = a.id if a.series is not None else None
    if any(
        s.class_id != a.class_id or s.assignment_id != expected_assignment_id
        for s in (source, target)
    ):
        raise HTTPException(status_code=400, detail="学生不属于该批次")

    grading = body.grading.model_copy(deep=True)
    if source.id == target.id:
        raise HTTPException(status_code=400, detail="原学生与目标学生不能相同")
    if grading.status not in SUBMISSION_STATUSES:
        raise HTTPException(status_code=400, detail="未知提交状态")
    if grading.status == "待批改":
        raise HTTPException(status_code=400, detail="待批改内容无需迁移")

    target_sub = (
        await db.execute(
            select(Submission).where(
                Submission.student_id == target.id,
                Submission.assignment_id == a.id,
            )
        )
    ).scalars().first()
    target_errors = (
        await db.execute(
            select(func.count(ErrorRecord.id))
            .join(Question, ErrorRecord.question_id == Question.id)
            .where(ErrorRecord.student_id == target.id, Question.assignment_id == a.id)
        )
    ).scalar_one()
    target_snapshots = (
        await db.execute(
            select(func.count(FeedbackSnapshot.id)).where(
                FeedbackSnapshot.student_id == target.id,
                FeedbackSnapshot.assignment_id == a.id,
            )
        )
    ).scalar_one()
    if (
        target_errors
        or target_snapshots
        or (
            target_sub
            and (
                target_sub.status != "待批改"
                or target_sub.score is not None
                or target_sub.rating
                or target_sub.rating_override
                or target_sub.preview_wrong not in ("", "[]")
            )
        )
    ):
        raise HTTPException(status_code=409, detail="目标学生已有批改内容，不能覆盖")

    grading.used_phrase_ids = []
    if grading.final_text:
        c = await db.get(Class, a.class_id)
        first_line, separator, rest = grading.final_text.partition("\n")
        if first_line.strip() == feedback_title(source.name, a, c):
            grading.final_text = f"{feedback_title(target.name, a, c)}{separator}{rest}"

    try:
        target_result = await _save_grading(a.id, target.id, grading, db, user, commit=False)
        source_result = await _save_grading(
            a.id,
            source.id,
            GradingIn(status="待批改"),
            db,
            user,
            commit=False,
        )
        await db.commit()
    except Exception:
        await db.rollback()
        raise

    fingerprint = hashlib.sha256(grading.final_text.encode()).hexdigest()[:8]
    logger.info(
        "grading_transfer uid=%s assignment=%s source=%s target=%s errors=%s status=%s fp=%s",
        user.uid,
        a.id,
        source.id,
        target.id,
        len(target_result["error_question_ids"]),
        grading.status,
        fingerprint,
    )
    return {
        "source": {"student_id": source.id, **source_result},
        "target": {
            "student_id": target.id,
            **target_result,
            "final_text_length": len(grading.final_text),
            "final_text_fingerprint": fingerprint,
        },
    }
