from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from models import (
    Assignment,
    Class,
    ErrorRecord,
    FeedbackSnapshot,
    Question,
    Student,
    Submission,
    TrackingCompletion,
    TrackingItem,
    TrackingMark,
)
from serializers import (
    GRADED_STATUSES,
    assignment_status,
    assignment_student_condition,
    student_participates,
)

TZ = ZoneInfo("Asia/Shanghai")
EXEMPT_STATUS = "免批"


class ParticipationConflict(Exception):
    def __init__(self, preview: dict):
        super().__init__("参与区间存在真实数据冲突")
        self.preview = preview


def _historical_graded_at(assignment: Assignment) -> datetime:
    raw = (assignment.class_time or "").strip()
    parsed = None
    for fmt in ("%Y-%m-%d %H:%M", "%Y-%m-%dT%H:%M"):
        try:
            parsed = datetime.strptime(raw, fmt)
            break
        except ValueError:
            continue
    if parsed is not None:
        return parsed.replace(tzinfo=TZ).astimezone(timezone.utc)
    created_at = assignment.created_at
    if created_at.tzinfo is not None:
        return created_at.astimezone(timezone.utc)
    return created_at


def _assignment_brief(assignment: Assignment) -> dict:
    return {
        "id": assignment.id,
        "unit_label": assignment.unit_label,
        "lesson_no": assignment.lesson_no,
        "class_time": assignment.class_time,
    }


async def default_first_lesson_no(db: AsyncSession, class_: Class) -> int:
    assignments = (
        await db.execute(
            select(Assignment)
            .where(Assignment.class_id == class_.id)
            .order_by(Assignment.lesson_no, Assignment.id)
        )
    ).scalars().all()
    for assignment in assignments:
        participant_count = (
            await db.execute(
                select(func.count(Student.id)).where(
                    Student.class_id == class_.id,
                    Student.last_lesson_no.is_(None),
                    assignment_student_condition(assignment),
                )
            )
        ).scalar_one()
        if participant_count and await assignment_status(db, assignment) != "已完成":
            return assignment.lesson_no
    return max((assignment.lesson_no for assignment in assignments), default=0) + 1


async def preview_participation(
    db: AsyncSession,
    student: Student,
    first_lesson_no: int,
    last_lesson_no: int | None,
) -> dict:
    assignments = (
        await db.execute(
            select(Assignment)
            .where(Assignment.class_id == student.class_id)
            .order_by(Assignment.lesson_no, Assignment.id)
        )
    ).scalars().all()
    assignment_ids = [assignment.id for assignment in assignments]
    submissions = (
        (
            await db.execute(
                select(Submission).where(
                    Submission.student_id == student.id,
                    Submission.assignment_id.in_(assignment_ids),
                )
            )
        ).scalars().all()
        if assignment_ids
        else []
    )
    submission_map = {submission.assignment_id: submission for submission in submissions}

    error_assignment_ids = set(
        (
            await db.execute(
                select(Question.assignment_id)
                .join(ErrorRecord, ErrorRecord.question_id == Question.id)
                .where(
                    ErrorRecord.student_id == student.id,
                    Question.assignment_id.in_(assignment_ids),
                )
            )
        ).scalars().all()
        if assignment_ids
        else []
    )
    snapshot_assignment_ids = set(
        (
            await db.execute(
                select(FeedbackSnapshot.assignment_id).where(
                    FeedbackSnapshot.student_id == student.id,
                    FeedbackSnapshot.assignment_id.in_(assignment_ids),
                )
            )
        ).scalars().all()
        if assignment_ids
        else []
    )
    marked_assignment_ids = set(
        (
            await db.execute(
                select(TrackingItem.assignment_id)
                .join(TrackingMark, TrackingMark.item_id == TrackingItem.id)
                .where(
                    TrackingMark.student_id == student.id,
                    TrackingItem.assignment_id.in_(assignment_ids),
                )
            )
        ).scalars().all()
        if assignment_ids
        else []
    )
    completion_assignment_ids = set(
        (
            await db.execute(
                select(TrackingCompletion.assignment_id).where(
                    TrackingCompletion.student_id == student.id,
                    TrackingCompletion.assignment_id.in_(assignment_ids),
                )
            )
        ).scalars().all()
        if assignment_ids
        else []
    )

    exempt = []
    restore = []
    conflicts = []
    marked_exempt = 0
    restored_pending = 0
    cleared_confirmations = 0
    cleared_feedback = 0
    for assignment in assignments:
        submission = submission_map.get(assignment.id)
        participates = student_participates(
            student, assignment, (first_lesson_no, last_lesson_no)
        )
        if participates:
            if submission and submission.status == EXEMPT_STATUS:
                restore.append({
                    **_assignment_brief(assignment),
                    "current_status": submission.status,
                })
                restored_pending += 1
            continue

        reasons = []
        if submission and (
            submission.status in GRADED_STATUSES
            or submission.score is not None
            or submission.status not in ("待批改", "未交", EXEMPT_STATUS)
        ):
            reasons.append("已有成绩")
        if assignment.id in error_assignment_ids:
            reasons.append("已有错题")
        default_feedback = bool(
            submission
            and submission.status in ("未交", EXEMPT_STATUS)
            and assignment.id in snapshot_assignment_ids
        )
        if assignment.id in snapshot_assignment_ids and not default_feedback:
            reasons.append("已有反馈")
        if assignment.id in marked_assignment_ids:
            reasons.append("已有提交登记")
        item = {
            **_assignment_brief(assignment),
            "current_status": submission.status if submission else None,
        }
        if reasons:
            conflicts.append({**item, "reasons": reasons})
            continue

        converts = submission is not None and submission.status != EXEMPT_STATUS
        clears_confirmation = assignment.id in completion_assignment_ids
        exempt.append({
            **item,
            "action": "convert" if converts else "derived",
            "clears_confirmation": clears_confirmation,
            "clears_feedback": default_feedback,
        })
        if converts:
            marked_exempt += 1
        if clears_confirmation:
            cleared_confirmations += 1
        if default_feedback:
            cleared_feedback += 1

    return {
        "student_id": student.id,
        "current": {
            "first_lesson_no": student.first_lesson_no,
            "last_lesson_no": student.last_lesson_no,
        },
        "proposed": {
            "first_lesson_no": first_lesson_no,
            "last_lesson_no": last_lesson_no,
        },
        "exempt_assignments": exempt,
        "restore_assignments": restore,
        "conflicts": conflicts,
        "marked_exempt": marked_exempt,
        "restored_pending": restored_pending,
        "cleared_confirmations": cleared_confirmations,
        "cleared_feedback": cleared_feedback,
    }


async def apply_participation(
    db: AsyncSession,
    student: Student,
    first_lesson_no: int,
    last_lesson_no: int | None,
) -> dict:
    preview = await preview_participation(db, student, first_lesson_no, last_lesson_no)
    if preview["conflicts"]:
        raise ParticipationConflict(preview)

    assignment_ids = [item["id"] for item in preview["exempt_assignments"]]
    if assignment_ids:
        submissions = (
            await db.execute(
                select(Submission).where(
                    Submission.student_id == student.id,
                    Submission.assignment_id.in_(assignment_ids),
                )
            )
        ).scalars().all()
        assignments = (
            await db.execute(select(Assignment).where(Assignment.id.in_(assignment_ids)))
        ).scalars().all()
        graded_at_map = {
            assignment.id: _historical_graded_at(assignment) for assignment in assignments
        }
        for submission in submissions:
            if submission.status == EXEMPT_STATUS:
                continue
            submission.status = EXEMPT_STATUS
            submission.score = None
            submission.rating = ""
            submission.rating_override = ""
            submission.preview_wrong = ""
            submission.graded_at = graded_at_map[submission.assignment_id]
        await db.execute(
            delete(TrackingCompletion).where(
                TrackingCompletion.student_id == student.id,
                TrackingCompletion.assignment_id.in_(assignment_ids),
            )
        )

    feedback_assignment_ids = [
        item["id"] for item in preview["exempt_assignments"] if item["clears_feedback"]
    ]
    if feedback_assignment_ids:
        await db.execute(
            delete(FeedbackSnapshot).where(
                FeedbackSnapshot.student_id == student.id,
                FeedbackSnapshot.assignment_id.in_(feedback_assignment_ids),
            )
        )

    restore_ids = [item["id"] for item in preview["restore_assignments"]]
    if restore_ids:
        submissions = (
            await db.execute(
                select(Submission).where(
                    Submission.student_id == student.id,
                    Submission.assignment_id.in_(restore_ids),
                    Submission.status == EXEMPT_STATUS,
                )
            )
        ).scalars().all()
        for submission in submissions:
            submission.status = "待批改"
            submission.score = None
            submission.rating = ""
            submission.rating_override = ""
            submission.preview_wrong = ""
            submission.graded_at = None

    student.first_lesson_no = first_lesson_no
    student.last_lesson_no = last_lesson_no
    return {
        "student_id": student.id,
        "first_lesson_no": first_lesson_no,
        "last_lesson_no": last_lesson_no,
        "is_transferred": last_lesson_no is not None,
        "marked_exempt": preview["marked_exempt"],
        "restored_pending": preview["restored_pending"],
        "cleared_confirmations": preview["cleared_confirmations"],
        "cleared_feedback": preview["cleared_feedback"],
        "exempt_assignment_ids": assignment_ids,
        "restore_assignment_ids": restore_ids,
    }
