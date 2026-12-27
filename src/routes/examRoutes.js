const express = require('express');
const router = express.Router();
const examController = require('../controllers/examController');
const { requireAuth, requireActiveTeacher, requirePaidPlan } = require('../middlewares/auth');
const { requireScanCapacity } = require('../middlewares/scanLimit');
const upload = require('../middlewares/upload');

// مسارات الطالب وولي الأمر العامة (بدون تسجيل دخول)
router.post('/student/join', examController.studentJoinExam);
router.post('/upload-answer-image', upload.single('image'), examController.uploadAnswerImage);
router.post('/attempts/:attemptId/cheat-event', examController.logCheatEvent);
router.post('/attempts/:attemptId/submit', examController.submitExam);
router.get('/reports/parent/:attemptId', examController.getParentReport);

// مسارات المعلم المحمية بـ Auth وسعة الباقة
router.post('/ai-grade-essay', requirePaidPlan, upload.single('answerImage'), examController.aiGradeEssay);
router.post('/ai-extract-questions', requirePaidPlan, upload.single('paperImage'), examController.aiExtractQuestions);
router.patch('/attempts/:attemptId/answers/:answerId', requireAuth, examController.updateStudentAnswerGrade);
router.get('/', requireAuth, examController.getTeacherExams);
router.post('/', requireActiveTeacher, upload.single('pdfFile'), examController.createExam);
router.get('/:id', requireAuth, examController.getExamDetails);
router.patch('/:id/schedule', requireAuth, examController.updateExamSchedule);
router.get('/:id/export-excel', requireAuth, examController.exportToExcel);
router.post('/:id/omr-scan', requireActiveTeacher, requireScanCapacity, upload.single('sheetImage'), examController.omrScanSubmit);
router.post('/:id/duplicate', requireActiveTeacher, examController.duplicateExam);
router.post('/:id/questions/:questionId/bonus-full-degree', requireActiveTeacher, examController.distributeQuestionFullDegree);

module.exports = router;
