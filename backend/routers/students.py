"""学生写接口：资料 / 参与区间 / 删除；个人统计只读接口。"""

import logging

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from access import owned_student
from auth.dependencies import get_current_user
from auth.models import User
from database import get_db
from enrollment import ParticipationConflict, apply_participation, preview_participation
from models import (
    AbilityReport,
    Assignment,
    Class,
    ErrorRecord,
    FeedbackSnapshot,
    Question,
    Student,
    Submission,
    TrackingCompletion,
    TrackingMark,
)
from rating import gpa_for_submission
from serializers import student_brief, student_participates

router = APIRouter(prefix="/api/students", tags=["students"])
logger = logging.getLogger("autograde.business")


class StudentPatch(BaseModel):
    name: str | None = None
    note: str | None = None


class ParticipationIn(BaseModel):
    first_lesson_no: int
    last_lesson_no: int | None = None


def _validate_participation(body: ParticipationIn) -> None:
    if body.first_lesson_no < 1:
        raise HTTPException(status_code=400, detail="首次参与课次须为正整数")
    if body.last_lesson_no is not None and body.last_lesson_no < 1:
        raise HTTPException(status_code=400, detail="最后参与课次须为正整数")
    if body.last_lesson_no is not None and body.last_lesson_no < body.first_lesson_no:
        raise HTTPException(status_code=400, detail="最后参与课次不能早于首次参与课次")


@router.patch("/{student_id}")
async def update_student(
    student_id: int,
    body: StudentPatch,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    s = await owned_student(db, student_id, user)
    if body.name is not None:
        name = body.name.strip()
        if not name:
            raise HTTPException(status_code=400, detail="学生姓名不能为空")
        s.name = name
    if body.note is not None:
        s.note = body.note
    await db.commit()
    return student_brief(s)


@router.delete("/{student_id}", status_code=204)
async def delete_student(
    student_id: int, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)
) -> None:
    s = await owned_student(db, student_id, user)
    await db.execute(delete(TrackingCompletion).where(TrackingCompletion.student_id == student_id))
    await db.execute(delete(TrackingMark).where(TrackingMark.student_id == student_id))
    await db.execute(delete(ErrorRecord).where(ErrorRecord.student_id == student_id))
    await db.execute(delete(Submission).where(Submission.student_id == student_id))
    await db.execute(delete(FeedbackSnapshot).where(FeedbackSnapshot.student_id == student_id))
    await db.execute(delete(AbilityReport).where(AbilityReport.student_id == student_id))
    await db.delete(s)
    await db.commit()


async def _owned_formal_student(db: AsyncSession, student_id: int, user: User) -> Student:
    student = await owned_student(db, student_id, user)
    class_ = await db.get(Class, student.class_id)
    if class_.is_temp or student.assignment_id is not None:
        raise HTTPException(status_code=400, detail="临时学生无需设置参与区间")
    return student


@router.post("/{student_id}/participation/preview")
async def preview_student_participation(
    student_id: int,
    body: ParticipationIn,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    _validate_participation(body)
    student = await _owned_formal_student(db, student_id, user)
    result = await preview_participation(
        db, student, body.first_lesson_no, body.last_lesson_no
    )
    logger.info(
        "student_participation_preview uid=%s class=%s student=%s first=%s last=%s exempt=%s restored=%s conflicts=%s default_feedback=%s",
        user.uid,
        student.class_id,
        student.id,
        body.first_lesson_no,
        body.last_lesson_no,
        len(result["exempt_assignments"]),
        len(result["restore_assignments"]),
        len(result["conflicts"]),
        result["cleared_feedback"],
    )
    return result


@router.put("/{student_id}/participation")
async def update_student_participation(
    student_id: int,
    body: ParticipationIn,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
) -> dict:
    _validate_participation(body)
    student = await _owned_formal_student(db, student_id, user)
    try:
        result = await apply_participation(
            db, student, body.first_lesson_no, body.last_lesson_no
        )
        await db.commit()
    except ParticipationConflict as error:
        uid, class_id, student_pk = user.uid, student.class_id, student.id
        await db.rollback()
        conflicts = error.preview["conflicts"]
        logger.info(
            "student_participation_conflict uid=%s class=%s student=%s first=%s last=%s conflicts=%s",
            uid,
            class_id,
            student_pk,
            body.first_lesson_no,
            body.last_lesson_no,
            [{"assignment": item["id"], "reasons": item["reasons"]} for item in conflicts],
        )
        raise HTTPException(
            status_code=409,
            detail=f"有 {len(conflicts)} 个课次存在真实数据，请检查冲突后调整参与区间",
        ) from error
    except Exception:
        await db.rollback()
        raise
    logger.info(
        "student_participation uid=%s class=%s student=%s first=%s last=%s exempt=%s restored=%s confirmations=%s default_feedback=%s",
        user.uid,
        student.class_id,
        student.id,
        result["first_lesson_no"],
        result["last_lesson_no"],
        result["marked_exempt"],
        result["restored_pending"],
        result["cleared_confirmations"],
        result["cleared_feedback"],
    )
    return result


@router.get("/{student_id}/stats")
async def student_stats(
    student_id: int, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)
) -> dict:
    """学生详情只列实际参与记录；免批不进入历史、作业次数与趋势。"""
    s = await owned_student(db, student_id, user)
    rows = (
        await db.execute(
            select(Assignment, Submission)
            .join(Submission, Submission.assignment_id == Assignment.id)
            .where(Submission.student_id == student_id, Submission.status != "免批")
            .order_by(Assignment.lesson_no.asc())
        )
    ).all()
    rows = [(a, sub) for a, sub in rows if student_participates(s, a)]

    err_counts = dict(
        (
            await db.execute(
                select(Question.assignment_id, func.count(ErrorRecord.id))
                .join(ErrorRecord, ErrorRecord.question_id == Question.id)
                .where(ErrorRecord.student_id == student_id)
                .group_by(Question.assignment_id)
            )
        ).all()
    )

    history = [
        {
            "assignment_id": a.id,
            "assignment_slug": a.slug,
            "unit_label": a.unit_label,
            "lesson_no": a.lesson_no,
            "class_time": a.class_time,
            "status": sub.status,
            "score": sub.score,
            "rating": sub.rating_override or sub.rating,
            "gpa": gpa_for_submission(sub),
            "error_count": err_counts.get(a.id, 0),
        }
        for a, sub in rows
    ]

    weak = (
        await db.execute(
            select(Question.section, func.count(ErrorRecord.id))
            .join(ErrorRecord, ErrorRecord.question_id == Question.id)
            .where(ErrorRecord.student_id == student_id)
            .group_by(Question.section)
            .order_by(func.count(ErrorRecord.id).desc())
        )
    ).all()

    return {
        "student": student_brief(s),
        "history": history,
        "weak_sections": [{"section": sec, "count": n} for sec, n in weak],
    }
