-- جداول الحضور والغياب. شغّلها مرة واحدة في Neon > SQL Editor قبل نشر الميزة
-- آمنة: بتضيف جدولين جداد بس، ومابتلمسش أي بيانات موجودة. ولو اتشغلت تاني مابتعملش حاجة
CREATE TABLE IF NOT EXISTS "ClassSession" (
  "id" TEXT NOT NULL,
  "groupId" TEXT NOT NULL,
  "day" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ClassSession_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ClassSession_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "Group" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE TABLE IF NOT EXISTS "Attendance" (
  "sessionId" TEXT NOT NULL,
  "studentId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PRESENT',
  CONSTRAINT "Attendance_pkey" PRIMARY KEY ("sessionId", "studentId"),
  CONSTRAINT "Attendance_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "ClassSession" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "Attendance_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "Student" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "ClassSession_groupId_day_key" ON "ClassSession" ("groupId", "day");
CREATE INDEX IF NOT EXISTS "Attendance_studentId_idx" ON "Attendance" ("studentId");
