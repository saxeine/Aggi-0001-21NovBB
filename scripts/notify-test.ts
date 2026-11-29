/** Toast bus behaviour — no DOM required (window is stubbed). */
import { toast, subscribeToasts, clearToasts, ToastItem } from '../services/notify';

let passed = 0, failed = 0;
const ok = (n: string, c: boolean, d = '') => {
  if (c) { passed++; console.log(`  ✓ ${n}`); }
  else { failed++; console.error(`  ✗ ${n}${d ? ` — ${d}` : ''}`); }
};

// stub window so auto-dismiss timers no-op
(globalThis as any).window = { setTimeout: () => 0, setInterval: () => 0 };

let received: ToastItem[] = [];
const off = subscribeToasts((t) => { received = t; });

console.log('\n\x1b[1mToast bus\x1b[0m');

clearToasts();
toast.success('Saved');
ok('success toast is emitted', received.length === 1 && received[0].tone === 'success');
ok('toast carries message', received[0]?.message === 'Saved');

toast.error('Upload failed', { description: 'Unsupported type' });
ok('second toast appended', received.length === 2);
ok('error tone preserved', received[1]?.tone === 'error');
ok('description preserved', received[1]?.description === 'Unsupported type');

toast.dismiss(received[0].id);
ok('dismiss removes one', received.length === 1 && received[0].tone === 'error');

// cap: a burst must not exceed MAX_VISIBLE (4)
clearToasts();
for (let i = 0; i < 10; i++) toast.info(`msg ${i}`);
ok('burst is capped at 4', received.length === 4, `${received.length}`);
ok('keeps the newest', received[3]?.message === 'msg 9', received[3]?.message);

// unsubscribe stops delivery
const before = received.length;
off();
toast.info('after unsubscribe');
ok('unsubscribe stops delivery', received.length === before);

console.log(`\n${failed === 0 ? '\x1b[32m' : '\x1b[31m'}${passed} passed, ${failed} failed\x1b[0m\n`);
process.exit(failed === 0 ? 0 : 1);
