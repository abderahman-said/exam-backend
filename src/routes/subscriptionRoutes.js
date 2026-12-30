const express = require('express');
const router = express.Router();
const subscriptionController = require('../controllers/subscriptionController');
const studentPaymentController = require('../controllers/studentPaymentController');
const { requireTeacher } = require('../middlewares/auth');

router.use(requireTeacher);

router.get('/', subscriptionController.getTeacherSubscription);
router.get('/paper-balance', subscriptionController.getPaperBalance);
router.post('/trial', subscriptionController.startTrial);
router.post('/pay', subscriptionController.submitPayment);
router.get('/payments/:id/receipt', subscriptionController.getReceipt);
router.put('/pricing', subscriptionController.updateTeacherPricing);
router.put('/collection-settings', subscriptionController.updateTeacherCollection);

// مصاريف الطلاب
router.get('/student-payments', studentPaymentController.getStudentPayments);
router.get('/student-payments/pending-count', studentPaymentController.getPendingCount);
router.post('/student-payments', studentPaymentController.markStudentPayment);
router.patch('/student-payments/:id', studentPaymentController.reviewStudentPayment);
router.delete('/student-payments/:id', studentPaymentController.unmarkStudentPayment);
router.get('/student-payments/:id/receipt', studentPaymentController.getStudentReceipt);

module.exports = router;
