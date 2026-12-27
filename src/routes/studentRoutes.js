const express = require('express');
const router = express.Router();
const studentController = require('../controllers/studentController');
const studentPaymentController = require('../controllers/studentPaymentController');
const { requireStudent, requireAdmin } = require('../middlewares/auth');

router.post('/login', studentController.studentLogin);
router.get('/dashboard', requireStudent, studentController.getStudentDashboard);
router.get('/results/:attemptId', requireStudent, studentController.getMyResult);
router.get('/payments', requireStudent, studentPaymentController.getMyPayments);
router.post('/payments', requireStudent, studentPaymentController.submitMyPayment);
router.get('/payments/:id/receipt', requireStudent, studentPaymentController.getMyReceipt);
router.post('/ai-explain', requireStudent, studentController.aiExplainQuestion);
router.post('/ai-chat', requireStudent, studentController.aiChat);
router.post('/answers/:answerId/appeal', requireStudent, studentController.submitAnswerAppeal);
router.get('/ai-status', requireAdmin, studentController.getAIStatus);
router.post('/ai-config', requireAdmin, studentController.saveAIConfig);

module.exports = router;
