import { useState } from 'react';
import { Link } from 'react-router-dom';
import { QRCodeSVG } from 'qrcode.react';
import { useApi, useRealtime } from '../hooks';
import { api } from '../api';
import { formatMoney } from '../money';
import { ErrorState, LoadingRows, useAction } from '@/components/kit';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

interface RequestRow {
  id: string;
  name: string;
  status: string;
  decide: boolean;
  details: {
    kind: string;
    date: string;
    note?: string;
    cents: number;
    months: number;
    colleague?: string;
    times?: { start: string; end: string }[];
  };
  installments: { period: string; status: string; cents: number }[];
}
interface Queue {
  me?: string;
  dual: boolean;
  code?: string;
  expires?: string;
  peers: { id: string; name: string }[];
  requests: RequestRow[];
}

export function HrRequests({ admin, currency }: { admin: boolean; currency: string }) {
  const { data, error, reload } = useApi<Queue>('/hr/requests');
  useRealtime((e) => e.type === 'hr.updated' && reload());
  const act = useAction();
  const [kind, setKind] = useState('swap');
  const [busy, setBusy] = useState(false);
  const send = async (path: string, body: object) => {
    setBusy(true);
    const result = await act(() => api.post(path, body), 'Saved');
    if (result) await reload();
    setBusy(false);
    return result;
  };
  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data) return <LoadingRows rows={3} />;
  const select = 'block w-full rounded-xl border bg-background p-2';
  return (
    <div className="grid items-start gap-5 lg:grid-cols-[20rem_1fr]">
      <div className="grid gap-4">
        {data.me && (
          <form
            className="grid gap-3 rounded-2xl border bg-card p-4 text-sm"
            onSubmit={async (event) => {
              event.preventDefault();
              const form = event.currentTarget;
              if (await send('/hr/requests', { ...Object.fromEntries(new FormData(form)), kind })) form.reset();
            }}
          >
            <h2 className="text-lg font-semibold">New request</h2>
            <label>
              Request type
              <select className={select} value={kind} onChange={(e) => setKind(e.target.value)}>
                <option value="swap">Shift swap</option>
                <option value="correction">Attendance correction</option>
                <option value="overtime">Overtime</option>
              </select>
            </label>
            <label>
              Work date
              <Input required type="date" name="date" />
            </label>
            {kind === 'swap' ? (
              <>
                <label>
                  Colleague
                  <select className={select} name="peer" required defaultValue="">
                    <option value="">Select a colleague</option>
                    {data.peers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
                <p>Exchange hours for one shared workday. Your colleague must accept before an admin reviews it.</p>
              </>
            ) : (
              <>
                <label>
                  Times and reason
                  <Input required name="note" maxLength={300} />
                </label>
                <p>Admins review your request here and apply changes in Attendance. Payroll uses recorded hours.</p>
              </>
            )}
            <Button disabled={busy} type="submit">
              Submit request
            </Button>
            <Link className="underline" to="?tab=tools">
              Apply for credit under HR tools
            </Link>
          </form>
        )}
        {admin && (
          <section className="grid gap-3 rounded-2xl border bg-card p-4 text-sm">
            <h2 className="text-lg font-semibold">Office controls</h2>
            <label>
              <input
                type="checkbox"
                disabled={busy}
                checked={data.dual}
                onChange={(e) => send('/hr/options', { dual: e.target.checked })}
              />{' '}
              Require manager then admin approval for leave when a manager is linked
            </label>
            <Button disabled={busy} variant="outline" onClick={() => send('/hr/options', { rotate: true })}>
              Generate site QR
            </Button>
            {data.code && data.expires && (
              <>
                <QRCodeSVG
                  className="mx-auto"
                  size={192}
                  marginSize={4}
                  value={window.location.origin + '/hr#site=' + encodeURIComponent(data.code)}
                />
                <p>
                  Scan with a signed-in phone, then clock in or out. Expires at {new Date(data.expires).toLocaleTimeString()}. Generating a
                  new code invalidates this one.
                </p>
              </>
            )}
          </section>
        )}
      </div>
      <section className="grid min-w-0 gap-3">
        <h2 className="text-lg font-semibold">Requests and repayments</h2>
        {!data.requests.length && <p>No requests yet.</p>}
        {data.requests.map(({ id, name, status, decide, details: d, installments }) => {
          const paid = installments.reduce((sum, i) => sum + (i.status === 'paid' ? i.cents : 0), 0);
          return (
            <article key={id} className="grid gap-2 rounded-2xl border bg-card p-4 text-sm [overflow-wrap:anywhere]">
              <div className="flex flex-wrap justify-between gap-2">
                <strong>
                  {name} · {d.kind}
                </strong>
                <span className="capitalize">{status}</span>
              </div>
              {d.kind === 'credit' ? (
                <>
                  <p>
                    {formatMoney(d.cents, currency)} over {d.months} months
                  </p>
                  {status === 'approved' && (
                    <p>
                      {formatMoney(paid, currency)} paid · {formatMoney(d.cents - paid, currency)} outstanding
                    </p>
                  )}
                  {installments.map((i) => (
                    <p key={i.period}>
                      {i.period} · {formatMoney(i.cents, currency)} · {i.status}
                    </p>
                  ))}
                </>
              ) : (
                <p>
                  {d.date} · {d.note ?? d.colleague} {d.times?.map((t) => t.start + '–' + t.end).join(' ↔ ')}
                </p>
              )}
              {admin && ['correction', 'overtime'].includes(d.kind) && (
                <Link className="underline" to={d.kind === 'overtime' ? '?tab=attendance&view=overtime' : '?tab=attendance'}>
                  Open attendance
                </Link>
              )}
              {decide && (
                <div className="flex gap-2">
                  <Button disabled={busy} onClick={() => send('/hr/requests/' + id, { approve: true })}>
                    {status === 'invited' ? 'Accept' : 'Approve'}
                  </Button>
                  <Button disabled={busy} variant="outline" onClick={() => send('/hr/requests/' + id, { approve: false })}>
                    Decline
                  </Button>
                </div>
              )}
            </article>
          );
        })}
      </section>
    </div>
  );
}
