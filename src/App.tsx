import React, { useState, useEffect } from 'react';
import { Navbar, NavTab } from './components/Navbar';
import { DashboardOverview } from './components/DashboardOverview';
import { StudentManager } from './components/StudentManager';
import { ScheduleManager } from './components/ScheduleManager';
import { AttendanceTracker } from './components/AttendanceTracker';
import { FeeBillingHub } from './components/FeeBillingHub';
import { StudentProgress } from './components/StudentProgress';
import { ReceiptModal } from './components/ReceiptModal';
import { CenterSettingsModal } from './components/CenterSettingsModal';
import { 
  Student, 
  ClassSession, 
  PaymentRecord, 
  AttendanceRecord, 
  GradeRecord, 
  CenterSettings 
} from './types';
import { 
  loadAppState, 
  saveAppState, 
  exportBackupJson, 
  resetAllToSampleData, 
  AppStateData 
} from './utils/storage';
import { 
  subscribeToRealtimeAppState,
  syncStudentToFirestore,
  removeStudentFromFirestore,
  syncClassToFirestore,
  removeClassFromFirestore,
  syncPaymentToFirestore,
  removePaymentFromFirestore,
  syncAttendanceListToFirestore,
  syncGradeToFirestore,
  removeGradeFromFirestore,
  syncSettingsToFirestore,
  resetFirestoreToSampleData,
  clearAllFirestoreData
} from './utils/firebase';
import { CheckCircle2 } from 'lucide-react';

import { formatMonthNameMalay } from './utils/whatsapp';

export default function App() {
  // Application Central State
  const [appState, setAppState] = useState<AppStateData>(() => loadAppState());
  const [activeTab, setActiveTab] = useState<NavTab>('dashboard');
  const [selectedClassForAttendance, setSelectedClassForAttendance] = useState<string | undefined>(undefined);
  
  // Modals
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [activeReceiptModal, setActiveReceiptModal] = useState<{
    payment: PaymentRecord;
    student: Student;
  } | null>(null);

  // Temporary notification toast
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  };

  const [loadedCollections, setLoadedCollections] = useState<Set<string>>(() => new Set());
  const isFirestoreSynced = loadedCollections.has('students') && loadedCollections.has('payments');

  // Real-time Cloud Firestore synchronization across all devices
  useEffect(() => {
    const unsubscribe = subscribeToRealtimeAppState((partialData, sourceCollection) => {
      setAppState(prev => ({
        ...prev,
        ...partialData
      }));
      if (sourceCollection) {
        setLoadedCollections(prev => {
          if (prev.has(sourceCollection)) return prev;
          const next = new Set(prev);
          next.add(sourceCollection);
          return next;
        });
      }
    });
    return () => unsubscribe();
  }, []);

  // Save state to localStorage as secondary offline cache
  useEffect(() => {
    if (!isFirestoreSynced) return;
    saveAppState(appState);
  }, [appState, isFirestoreSynced]);

  // Auto-reactivate students whose resumeMonth has arrived, preserve leave months as 'exempt',
  // and auto-generate monthly fee bills ONLY for the current calendar month
  useEffect(() => {
    if (!isFirestoreSynced || appState.students.length === 0) return;

    const currentCalendarMonth = new Date().toISOString().substring(0, 7);

    const getMonthsBetween = (startYm: string, endExclusiveYm: string): string[] => {
      const result: string[] = [];
      let [y, m] = startYm.split('-').map(Number);
      if (!y || !m) return result;
      let guard = 0;
      while (guard < 36) {
        const ym = `${y}-${String(m).padStart(2, '0')}`;
        if (ym >= endExclusiveYm) break;
        result.push(ym);
        m += 1;
        if (m > 12) {
          m = 1;
          y += 1;
        }
        guard += 1;
      }
      return result;
    };

    // 1. Auto-reactivate students whose planned resumeMonth (e.g. 2027-01) has arrived
    //    AND preserve their leave months (e.g. 2026-12) as 'exempt' so they stay distinguishable from unpaid!
    const studentsToResume = appState.students.filter(
      s => s.status === 'suspended' && s.resumeMonth && currentCalendarMonth >= s.resumeMonth
    );
    if (studentsToResume.length > 0) {
      studentsToResume.forEach(async (student) => {
        const leaveMonths = student.leaveStartMonth && student.resumeMonth
          ? getMonthsBetween(student.leaveStartMonth, student.resumeMonth)
          : [];
        for (const lm of leaveMonths) {
          const existing = appState.payments.find(p => p.studentId === student.id && p.month === lm);
          if (existing && existing.status === 'unpaid' && existing.amountPaid === 0) {
            await syncPaymentToFirestore({
              ...existing,
              amountDue: 0,
              amountPaid: 0,
              status: 'exempt',
              notes: student.leaveReason || 'Cuti sementara (dikecualikan yuran)'
            });
          } else if (!existing) {
            await syncPaymentToFirestore({
              id: `pay-${lm}-${student.id}`,
              receiptNumber: `CUTI-${lm.replace('-', '')}-${student.id.slice(-4).toUpperCase()}`,
              studentId: student.id,
              month: lm,
              amountDue: 0,
              amountPaid: 0,
              paymentMethod: 'DuitNow / Bank Transfer',
              status: 'exempt',
              receivedBy: appState.settings.principalName,
              notes: student.leaveReason || `Cuti sebulan (${formatMonthNameMalay(lm)})`
            });
          }
        }
        await syncStudentToFirestore({
          ...student,
          status: 'active',
          leaveStartMonth: undefined,
          resumeMonth: undefined,
          leaveReason: undefined
        });
      });
      return; // Next snapshot will generate their current month invoice cleanly
    }

    // 2. Auto-generate missing bills ONLY for the current calendar month.
    //    Past months (e.g. Dec 2026 when today is Jan 2027) must never be auto-recreated as unpaid!
    const pendingNewBills: PaymentRecord[] = [];
    const activeEligibleForCurrent = appState.students.filter(student => {
      if (student.monthlyFee <= 0 || student.status !== 'active') return false;
      const regMonth = student.registrationDate && student.registrationDate.length >= 7
        ? student.registrationDate.substring(0, 7)
        : currentCalendarMonth;
      if (currentCalendarMonth < regMonth) return false;
      if (student.exitDate && student.exitDate.length >= 7) {
        const exitMonth = student.exitDate.substring(0, 7);
        if (currentCalendarMonth > exitMonth) return false;
      }
      return true;
    });

    activeEligibleForCurrent.forEach(student => {
      const alreadyExists = appState.payments.some(
        p => p.studentId === student.id && p.month === currentCalendarMonth
      );
      if (!alreadyExists) {
        const seqNum = appState.payments.length + pendingNewBills.length + 1;
        const nextReceiptNum = `${appState.settings.receiptPrefix}-${String(seqNum).padStart(4, '0')}`;
        pendingNewBills.push({
          id: `pay-${currentCalendarMonth}-${student.id}`,
          receiptNumber: nextReceiptNum,
          studentId: student.id,
          month: currentCalendarMonth,
          amountDue: student.monthlyFee,
          amountPaid: 0,
          paymentMethod: 'DuitNow / Bank Transfer',
          status: 'unpaid',
          receivedBy: appState.settings.principalName,
          notes: `Invois yuran bulanan (${formatMonthNameMalay(currentCalendarMonth)})`
        });
      }
    });

    if (pendingNewBills.length > 0) {
      pendingNewBills.forEach(async (bill) => {
        await syncPaymentToFirestore(bill);
      });
    }
  }, [isFirestoreSynced, appState.students, appState.payments, appState.settings]);

  // Handlers: Student
  const handleAddStudent = async (newStudentData: Omit<Student, 'id'>) => {
    const newId = `std-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const newStudent: Student = {
      ...newStudentData,
      id: newId
    };

    const regMonth = newStudent.registrationDate && newStudent.registrationDate.length >= 7
      ? newStudent.registrationDate.substring(0, 7)
      : new Date().toISOString().substring(0, 7);

    if (newStudent.monthlyFee > 0 && newStudent.status === 'active') {
      const receiptNo = `${appState.settings.receiptPrefix}-${String(appState.payments.length + 1).padStart(4, '0')}`;
      const newPayment: PaymentRecord = {
        id: `pay-${regMonth}-${newId}`,
        receiptNumber: receiptNo,
        studentId: newId,
        month: regMonth,
        amountDue: newStudent.monthlyFee,
        amountPaid: 0,
        paymentMethod: 'DuitNow / Bank Transfer',
        status: 'unpaid',
        receivedBy: appState.settings.principalName,
        notes: `Invois pendaftaran bulan mula masuk (${regMonth})`
      };
      await syncPaymentToFirestore(newPayment);
    }

    await syncStudentToFirestore(newStudent);
    showToast(`Pelajar ${newStudent.name} berjaya didaftarkan! (Segera disegerakkan)`);
  };

  const handleUpdateStudent = async (updatedStudent: Student) => {
    await syncStudentToFirestore(updatedStudent);

    // If student is placed on Cuti Sementara (suspended), mark any unpaid invoices for the leave month(s)
    // as 'exempt' (Cuti / Dikecualikan) instead of deleting them so history stays clearly distinguishable
    if (updatedStudent.status === 'suspended') {
      const currentCalendarMonth = new Date().toISOString().substring(0, 7);
      const leaveStart = updatedStudent.leaveStartMonth || currentCalendarMonth;
      const resumeMonth = updatedStudent.resumeMonth;

      const unpaidLeaveInvoices = appState.payments.filter(p => {
        if (p.studentId !== updatedStudent.id) return false;
        if (p.status !== 'unpaid' || p.amountPaid > 0) return false;
        if (p.month < leaveStart) return false;
        if (resumeMonth && p.month >= resumeMonth) return false;
        return true;
      });

      const leaveNote = updatedStudent.leaveReason
        ? `Cuti sementara: ${updatedStudent.leaveReason}`
        : `Cuti sementara (${formatMonthNameMalay(leaveStart)})`;

      if (unpaidLeaveInvoices.length > 0) {
        for (const inv of unpaidLeaveInvoices) {
          await syncPaymentToFirestore({
            ...inv,
            amountDue: 0,
            amountPaid: 0,
            status: 'exempt',
            notes: leaveNote
          });
        }
        showToast(
          `${updatedStudent.name} ditandakan Cuti Sementara. ${unpaidLeaveInvoices.length} rekod yuran ditukar ke status Cuti / Dikecualikan.`
        );
        return;
      }

      // If no invoice existed yet for leaveStart, create an explicit exempt record so it shows up clearly in that month
      const hasStartRecord = appState.payments.some(
        p => p.studentId === updatedStudent.id && p.month === leaveStart
      );
      if (!hasStartRecord) {
        await syncPaymentToFirestore({
          id: `pay-${leaveStart}-${updatedStudent.id}`,
          receiptNumber: `CUTI-${leaveStart.replace('-', '')}-${updatedStudent.id.slice(-4).toUpperCase()}`,
          studentId: updatedStudent.id,
          month: leaveStart,
          amountDue: 0,
          amountPaid: 0,
          paymentMethod: 'DuitNow / Bank Transfer',
          status: 'exempt',
          receivedBy: appState.settings.principalName,
          notes: leaveNote
        });
        showToast(
          `${updatedStudent.name} ditandakan Cuti Sementara untuk ${formatMonthNameMalay(leaveStart)} (Dikecualikan yuran).`
        );
        return;
      }
    }

    showToast(`Maklumat ${updatedStudent.name} telah dikemaskini.`);
  };

  const handleDeleteStudent = async (id: string) => {
    const relatedPayments = appState.payments.filter(p => p.studentId === id);
    for (const p of relatedPayments) {
      await removePaymentFromFirestore(p.id);
    }
    await removeStudentFromFirestore(id);
    showToast('Rekod pelajar dan invois berkaitan telah dipadam.');
  };

  // Handlers: Class Session
  const handleAddClass = async (newClassData: Omit<ClassSession, 'id'>) => {
    const newClass: ClassSession = {
      ...newClassData,
      id: `cls-${Date.now()}`
    };
    await syncClassToFirestore(newClass);
    showToast(`Sesi kelas ${newClass.subject} berjaya ditambah.`);
  };

  const handleUpdateClass = async (updatedClass: ClassSession) => {
    await syncClassToFirestore(updatedClass);
    showToast(`Jadual kelas ${updatedClass.subject} dikemaskini.`);
  };

  const handleDeleteClass = async (id: string) => {
    await removeClassFromFirestore(id);
    showToast('Sesi kelas telah dipadam dari jadual.');
  };

  // Handlers: Attendance
  const handleSaveAttendance = async (newAttendanceList: AttendanceRecord[]) => {
    await syncAttendanceListToFirestore(newAttendanceList);
    showToast('Rekod kehadiran sesi berjaya disimpan ke cloud.');
  };

  const handleTriggerTakeAttendance = (classId: string) => {
    setSelectedClassForAttendance(classId);
    setActiveTab('attendance');
  };

  // Handlers: Payments
  const handleUpdatePayment = async (updatedPayment: PaymentRecord) => {
    await syncPaymentToFirestore(updatedPayment);
    showToast(`Bayaran resit ${updatedPayment.receiptNumber} berjaya direkod.`);
  };

  const handleAddPayment = async (newPaymentData: Omit<PaymentRecord, 'id'>) => {
    const deterministicId = `pay-${newPaymentData.month}-${newPaymentData.studentId}`;
    const alreadyExistsWithId = appState.payments.some(p => p.id === deterministicId);
    const uniqueId = alreadyExistsWithId
      ? `${deterministicId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      : deterministicId;
    const newPayment: PaymentRecord = {
      ...newPaymentData,
      id: uniqueId
    };
    await syncPaymentToFirestore(newPayment);
  };

  const handleDeletePayment = async (paymentId: string) => {
    await removePaymentFromFirestore(paymentId);
    showToast('Rekod invois bayaran telah dipadam.');
  };

  const handleViewReceipt = (payment: PaymentRecord, student: Student) => {
    setActiveReceiptModal({ payment, student });
  };

  // Handlers: Grades
  const handleAddGrade = async (newGradeData: Omit<GradeRecord, 'id'>) => {
    const newGrade: GradeRecord = {
      ...newGradeData,
      id: `grd-${Date.now()}`
    };
    await syncGradeToFirestore(newGrade);
    showToast('Rekod markah ujian berjaya disimpan.');
  };

  const handleDeleteGrade = async (id: string) => {
    await removeGradeFromFirestore(id);
    showToast('Rekod markah telah dipadam.');
  };

  // Handlers: Center Settings & Backup
  const handleSaveSettings = async (newSettings: CenterSettings) => {
    await syncSettingsToFirestore(newSettings);
    showToast('Tetapan pusat tuisyen dikemaskini secara masa nyata.');
  };

  const handleExportBackup = () => {
    exportBackupJson(appState);
    showToast('Fail sandaran JSON telah dimuat turun.');
  };

  const handleRestoreBackup = (restoredData: AppStateData) => {
    setAppState(restoredData);
    showToast('Data sistem berjaya dipulihkan.');
  };

  const handleResetSampleData = async () => {
    await resetFirestoreToSampleData();
    showToast('Semua rekod telah ditetapkan semula ke data contoh (Cloud).');
  };

  const handleClearAllData = async () => {
    await clearAllFirestoreData();
    showToast('Semua data contoh telah dipadam. Anda boleh mula memasukkan data sendiri!');
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-100 via-indigo-50/50 to-blue-50/80 text-slate-800 flex flex-col font-sans relative overflow-x-hidden">
      
      {/* Glassy Ambient Mesh Gradient Background Orbs */}
      <div className="fixed inset-0 pointer-events-none overflow-hidden z-0 no-print">
        <div className="absolute -top-32 -left-20 w-96 h-96 bg-indigo-400/20 rounded-full blur-3xl" />
        <div className="absolute top-1/3 -right-20 w-96 h-96 bg-blue-400/20 rounded-full blur-3xl" />
        <div className="absolute -bottom-32 left-1/4 w-96 h-96 bg-purple-400/15 rounded-full blur-3xl" />
      </div>

      {/* Sticky Frosted Glass Top Navigation Bar */}
      <div className="relative z-40">
        <Navbar
          activeTab={activeTab}
          setActiveTab={setActiveTab}
          openSettingsModal={() => setIsSettingsOpen(true)}
          centerName={appState.settings.centerName}
          onExportBackup={handleExportBackup}
        />
      </div>

      {/* Main Content Area */}
      <main className="relative z-10 flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6">
        
        {/* Floating Glassy Feedback Toast */}
        {toastMessage && (
          <div className="fixed bottom-6 right-6 z-50 bg-slate-900/90 text-white backdrop-blur-md text-xs px-4 py-3 rounded-2xl shadow-2xl flex items-center gap-2 border border-slate-700/80 animate-in fade-in slide-in-from-bottom-3 duration-200">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span className="font-medium">{toastMessage}</span>
          </div>
        )}

        {/* Dynamic Tab Views */}
        {activeTab === 'dashboard' && (
          <DashboardOverview
            students={appState.students}
            classes={appState.classes}
            payments={appState.payments}
            attendance={appState.attendance}
            settings={appState.settings}
            setActiveTab={setActiveTab}
            onTakeAttendance={handleTriggerTakeAttendance}
            onViewReceipt={handleViewReceipt}
          />
        )}

        {activeTab === 'students' && (
          <StudentManager
            students={appState.students}
            classes={appState.classes}
            payments={appState.payments}
            attendance={appState.attendance}
            grades={appState.grades}
            settings={appState.settings}
            onAddStudent={handleAddStudent}
            onUpdateStudent={handleUpdateStudent}
            onDeleteStudent={handleDeleteStudent}
          />
        )}

        {activeTab === 'schedule' && (
          <ScheduleManager
            classes={appState.classes}
            students={appState.students}
            onAddClass={handleAddClass}
            onUpdateClass={handleUpdateClass}
            onDeleteClass={handleDeleteClass}
            onTakeAttendance={handleTriggerTakeAttendance}
          />
        )}

        {activeTab === 'attendance' && (
          <AttendanceTracker
            classes={appState.classes}
            students={appState.students}
            attendance={appState.attendance}
            settings={appState.settings}
            selectedClassId={selectedClassForAttendance}
            onSaveAttendance={handleSaveAttendance}
          />
        )}

        {activeTab === 'fees' && (
          <FeeBillingHub
            payments={appState.payments}
            students={appState.students}
            classes={appState.classes}
            settings={appState.settings}
            onUpdatePayment={handleUpdatePayment}
            onAddPayment={handleAddPayment}
            onDeletePayment={handleDeletePayment}
            onViewReceipt={handleViewReceipt}
            onUpdateStudent={handleUpdateStudent}
          />
        )}

        {activeTab === 'grades' && (
          <StudentProgress
            grades={appState.grades}
            students={appState.students}
            settings={appState.settings}
            onAddGrade={handleAddGrade}
            onDeleteGrade={handleDeleteGrade}
          />
        )}

      </main>

      {/* Glassy Footer with Real-time Sync Indicator */}
      <footer className="no-print relative z-10 glass-panel border-t border-white/60 py-6 text-xs text-slate-500 mt-12">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex flex-col sm:flex-row items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <span className="font-bold text-slate-800 font-heading">e-Tuisyen Pintar</span>
            <span>·</span>
            <span className="text-slate-600 font-medium">{appState.settings.centerName}</span>
            <span className="ml-2 inline-flex items-center gap-1.5 px-2.5 py-0.5 bg-emerald-500/10 text-emerald-700 rounded-full border border-emerald-300/60 font-semibold text-[11px]">
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
              Awan Masa Nyata (Real-time Cloud Sync)
            </span>
          </div>
          <div className="flex items-center gap-4 text-slate-500 font-medium">
            <span>Pendaftaran</span>
            <span>·</span>
            <span>Kehadiran</span>
            <span>·</span>
            <span>Jadual Kelas</span>
            <span>·</span>
            <span>Resit Yuran</span>
            <span>·</span>
            <span>WhatsApp Penjaga</span>
          </div>
        </div>
      </footer>

      {/* Official Printable Receipt Modal */}
      {activeReceiptModal && (
        <ReceiptModal
          payment={activeReceiptModal.payment}
          student={activeReceiptModal.student}
          classes={appState.classes}
          settings={appState.settings}
          onClose={() => setActiveReceiptModal(null)}
        />
      )}

      {/* Center Settings & Backup Modal */}
      {isSettingsOpen && (
        <CenterSettingsModal
          settings={appState.settings}
          onSaveSettings={handleSaveSettings}
          onClose={() => setIsSettingsOpen(false)}
          onExportBackup={handleExportBackup}
          onRestoreBackup={handleRestoreBackup}
          onResetSampleData={handleResetSampleData}
          onClearAllData={handleClearAllData}
        />
      )}

    </div>
  );
}
