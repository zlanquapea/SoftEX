import { Stack } from 'expo-router';
import { useState } from 'react';
import { Platform, Switch } from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Local from 'expo-local-authentication';
import * as Location from 'expo-location';
import * as Network from 'expo-network';
import { api, session } from '@/lib/api';
import { useApi, useReloadOnFocus } from '@/lib/hooks';
import { Button, Card, ErrorState, Field, Input, Loading, Muted, Row, Screen, T, useAction } from '@/ui/kit';

interface Clock {
  employee: { name: string } | null;
  open: { clock_in: string } | null;
  forgotten: boolean;
  schedule: { start: string; end: string; days: number[] };
  today: string;
  timezone: string;
}
interface Queue {
  peers: { id: string; name: string }[];
  requests: {
    id: string;
    name: string;
    status: string;
    decide: boolean;
    details: {
      kind: string;
      date?: string;
      note?: string;
      colleague?: string;
      cents?: number;
      months?: number;
      times?: { start: string; end: string }[];
    };
  }[];
}

export default function HR() {
  const clock = useApi<Clock>('/hr/clock');
  const queue = useApi<Queue>('/hr/requests');
  const me = useApi<{ balance: { remaining: number } | null; employee: { id: string } | null }>('/hr/me');
  const pay = useApi<{ payslips: { id: string; period: string; net_cents: number; status: string }[] }>(
    me.data?.employee ? '/hr/employees/' + me.data.employee.id : null,
  );
  const act = useAction();
  useReloadOnFocus(clock.reload);
  useReloadOnFocus(queue.reload);
  const [permission, askCamera] = useCameraPermissions();
  const [scan, setScan] = useState(false);
  const [code, setCode] = useState('');
  const [gps, setGps] = useState(false);
  const [wifi, setWifi] = useState(false);
  const [biometric, setBiometric] = useState(false);
  const [note, setNote] = useState('');
  const [kind, setKind] = useState('correction');
  const [date, setDate] = useState('');
  const [end, setEnd] = useState('');
  const [reason, setReason] = useState('');
  const [peer, setPeer] = useState('');
  const [amount, setAmount] = useState('');
  const [months, setMonths] = useState('3');
  const data = clock.data;
  const onDuty = data?.open && !data.forgotten;
  const punch = () =>
    act(async () => {
      if (wifi) {
        const state = await Network.getNetworkStateAsync();
        if (!state.isConnected || state.type !== Network.NetworkStateType.WIFI) throw new Error('Connect to Wi-Fi to continue.');
      }
      if (biometric) {
        const result = await Local.authenticateAsync({
          promptMessage: 'Confirm attendance',
          disableDeviceFallback: true,
          biometricsSecurityLevel: 'strong',
        });
        if (!result.success) throw new Error('Device authentication failed. No entry saved.');
      }
      let location;
      if (gps) {
        if (!(await Location.requestForegroundPermissionsAsync()).granted)
          throw new Error('Location permission required to share coordinates.');
        const { coords } = await Location.getCurrentPositionAsync({});
        location = { lat: coords.latitude, lng: coords.longitude };
      }
      await api.post('/hr/clock', { action: onDuty ? 'out' : 'in', siteCode: code || undefined, location, note });
      setNote('');
      setCode('');
      setGps(false);
      await clock.reload();
    }, 'Attendance recorded');
  const submit = () =>
    act(async () => {
      if (kind === 'leave') await api.post('/hr/leave', { kind: 'annual', startDate: date, endDate: end || date, reason });
      else if (kind === 'credit') {
        if (!/^\d+(\.\d{1,2})?$/.test(amount)) throw new Error('Check the amount.');
        await api.post('/hr/requests', { kind, cents: Math.round(Number(amount) * 100), months: Number(months) });
      } else await api.post('/hr/requests', { kind, date, peer, note: reason });
      setDate('');
      setEnd('');
      setReason('');
      setAmount('');
      setPeer('');
      await Promise.all([queue.reload(), me.reload()]);
    }, 'Request sent');
  if (clock.error) return <ErrorState error={clock.error} retry={clock.reload} />;
  if (!data) return <Loading />;
  return (
    <>
      <Stack.Screen options={{ title: 'HR and attendance' }} />
      <Screen
        refreshing={clock.refreshing}
        onRefresh={() => {
          clock.refresh();
          queue.reload();
          me.reload();
          pay.reload();
        }}
      >
        {data.employee ? (
          <>
            <Card style={{ gap: 12 }}>
              <T weight="bold">
                {data.employee.name} · {onDuty ? 'Clocked in' : 'Clocked out'}
              </T>
              <Muted>
                {data.today} · {data.schedule.start}–{data.schedule.end} · {data.timezone}
              </Muted>
              <Input value={note} onChangeText={setNote} maxLength={300} placeholder="Note for your manager" />
              <Row>
                <Switch value={gps} onValueChange={setGps} />
                <T>Share GPS with reviewers</T>
              </Row>
              {Platform.OS !== 'web' && (
                <>
                  <Row>
                    <Switch value={wifi} onValueChange={setWifi} />
                    <T>Only clock on Wi-Fi</T>
                  </Row>
                  <Row>
                    <Switch value={biometric} onValueChange={setBiometric} />
                    <T>Use device biometrics</T>
                  </Row>
                  <Muted>
                    Optional device checks for this screen. Any connected Wi-Fi network and any strong biometric enrolled on this phone
                    qualify.
                  </Muted>
                  <Button
                    title={code ? 'Remove scanned code' : scan ? 'Cancel scan' : 'Scan office QR'}
                    onPress={async () => {
                      if (code) {
                        setCode('');
                        return;
                      }
                      if (scan) {
                        setScan(false);
                        return;
                      }
                      if (permission?.granted || (await askCamera()).granted) setScan(true);
                    }}
                  />
                  {scan && (
                    <CameraView
                      style={{ height: 220 }}
                      barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                      onBarcodeScanned={({ data: raw }) => {
                        setScan(false);
                        void act(async () => {
                          const url = new URL(raw);
                          if (
                            url.origin !== new URL(session.server).origin ||
                            url.pathname !== '/hr' ||
                            !/^#site=[a-f0-9-]{36}$/i.test(url.hash)
                          )
                            throw new Error('Use an office code from this server.');
                          setCode(url.hash.slice(6));
                        });
                      }}
                    />
                  )}
                </>
              )}
              <Button title={onDuty ? 'Clock out' : 'Clock in'} variant="primary" disabled={scan} onPress={punch} />
            </Card>
            <Card style={{ gap: 10 }}>
              <T weight="bold">New request</T>
              {me.data?.balance && <Muted>{me.data.balance.remaining} annual leave days remaining</Muted>}
              <Row style={{ flexWrap: 'wrap' }}>
                {['correction', 'overtime', 'swap', 'leave', 'credit'].map((k) => (
                  <Button small key={k} title={k} variant={kind === k ? 'primary' : 'secondary'} onPress={() => setKind(k)} />
                ))}
              </Row>
              {kind === 'credit' ? (
                <>
                  <Field label="Credit amount in workspace currency">
                    <Input keyboardType="decimal-pad" value={amount} onChangeText={setAmount} />
                  </Field>
                  <Field label="Monthly payroll installments (1–60)">
                    <Input keyboardType="number-pad" value={months} onChangeText={setMonths} />
                  </Field>
                  <Muted>Approval starts interest-free repayments on eligible payroll drafts.</Muted>
                </>
              ) : (
                <>
                  <Field label="Date (YYYY-MM-DD)">
                    <Input value={date} onChangeText={setDate} />
                  </Field>
                  {kind === 'leave' && (
                    <Field label="Last day of annual leave">
                      <Input value={end} onChangeText={setEnd} placeholder={date} />
                    </Field>
                  )}
                  {kind === 'swap' ? (
                    queue.data?.peers.map((p) => (
                      <Button key={p.id} title={p.name} variant={peer === p.id ? 'primary' : 'secondary'} onPress={() => setPeer(p.id)} />
                    ))
                  ) : (
                    <Input placeholder="Details and reason" value={reason} onChangeText={setReason} />
                  )}
                </>
              )}
              <Button title="Submit request" onPress={submit} />
            </Card>
            {pay.data?.payslips.map((p) => (
              <Card key={p.id}>
                <T>
                  {p.period} · {p.status} · Net pay {(p.net_cents / 100).toFixed(2)}
                </T>
              </Card>
            ))}
          </>
        ) : (
          <Muted>No linked employee record.</Muted>
        )}
        {queue.error && <ErrorState error={queue.error} retry={queue.reload} />}
        {queue.data?.requests.map((q) => (
          <Card key={q.id}>
            <T weight="bold">
              {q.name} · {q.details.kind} · {q.status}
            </T>
            <Muted>
              {q.details.date} {q.details.note} {q.details.colleague} {q.details.times?.map((t) => t.start + '–' + t.end).join(' ↔ ')}{' '}
              {q.details.cents ? (q.details.cents / 100).toFixed(2) + ' over ' + q.details.months + ' months' : ''}
            </Muted>
            {q.decide && q.status === 'invited' && (
              <Row>
                {[true, false].map((approve) => (
                  <Button
                    key={String(approve)}
                    title={approve ? 'Accept' : 'Decline'}
                    onPress={() =>
                      act(async () => {
                        await api.post('/hr/requests/' + q.id, { approve });
                        await queue.reload();
                      })
                    }
                  />
                ))}
              </Row>
            )}
          </Card>
        ))}
      </Screen>
    </>
  );
}
