import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Bell,
  CalendarPlus,
  ChartColumn,
  Clock,
  CreditCard,
  DollarSign,
  FilePlus,
  MapPin,
  MessageSquare,
  ScanFace,
  SquareCheck,
  Timer,
  TrendingUp,
  Umbrella,
  type LucideIcon,
} from 'lucide-react';
import { api } from '../api';
import { Button } from '@/components/ui/button';
import { Modal, useAction } from '@/components/kit';
import { Input } from '@/components/ui/input';
import { formatMoney, parseMoney } from '../money';

type Access = { admin: boolean; manager: boolean; employee: boolean; currency: string };
type Tool = [LucideIcon, string, string, string, string | null];

export function HrTools({ admin, manager, employee, currency }: Access) {
  const [planning, setPlanning] = useState(false);
  const report = manager || employee ? '?tab=attendance&view=month' : null;
  const tools: Tool[] = [
    [
      Clock,
      '#00dfb4',
      'Attendance Tracking',
      manager
        ? 'Check arrivals, absences and missed clock-outs in the daily register.'
        : 'Review your clock times and hours worked this month.',
      manager ? '?tab=attendance' : report,
    ],
    [
      DollarSign,
      '#10c794',
      'Payroll Management',
      admin ? 'Prepare payroll, review deductions and issue payslips.' : 'View your payslips and print a copy for your records.',
      admin ? '?tab=payroll' : employee ? '?action=pay' : null,
    ],
    [
      Umbrella,
      '#37caff',
      'Leave Management',
      manager ? 'Review team requests and approve or decline time off.' : 'Choose your dates and send a leave request to your manager.',
      manager ? '?tab=team' : employee ? '?action=leave' : null,
    ],
    [
      CreditCard,
      '#ffb222',
      'Credit System',
      'Calculate installments, apply for credit and track payroll repayments under Requests.',
      'planner',
    ],
    [
      CalendarPlus,
      '#818aff',
      'Shift Scheduling',
      admin
        ? 'Set workdays and regular hours in employee profiles.'
        : 'View your hours on Overview. Request a shift swap with a colleague.',
      admin ? '?tab=people' : employee ? '?tab=requests' : null,
    ],
    [
      Timer,
      '#ff913b',
      'Overtime Management',
      manager ? 'Review extra hours and decide how much overtime to approve.' : 'Check extra time recorded in your monthly report.',
      manager ? '?tab=attendance&view=overtime' : report,
    ],
    [TrendingUp, '#ff516c', 'Staff Performance', 'Review performance measures, share feedback and follow goals.', '?tab=reviews'],
    [Bell, '#b56cff', 'Announcements', 'Choose a workspace channel to share news and follow team updates.', '/channels'],
    [FilePlus, '#19c5bf', 'Document Management', 'Find shared files and organize documents in folders.', '/files'],
    [ChartColumn, '#979cff', 'Reports & Analytics', 'Explore monthly hours, attendance patterns and overtime.', report],
    [SquareCheck, '#24d478', 'Task Management', 'Review assigned work, track due dates and complete tasks.', '/my-work'],
    [MessageSquare, '#02cde4', 'Team Messaging', 'Start a conversation or catch up with colleagues in group chats.', '/chats'],
    [
      ScanFace,
      '#aa76ff',
      'Face Verification',
      'On your phone, open More → HR and attendance and enable device biometrics. Face ID requires a compatible device.',
      null,
    ],
    [
      MapPin,
      '#ff8931',
      'Field & Remote Staff',
      'Share GPS coordinates or add a site note for your manager when you clock in or out.',
      employee ? '?action=field' : null,
    ],
  ];
  return (
    <section
      aria-label="HR tools"
      className="grid grid-cols-1 gap-4 rounded-3xl bg-[#06110f] bg-[radial-gradient(ellipse_at_45%_18%,#063d31,transparent_48%),radial-gradient(ellipse_at_82%_65%,#111b32,transparent_36%)] p-4 sm:grid-cols-2 xl:grid-cols-4"
    >
      {tools.map(([Symbol, accent, title, description, path]) => {
        const content = (
          <>
            <span
              className="mb-4 grid size-12 place-items-center rounded-xl border"
              style={{ color: accent, backgroundColor: accent + '18', borderColor: accent + '48' }}
            >
              <Symbol aria-hidden size={23} />
            </span>
            <span className="block font-heading text-lg font-bold leading-tight text-[#e3ebf3]">{title}</span>
            <span className="mt-3 block text-sm leading-relaxed text-[#a5b5c9]">{description}</span>
          </>
        );
        const card = 'rounded-3xl border border-white/10 bg-white/[.04] p-5 text-left';
        const active =
          card + ' transition-colors hover:border-teal-400/50 hover:bg-white/[.08] focus-visible:outline-2 focus-visible:outline-teal-300';
        if (!path)
          return (
            <div key={title} className={card}>
              {content}
              <span className="mt-3 block text-xs text-slate-300">
                {title === 'Face Verification' ? 'Mobile app' : 'Employee access required'}
              </span>
            </div>
          );
        if (path === 'planner')
          return (
            <button key={title} className={active + ' flex flex-col items-start'} onClick={() => setPlanning(true)}>
              {content}
            </button>
          );
        return (
          <Link key={title} className={active} to={path}>
            {content}
          </Link>
        );
      })}
      {planning && <CreditPlanner employee={employee} currency={currency} close={() => setPlanning(false)} />}
    </section>
  );
}

function CreditPlanner({ employee, currency, close }: { employee: boolean; currency: string; close: () => void }) {
  const act = useAction();
  const [busy, setBusy] = useState(false);
  const [amount, setAmount] = useState('');
  const [term, setTerm] = useState('3');
  const months = Number(term);
  const cents = /^\d{1,10}(\.\d{1,2})?$/.test(amount) ? parseMoney(amount) : null;
  const valid = cents && Number.isInteger(months) && months >= 1 && months <= 60 && cents >= months;
  return (
    <Modal
      open
      onClose={close}
      title="Installment calculator"
      description="Interest-free estimate. After admin approval, deductions start with the next eligible payroll draft."
    >
      <label>
        Amount ({currency})<Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </label>
      <label>
        Months
        <Input type="number" min={1} max={60} value={term} onChange={(e) => setTerm(e.target.value)} />
      </label>
      <output className="block rounded-xl bg-muted p-4">
        {valid && cents
          ? Array.from({ length: months }, (_, i) => (
              <span className="flex justify-between" key={i}>
                Month {i + 1}
                <strong>{formatMoney(Math.floor(cents / months) + Number(i < cents % months), currency)}</strong>
              </span>
            ))
          : 'Enter an amount and a term of 1–60 months, with at least one cent per month.'}
      </output>
      {employee && (
        <Button
          className="mt-3"
          disabled={!valid || busy || (cents ?? 0) > 1e10}
          onClick={async () => {
            setBusy(true);
            if (
              await act(
                () => api.post('/hr/requests', { kind: 'credit', cents, months }),
                'Application sent. Track repayments under Requests.',
              )
            )
              close();
            setBusy(false);
          }}
        >
          Apply for credit
        </Button>
      )}
    </Modal>
  );
}
