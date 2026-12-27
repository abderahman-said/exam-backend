-- فهارس بتسرّع لوحة المدرس والطالب مع آلاف الإجابات. شغّلها مرة واحدة في Neon > SQL Editor
-- آمنة: مابتغيّرش أي بيانات، ولو اتشغلت تاني مابتعملش حاجة
CREATE INDEX IF NOT EXISTS "Group_teacherId_idx" ON "Group" ("teacherId");
CREATE INDEX IF NOT EXISTS "Student_groupId_idx" ON "Student" ("groupId");
CREATE INDEX IF NOT EXISTS "Student_phone_idx" ON "Student" ("phone");
CREATE INDEX IF NOT EXISTS "Student_parentPhone_idx" ON "Student" ("parentPhone");
CREATE INDEX IF NOT EXISTS "Student_studentPhone_idx" ON "Student" ("studentPhone");
CREATE INDEX IF NOT EXISTS "Exam_teacherId_idx" ON "Exam" ("teacherId");
CREATE INDEX IF NOT EXISTS "ExamGroup_groupId_idx" ON "ExamGroup" ("groupId");
CREATE INDEX IF NOT EXISTS "Question_examId_idx" ON "Question" ("examId");
CREATE INDEX IF NOT EXISTS "AccessCode_examId_idx" ON "AccessCode" ("examId");
CREATE INDEX IF NOT EXISTS "ExamAttempt_examId_idx" ON "ExamAttempt" ("examId");
CREATE INDEX IF NOT EXISTS "ExamAttempt_studentId_idx" ON "ExamAttempt" ("studentId");
CREATE INDEX IF NOT EXISTS "ExamAttempt_parentPhone_idx" ON "ExamAttempt" ("parentPhone");
CREATE INDEX IF NOT EXISTS "StudentAnswer_attemptId_idx" ON "StudentAnswer" ("attemptId");
CREATE INDEX IF NOT EXISTS "StudentAnswer_questionId_idx" ON "StudentAnswer" ("questionId");
CREATE INDEX IF NOT EXISTS "SubscriptionPayment_teacherId_idx" ON "SubscriptionPayment" ("teacherId");
CREATE INDEX IF NOT EXISTS "AiUsage_teacherId_kind_createdAt_idx" ON "AiUsage" ("teacherId", "kind", "createdAt");
CREATE INDEX IF NOT EXISTS "AiUsage_kind_model_idx" ON "AiUsage" ("kind", "model");
