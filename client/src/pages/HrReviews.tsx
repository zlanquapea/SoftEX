import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { useApi, useRealtime } from '../hooks';
import { ErrorState, LoadingRows, useAction } from '@/components/kit';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

interface Review {
  id: string;
  employee_id: string;
  name: string;
  department: string;
  period: string;
  metric: string;
  actual: number;
  target: number;
  feedback: string;
}

export function HrReviews({ admin }: { admin: boolean }) {
  const { data, error, reload } = useApi<{ employees: { id: string; name: string }[]; reviews: Review[] }>('/hr/reviews');
  useRealtime((e) => e.type === 'hr.updated' && reload());
  const act = useAction();
  const [busy, setBusy] = useState(false);
  const [filters, setFilters] = useState({ from: '', to: '', department: '', person: '' });
  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data) return <LoadingRows rows={3} />;
  const rows = data.reviews.filter(
    (r) =>
      (!filters.from || r.period >= filters.from) &&
      (!filters.to || r.period <= filters.to) &&
      r.department.toLowerCase().includes(filters.department.toLowerCase()) &&
      r.name.toLowerCase().includes(filters.person.toLowerCase()),
  );
  const query = new URLSearchParams(filters);
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">Performance reviews</h2>
        <Link className="underline" to="/goals">
          View goals
        </Link>
      </div>
      {!!data.employees.length && (
        <details className="rounded-2xl border bg-card p-4">
          <summary className="cursor-pointer font-medium">Write a review</summary>
          <form
            className="mt-4 grid gap-3 text-sm sm:grid-cols-2"
            onSubmit={async (e) => {
              e.preventDefault();
              const form = e.currentTarget;
              const fields = Object.fromEntries(new FormData(form));
              setBusy(true);
              const result = await act(
                () => api.post('/hr/reviews', { ...fields, target: Number(fields.target), actual: Number(fields.actual) }),
                'Review shared',
              );
              setBusy(false);
              if (result) {
                form.reset();
                reload();
              }
            }}
          >
            <label>
              Employee
              <select name="employeeId" className="block w-full rounded-lg border bg-background p-2" required defaultValue="">
                <option value="">Choose an employee</option>
                {data.employees.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Review month
              <Input name="period" type="month" required />
            </label>
            <label className="sm:col-span-2">
              Performance measure
              <Input name="metric" required maxLength={100} placeholder="e.g. Orders fulfilled" />
            </label>
            <label>
              Target
              <Input name="target" type="number" min="0.01" step="any" required />
            </label>
            <label>
              Actual
              <Input name="actual" type="number" min="0" step="any" required />
            </label>
            <label className="sm:col-span-2">
              Feedback shared with employee
              <Textarea name="feedback" required maxLength={2000} />
            </label>
            <Button disabled={busy}>Publish review</Button>
          </form>
        </details>
      )}
      <div className="grid gap-3 text-sm sm:grid-cols-2 xl:grid-cols-4">
        {(['from', 'to', 'department', 'person'] as const).map((k) => (
          <label className="min-w-0 capitalize" key={k}>
            {k}
            <Input
              type={k === 'from' || k === 'to' ? 'month' : 'search'}
              value={filters[k]}
              onChange={(e) => setFilters({ ...filters, [k]: e.target.value })}
            />
          </label>
        ))}
      </div>
      <div className="flex flex-wrap gap-4 text-sm">
        <a href={`/api/hr/export/reviews?${query}`} className="underline" download>
          Download reviews CSV
        </a>
        {admin && (
          <a href={`/api/hr/export/payroll?${query}`} className="underline" download>
            Download payroll CSV
          </a>
        )}
      </div>
      {!rows.length && <p>No reviews for this selection.</p>}
      {rows.map((r) => (
        <article key={r.id} className="grid gap-2 rounded-2xl border bg-card p-4">
          <strong>
            {r.name} · {r.period}
          </strong>
          <p>
            {r.metric} · {r.actual} of {r.target}
          </p>
          <progress className="w-full accent-teal-500" max={r.target} value={r.actual} />
          <p className="whitespace-pre-wrap break-words text-sm">{r.feedback}</p>
        </article>
      ))}
    </div>
  );
}
