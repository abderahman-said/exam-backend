const { Readable } = require('stream');
const { normalizePhone } = require('./phone');
const { fileError } = require('./files');

// Excel بيشيل الصفر اللي في أول الموبايل لو الخانة رقم، و normalizePhone بيرجّعه
const readPhone = (cell) => {
  const digits = normalizePhone(cell?.text).replace(/[^0-9]/g, '');
  return digits.length >= 8 ? digits : '';
};

// نوع العمود من عنوانه: "name" | "parent" | "student" | "phone" (موبايل من غير تحديد صاحبه)
function columnKind(title) {
  const text = String(title || '').toLowerCase().trim();
  if (/ولي|ولى|parent|guardian|father|mother/.test(text)) return /اسم|name/.test(text) ? null : 'parent';
  if (/موبايل|هاتف|تليفون|تلفون|واتس|phone|mobile|whats|tel/.test(text)) return /طالب|student/.test(text) ? 'student' : 'phone';
  if (/اسم|name/.test(text)) return 'name';
  if (/رقم|number|no\./.test(text)) return /طالب|student/.test(text) ? 'student' : null;
  if (/طالب|student/.test(text)) return 'name';
  return null;
}

// من غير عناوين: الاسم، رقم ولي الأمر، رقم الطالب
const DEFAULT_COLUMNS = { name: 1, parent: 2, student: 3 };

function readColumns(row) {
  const columns = {};
  let hasPhone = false;
  row.eachCell((cell, col) => {
    if (readPhone(cell)) hasPhone = true;
    const kind = columnKind(cell.text);
    if (kind && !columns[kind]) columns[kind] = col;
  });
  // صف فيه رقم موبايل يبقى طالب، مش عناوين
  if (hasPhone || Object.keys(columns).length === 0) return null;
  const parent = columns.parent || columns.phone;
  if (!columns.name && !parent && !columns.student) return null;
  const taken = [parent, columns.student].filter(Boolean);
  return {
    name: columns.name || (taken.includes(1) ? 2 : 1),
    parent: parent || (columns.student ? null : DEFAULT_COLUMNS.parent),
    student: columns.student || null
  };
}

// Excel العربي ممكن يحفظ csv بترميز ويندوز، ويفصل الأعمدة بفاصلة منقوطة
function readCsv(workbook, buffer) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    text = new TextDecoder('windows-1256').decode(buffer);
  }
  const firstLine = text.split('\n', 1)[0];
  const delimiter = [',', ';', '\t'].reduce((best, d) => (firstLine.split(d).length > firstLine.split(best).length ? d : best));
  // من غير map، القارئ بيحوّل 01012345678 لرقم ويضيّع الصفر
  return workbook.csv.read(Readable.from([text]), { map: value => value, parserOptions: { delimiter } });
}

/** الطلاب من ملف Excel أو CSV: [{ name, parentPhone, studentPhone }] */
async function readStudentSheet({ buffer, originalname }) {
  const name = originalname.toLowerCase();
  if (name.endsWith('.xls')) {
    throw fileError('ملفات xls القديمة مش مدعومة. افتح الملف في Excel واحفظه «xlsx» وارفعه تاني.');
  }

  const ExcelJS = require('exceljs'); // تقيلة، فبتتحمّل وقت الحاجة بس
  const workbook = new ExcelJS.Workbook();
  try {
    if (name.endsWith('.csv')) await readCsv(workbook, buffer);
    else await workbook.xlsx.load(buffer);
  } catch (err) {
    console.error('Read student sheet failed:', err.message);
    throw fileError('الملف مافتحش. اتأكد إنه ملف Excel سليم (xlsx أو csv).');
  }

  const worksheet = workbook.worksheets[0];
  if (!worksheet) throw fileError('الملف فاضي');

  const students = [];
  let columns = null;
  worksheet.eachRow((row) => {
    if (!columns) {
      const header = readColumns(row);
      if (header) {
        columns = header;
        return;
      }
    }
    const { name: nameCol, parent, student } = columns || DEFAULT_COLUMNS;
    const studentName = String(row.getCell(nameCol).text || '').trim();
    const parentPhone = parent ? readPhone(row.getCell(parent)) : '';
    const studentPhone = student ? readPhone(row.getCell(student)) : '';
    if (studentName && (parentPhone || studentPhone)) {
      students.push({ name: studentName, parentPhone: parentPhone || studentPhone, studentPhone });
    }
  });

  if (students.length === 0) {
    throw fileError('مالقيناش طلاب في الملف. لازم يكون فيه عمود لاسم الطالب وعمود لرقم ولي الأمر.');
  }
  return students;
}

module.exports = { readStudentSheet };
