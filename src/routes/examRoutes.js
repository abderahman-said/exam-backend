const express = require('express');
const router = express.Router();
const examController = require('../controllers/examController');
const { askExamAssistant } = require('../controllers/assistantController');
const { requireAuth, requireTeacher, requireActiveTeacher, requirePaidPlan } = require('../middlewares/auth');
const { requireScanCapacity, requirePaperCapacity } = require('../middlewares/scanLimit');
const { uploadImage } = require('../middlewares/upload');

// مسارات الطالب وولي الأمر العامة (بدون تسجيل دخول)
router.post('/student/join', examController.studentJoinExam);
router.post('/upload-answer-image', uploadImage.single('image'), examController.uploadAnswerImage);
router.post('/attempts/:attemptId/cheat-event', examController.logCheatEvent);
router.post('/attempts/:attemptId/submit', examController.submitExam);
router.post('/attempts/:attemptId/grade-pending', examController.retryAttemptGrading);
router.get('/reports/parent/:attemptId', examController.getParentReport);

// مسارات المعلم المحمية بـ Auth وسعة الباقة
router.post('/ai-grade-essay', requireActiveTeacher, uploadImage.single('answerImage'), examController.aiGradeEssay);
router.post('/ai-grade-paper', requireActiveTeacher, examController.aiGradePaper);
router.post('/ai-extract-questions', requirePaidPlan, uploadImage.single('paperImage'), examController.aiExtractQuestions);
router.post('/ai-check-key', requirePaidPlan, examController.aiCheckKey);
router.patch('/attempts/:attemptId/answers/:answerId', requireAuth, examController.updateStudentAnswerGrade);
router.get('/', requireAuth, examController.getTeacherExams);
router.post('/', requireActiveTeacher, uploadImage.array('paperPages'), examController.createExam);
router.delete('/:id', requireTeacher, examController.deleteExam);
router.get('/paper-accuracy', requireTeacher, examController.getPaperAccuracy);
router.get('/:id', requireAuth, examController.getExamDetails);
router.patch('/:id/schedule', requireAuth, examController.updateExamSchedule);
router.get('/:id/export-excel', requireAuth, examController.exportToExcel);
router.post('/:id/omr-scan', requireActiveTeacher, requireScanCapacity, uploadImage.single('sheetImage'), examController.omrScanSubmit);
router.get('/:id/paper-key', requireTeacher, examController.getPaperKey);
router.patch('/:id/grading-rule', requireTeacher, examController.setGradingRule);
router.post('/:id/grade-paper', requireActiveTeacher, examController.gradeKeyedPaper);
router.post('/:id/papers', requireActiveTeacher, requirePaperCapacity, examController.saveKeyedPaper);
router.post('/:id/grade-pending', requireActiveTeacher, examController.gradePendingAnswers);
router.post('/:id/attempts/:attemptId/reopen', requireAuth, examController.reopenAttempt);
router.post('/:id/approve-suggested', requireAuth, examController.approveSuggestedGrades);
router.post('/:id/assistant', requireActiveTeacher, askExamAssistant);
router.post('/:id/duplicate', requireActiveTeacher, examController.duplicateExam);
router.patch('/:id/questions/:questionId', requireAuth, examController.updateQuestion);
router.post('/:id/questions/:questionId/bonus-full-degree', requireActiveTeacher, examController.distributeQuestionFullDegree);

module.exports = router;
