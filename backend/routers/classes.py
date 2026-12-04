import logging

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from access import owned_class
from codes import default_cohort, issue_code, validate_cohort
from slug_ids import unique_slug
from auth.dependencies import get_current_user
from auth.models import User
from database import get_db
from enrollment import default_first_lesson_no
from feedback import (
    SERIES_DEFAULT_LESSON_TYPE,
    sync_unit_label,
    validate_assignment_metadata,
    validate_unit_fields,
)
from models import Assignment, Class, ErrorRecord, Question, Student, Submission
from rating import average_gpa, gpa_for_rating
from tracking import create_tracking_items
from serializers import (
    GRADED_STATUSES,
    PROCESSED_STATUSES,
    assignment_brief,
    assignment_roster_stats,
    assignment_status,
    assignment_student_condition,
    class_brief,
    student_brief,
    student_participates,
)

router = APIRouter(prefix="/api/classes", tags=["classes"])


class StudentCreate(BaseModel):
    name: str
    note: str = ""
    first_lesson_no: int | None = None


class StudentsBatchIn(BaseModel):
    names: list[str]  # 前端负责按行 split，这里收数组
    # 重名处理：默认跳过（防重复粘贴名单）；前端弹窗让用户决定后传 true 照常录入（SID 区分）
    allow_duplicates: bool = False
    first_lesson_no: int | None = None


class ClassCreate(BaseModel):
    name: str
    series: str  # WW / NG
    level: int
    term: str  # A / B
    schedule: str = ""
    cohort: str = ""  # 届别（如 202603=2026秋）；空 = 按当前时间自动推导


class ClassPatch(BaseModel):
    name: str | None = None
    series: str | None = None
    level: int | None = None
    term: str | None = None
    schedule: str | None = None
    # 届别可改：只影响今后新发的编码前缀，已发码终身不变（身份证逻辑）
    cohort: str | None = None


def _validate_class_fields(series: str, term: str) -> str | None:
    if series not in ("WW", "NG"):
        return "班级系列仅支持 WW（厚少）/ NG（厚中）"
    if term not in ("A", "B"):
        return "册别仅支持 A（上册）/ B（下册）"
    return None


class AssignmentCreate(BaseModel):
    unit_no: int
    lesson_type: str | None = None  # 缺省按有效系列预填：WW→L，NG→Day
    unit_lesson_no: int = 1
    has_preview: bool = False
    preview_unit_no: int | None = None
    preview_half: str = ""
    lesson_no: int | None = None
    class_time: str = ""
    content: str = ""
    status: str = "未开始"
    series: str | None = None
    level: int | None = None
    term: str | None = None
    note: str = Field(default="", max_length=128)
    tracking_items: list[str] = []


async def _class_stats(db: AsyncSession, class_id: int) -> dict:
    """当前在读人数、实际参与待办与上批有效成绩。"""
    student_count = (
        await db.execute(
            select(func.count(Student.id)).where(
                Student.class_id == class_id, Student.last_lesson_no.is_(None)
            )
        )
    ).scalar_one()
    transferred_count = (
        await db.execute(
            select(func.count(Student.id)).where(
                Student.class_id == class_id, Student.last_lesson_no.is_not(None)
            )
        )
    ).scalar_one()
    assignments = (
        await db.execute(
            select(Assignment)
            .where(Assignment.class_id == class_id)
            .order_by(Assignment.lesson_no.desc())
        )
    ).scalars().all()

    pending_count = 0
    last_avg = None
    last_avg_gpa = None
    for assignment in assignments:
        total, by_status = await assignment_roster_stats(db, assignment)
        pending_count += by_status.get("待批改", 0) + total - sum(by_status.values())
        if last_avg is not None:
            continue
        submissions = (
            await db.execute(
                select(Submission)
                .join(Student, Submission.student_id == Student.id)
                .where(
                    Submission.assignment_id == assignment.id,
                    Student.class_id == class_id,
                    assignment_student_condition(assignment),
                    Submission.status.in_(GRADED_STATUSES),
                    Submission.score.is_not(None),
                )
            )
        ).scalars().all()
        if submissions:
            last_avg = round(sum(float(s.score) for s in submissions) / len(submissions), 2)
            last_avg_gpa = average_gpa(submissions)

    return {
        "student_count": student_count,
        "transferred_count": transferred_count,
        "pending_count": pending_count,
        "last_avg_score": last_avg,
        "last_avg_gpa": last_avg_gpa,
    }


@router.get("")
async def list_classes(
    db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)
) -> list[dict]:
    classes = (
        await db.execute(
            select(Class)
            .where(Class.owner_uid == user.uid, Class.is_temp.is_(False))
            .order_by(Class.id)
        )
    ).scalars().all()
    result = []
    for c in classes:
        result.append({**class_brief(c), **await _class_stats(db, c.id)})
    return result


@router.get("/{class_id}")
async def get_class(
    class_id: int,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    c = await owned_class(db, class_id, user)

    students = (
        await db.execute(select(Student).where(Student.class_id == class_id).order_by(Student.id))
    ).scalars().all()

    assignments = (
        await db.execute(
            select(Assignment)
            .where(Assignment.class_id == class_id)
            .order_by(Assignment.lesson_no.desc())
        )
    ).scalars().all()

    assignment_items = []
    for a in assignments:
        question_count = (
            await db.execute(
                select(func.count(Question.id)).where(Question.assignment_id == a.id)
            )
        ).scalar_one()
        total_students, by_status = await assignment_roster_stats(db, a)
        unrecorded = total_students - sum(by_status.values())
        assignment_items.append(
            {
                **assignment_brief(a),
                "status": await assignment_status(db, a),
                "question_count": question_count,
                "total_students": total_students,
                "graded_count": sum(by_status.get(s, 0) for s in PROCESSED_STATUSES),
                "pending_count": by_status.get("待批改", 0) + unrecorded,
            }
        )

    return {
        **class_brief(c),
        **await _class_stats(db, class_id),
        "students": [student_brief(s) for s in students],
        "assignments": assignment_items,
    }


@router.post("", status_code=201)
async def create_class(
    body: ClassCreate, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)
) -> dict:
    name = body.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="班级名不能为空")
    error = _validate_class_fields(body.series, body.term)
    if error:
        raise HTTPException(status_code=400, detail=error)
    # 同名校验按 owner 维度（多租户下两位老师可各有一个 WW5A）
    exists = (
        await db.execute(
            select(func.count(Class.id)).where(Class.name == name, Class.owner_uid == user.uid)
        )
    ).scalar_one()
    if exists:
        raise HTTPException(status_code=400, detail=f"班级名已存在：{name}")
    cohort = body.cohort.strip() or default_cohort()
    if not validate_cohort(cohort):
        raise HTTPException(status_code=400, detail="届别格式应为「年+学期」，如 202603（01春/02夏/03秋/04冬）")
    c = Class(
        name=name,
        series=body.series,
        level=body.level,
        term=body.term,
        schedule=body.schedule.strip(),
        cohort=cohort,
        owner_uid=user.uid,
    )
    db.add(c)
    await db.commit()
    return class_brief(c)


@router.patch("/{class_id}")
async def update_class(
    class_id: int,
    body: ClassPatch,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    c = await owned_class(db, class_id, user)
    series = body.series if body.series is not None else c.series
    term = body.term if body.term is not None else c.term
    error = _validate_class_fields(series, term)
    if error:
        raise HTTPException(status_code=400, detail=error)
    if body.name is not None:
        name = body.name.strip()
        if not name:
            raise HTTPException(status_code=400, detail="班级名不能为空")
        dup = (
            await db.execute(
                select(func.count(Class.id)).where(
                    Class.name == name,
                    Class.owner_uid == user.uid,
                    Class.id != class_id,
                )
            )
        ).scalar_one()
        if dup:
            raise HTTPException(status_code=400, detail=f"班级名已存在：{name}")
        c.name = name
    c.series = series
    c.term = term
    if body.level is not None:
        c.level = body.level
    if body.schedule is not None:
        c.schedule = body.schedule.strip()
    if body.cohort is not None:
        cohort = body.cohort.strip()
        if not validate_cohort(cohort):
            raise HTTPException(status_code=400, detail="届别格式应为「年+学期」，如 202603（01春/02夏/03秋/04冬）")
        c.cohort = cohort  # 只影响今后发码前缀；已发码终身不变
    await db.commit()
    return class_brief(c)


@router.delete("/{class_id}", status_code=204)
async def delete_class(
    class_id: int, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)
) -> None:
    """拒绝非空班级：名下还有学生或批次时不删，返回中文提示。"""
    c = await owned_class(db, class_id, user)
    if c.is_temp:
        raise HTTPException(status_code=400, detail="临时批改工作区不能删除")
    student_count = (
        await db.execute(select(func.count(Student.id)).where(Student.class_id == class_id))
    ).scalar_one()
    assignment_count = (
        await db.execute(select(func.count(Assignment.id)).where(Assignment.class_id == class_id))
    ).scalar_one()
    if student_count or assignment_count:
        raise HTTPException(
            status_code=400,
            detail=f"班级下还有 {student_count} 名学生、{assignment_count} 个批次，请先清理后再删除",
        )
    await db.delete(c)
    await db.commit()


async def _import_students(
    db: AsyncSession,
    c: Class,
    names: list[str],
    allow_duplicates: bool,
    assignment: Assignment | None = None,
    first_lesson_no: int | None = None,
) -> dict:
    assignment_id = assignment.id if assignment is not None else None
    scope = Student.assignment_id == assignment_id if assignment is not None else Student.assignment_id.is_(None)
    if first_lesson_no is not None and first_lesson_no < 1:
        raise HTTPException(status_code=400, detail="首次参与课次须为正整数")
    effective_first = first_lesson_no
    if assignment is None:
        effective_first = effective_first or await default_first_lesson_no(db, c)
    existing = set(
        (
            await db.execute(
                select(Student.name).where(Student.class_id == c.id, scope)
            )
        ).scalars().all()
    )
    added = []
    skipped = []
    seen = set()
    try:
        for raw in names:
            name = raw.strip()
            if not name:
                continue
            if not allow_duplicates and (name in seen or name in existing):
                skipped.append(name)
                continue
            seen.add(name)
            s = Student(
                name=name,
                class_id=c.id,
                assignment_id=assignment_id,
                first_lesson_no=effective_first or 1,
                code=await issue_code(db, "S", c, assignment),
            )
            db.add(s)
            added.append(s)
        await db.flush()
        await db.commit()
    except Exception:
        await db.rollback()
        raise
    exempt_count = 0
    if assignment is None and effective_first:
        exempt_count = (
            await db.execute(
                select(func.count(Assignment.id)).where(
                    Assignment.class_id == c.id,
                    Assignment.lesson_no < effective_first,
                )
            )
        ).scalar_one()
    logging.getLogger("autograde.business").info(
        "students_import uid=%s class=%s assignment=%s added=%s skipped=%s first=%s exempt=%s",
        c.owner_uid,
        c.id,
        assignment_id,
        len(added),
        len(skipped),
        effective_first,
        exempt_count,
    )
    return {
        "added": len(added),
        "skipped": skipped,
        "students": [student_brief(s) for s in added],
        "first_lesson_no": effective_first,
        "exempt_count": exempt_count,
    }


@router.post("/{class_id}/students/batch", status_code=201)
async def import_students(
    class_id: int,
    body: StudentsBatchIn,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    """正式名单导入：重名规则不变，以首次参与课次隔离转入前历史。"""
    c = await owned_class(db, class_id, user)
    if c.is_temp:
        raise HTTPException(status_code=400, detail="临时学生请按批次导入")
    return await _import_students(
        db, c, body.names, body.allow_duplicates, first_lesson_no=body.first_lesson_no
    )


@router.post("/{class_id}/students", status_code=201)
async def create_student(
    class_id: int,
    body: StudentCreate,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    c = await owned_class(db, class_id, user)
    if c.is_temp:
        raise HTTPException(status_code=400, detail="临时学生请按批次导入")
    name = body.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="学生姓名不能为空")
    if body.first_lesson_no is not None and body.first_lesson_no < 1:
        raise HTTPException(status_code=400, detail="首次参与课次须为正整数")
    first = body.first_lesson_no or await default_first_lesson_no(db, c)
    s = Student(
        name=name,
        class_id=class_id,
        note=body.note,
        first_lesson_no=first,
        code=await issue_code(db, "S", c),
    )
    db.add(s)
    try:
        await db.flush()
        await db.commit()
    except Exception:
        await db.rollback()
        raise
    logging.getLogger("autograde.business").info(
        "student_create uid=%s class=%s student=%s first=%s",
        user.uid,
        c.id,
        s.id,
        first,
    )
    return student_brief(s)


@router.post("/{class_id}/assignments", status_code=201)
async def create_assignment(
    class_id: int,
    body: AssignmentCreate,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    c = await owned_class(db, class_id, user)
    if not c.is_temp and body.lesson_no is None:
        raise HTTPException(status_code=422, detail="正式批次必须填写课次")
    series = body.series if c.is_temp else c.series
    lesson_type = body.lesson_type or SERIES_DEFAULT_LESSON_TYPE.get(series, "L")
    a = Assignment(
        class_id=class_id,
        series=body.series if c.is_temp else None,
        level=body.level if c.is_temp else None,
        term=body.term if c.is_temp else None,
        note=body.note.strip() if c.is_temp else "",
        unit_no=body.unit_no,
        lesson_type=lesson_type,
        unit_lesson_no=body.unit_lesson_no,
        has_preview=body.has_preview,
        preview_unit_no=body.preview_unit_no,
        preview_half=body.preview_half if body.has_preview else "",
        lesson_no=0 if c.is_temp else body.lesson_no,
        class_time="" if c.is_temp else body.class_time,
        content=body.content,
        status=body.status,
    )
    error = validate_assignment_metadata(a, c) or validate_unit_fields(
        c,
        body.unit_no,
        lesson_type,
        body.has_preview,
        body.preview_unit_no,
        body.preview_half,
        assignment=a,
    )
    if error:
        raise HTTPException(status_code=400, detail=error)
    a.slug = await unique_slug(db)
    a.code = await issue_code(db, "A", c, a)
    sync_unit_label(a)
    try:
        db.add(a)
        await db.flush()
        create_tracking_items(db, a.id, body.tracking_items)
        await db.commit()
    except ValueError as exc:
        await db.rollback()
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception:
        await db.rollback()
        raise
    return assignment_brief(a)


@router.get("/{class_id}/leaderboard")
async def class_leaderboard(
    class_id: int, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)
) -> dict:
    """排行榜成绩矩阵：全班学生 × 全部批次的提交状态与分数。
    排名口径（实时/历次、含提交率/纯分数）全在前端算，后端只供数据。"""
    c = await owned_class(db, class_id, user)
    if c.is_temp:
        raise HTTPException(status_code=400, detail="临时批改工作区不支持排行榜")

    students = (
        await db.execute(select(Student).where(Student.class_id == class_id).order_by(Student.id))
    ).scalars().all()
    assignments = (
        await db.execute(
            select(Assignment).where(Assignment.class_id == class_id).order_by(Assignment.lesson_no.asc())
        )
    ).scalars().all()

    sub_rows = (
        await db.execute(
            select(
                Submission.student_id,
                Submission.assignment_id,
                Submission.status,
                Submission.score,
                Submission.rating,
                Submission.rating_override,
                Submission.created_at,
            )
            .join(Assignment, Submission.assignment_id == Assignment.id)
            .where(Assignment.class_id == class_id)
        )
    ).all()
    cells: dict[int, dict[int, dict]] = {}
    for sid, aid, status, score, rating, override, created in sub_rows:
        cells.setdefault(sid, {})[aid] = {
            "status": status,
            "score": score,
            "rating": override or rating,
            "gpa": gpa_for_rating(override or rating) if score is not None else None,
            "graded_at": created.isoformat() if created else None,
        }

    batches = []
    for assignment in assignments:
        participants = [s for s in students if student_participates(s, assignment)]
        processed = sum(
            (cells.get(s.id, {}).get(assignment.id, {}).get("status") in PROCESSED_STATUSES)
            for s in participants
        )
        batches.append({
            "assignment_id": assignment.id,
            "unit_label": assignment.unit_label,
            "lesson_no": assignment.lesson_no,
            "pending": len(participants) - processed,
            "total_students": len(participants),
        })
    return {
        "batches": batches,
        "students": [
            {
                "student_id": s.id,
                "name": s.name,
                "first_lesson_no": s.first_lesson_no,
                "last_lesson_no": s.last_lesson_no,
                "is_transferred": s.last_lesson_no is not None,
                "cells": {
                    aid: cell
                    for aid, cell in cells.get(s.id, {}).items()
                    if student_participates(s, next(a for a in assignments if a.id == aid))
                },
            }
            for s in students
        ],
    }


@router.get("/{class_id}/stats")
async def class_stats(
    class_id: int, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)
) -> dict:
    """班级统计页数据源。口径：平均分只算有分数的提交（已批改/缺作业）；未交/待批改不进平均。"""
    c = await owned_class(db, class_id, user)
    if c.is_temp:
        raise HTTPException(status_code=400, detail="临时批改工作区不支持班级统计")

    assignments = (
        await db.execute(
            select(Assignment)
            .where(Assignment.class_id == class_id)
            .order_by(Assignment.lesson_no.asc())
        )
    ).scalars().all()

    items = []
    for a in assignments:
        total_students, by_status = await assignment_roster_stats(db, a)
        graded_submissions = (
            await db.execute(
                select(Submission)
                .join(Student, Submission.student_id == Student.id)
                .where(
                    Submission.assignment_id == a.id,
                    Student.class_id == class_id,
                    assignment_student_condition(a),
                    Submission.status.in_(GRADED_STATUSES),
                    Submission.score.is_not(None),
                )
            )
        ).scalars().all()
        scores = [float(submission.score) for submission in graded_submissions]
        items.append(
            {
                "assignment_id": a.id,
                "unit_label": a.unit_label,
                "lesson_no": a.lesson_no,
                "class_time": a.class_time,
                "avg_score": round(sum(scores) / len(scores), 2) if scores else None,
                "avg_gpa": average_gpa(graded_submissions),
                "submitted": sum(by_status.get(s, 0) for s in GRADED_STATUSES),
                "absent": by_status.get("未交", 0),
                "pending": by_status.get("待批改", 0) + total_students - sum(by_status.values()),
                "total_students": total_students,
            }
        )

    # 每题错误排行（全班，按次数降序；带板块与题号）
    top_rows = (
        await db.execute(
            select(Question.id, Question.section, Question.seq, func.count(ErrorRecord.id))
            .join(ErrorRecord, ErrorRecord.question_id == Question.id)
            .join(Assignment, Question.assignment_id == Assignment.id)
            .where(Assignment.class_id == class_id)
            .group_by(Question.id)
            .order_by(func.count(ErrorRecord.id).desc())
            .limit(20)
        )
    ).all()

    return {
        "class": class_brief(c),
        "assignments": items,
        "top_errors": [
            {"question_id": qid, "section": sec, "seq": seq, "count": n}
            for qid, sec, seq, n in top_rows
        ],
    }
