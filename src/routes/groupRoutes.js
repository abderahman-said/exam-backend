const express = require('express');
const router = express.Router();
const groupController = require('../controllers/groupController');
const { getStudentProfile } = require('../controllers/studentProfileController');
const attendance = require('../controllers/attendanceController');
const { requireTeacher, requirePaidPlan } = require('../middlewares/auth');
const { uploadImage, uploadSheet } = require('../middlewares/upload');

// المسارات العامة (تسجيل الطالب لنفسه وجلب بيانات المجموعة بدون تسجيل دخول)
router.get('/:groupId/public-info', groupController.publicGetGroupInfo);
router.post('/:groupId/self-register', groupController.studentSelfRegister);

// المسارات المحمية للمعلم
router.use(requireTeacher);

router.get('/', groupController.getGroups);
router.post('/', groupController.createGroup);
router.get('/students/:studentId/profile', getStudentProfile);
router.get('/:groupId/attendance', attendance.getAttendance);
router.put('/:groupId/attendance/:day', attendance.saveAttendance);
router.delete('/:groupId/attendance/:day', attendance.deleteAttendance);
router.get('/:id', groupController.getGroupById);
router.post('/:groupId/students', groupController.addStudent);
router.post('/:groupId/students/batch', groupController.addStudentsBatch);
router.post('/:groupId/import-excel', uploadSheet.single('file'), groupController.importStudentsExcel);
router.post('/:groupId/ai-extract-students', requirePaidPlan, uploadImage.single('paperImage'), groupController.aiExtractStudents);
router.get('/:groupId/pending-students', groupController.getPendingStudents);
router.post('/:groupId/students/:studentId/approve', groupController.approveStudent);
router.post('/:groupId/approve-all', groupController.approveAllPendingStudents);
router.patch('/:groupId/students/:studentId', groupController.updateStudent);
router.delete('/:groupId/students/:studentId', groupController.rejectStudent);
router.post('/:groupId/passwords', groupController.resetPasswords);
router.delete('/:groupId/students/:studentId/reject', groupController.rejectStudent);
router.delete('/:id', groupController.deleteGroup);

module.exports = router;
