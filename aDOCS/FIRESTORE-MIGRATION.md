# Firestore migration: enabling owner-scoped rules

`firestore.rules` moved from world-readable/writable collections to
`request.auth.uid`-scoped access. This is the operator checklist.

## Why

The previous rules granted `allow read, write: if true` on `sessions`,
`crypto_holdings`, `stock_holdings`, `forex_holdings`, `settings`,
`user_preferences` and `storyboards`. The Firebase project id and web API key are
shipped in `firebase-applet-config.json` to every visitor, so any of them could
read and overwrite every user's documents.

## What changed in code

| File | Change |
| --- | --- |
| `firestore.rules` | Every collection requires `ownerId == request.auth.uid` |
| `services/storage.ts` | Session writes stamp `ownerId`; session reads are filtered with `where('ownerId','==',uid)` |
| `services/storage.ts` | `saveUserPreference`/`loadUserPreference` are now local-only (no Firestore round-trip) |
| `services/firebase.ts` | `auth` re-export retained so `storage.ts` can read the current uid |

Session reads are filtered client-side because Firestore rejects a query that
would return documents the rules disallow. Without the `where` clause the whole
query fails, not just the disallowed rows.

## Rollout

### 1. Backfill `ownerId` (only if you want to keep existing cloud data)

Documents written before this change have no `ownerId`. Under the new rules they
become unreadable. Local IndexedDB remains the primary store, so users keep their
data on the device they created it on — but cloud sync of old documents stops.

If that's acceptable, skip to step 3.

Otherwise, run this once with the Admin SDK (it bypasses rules):

```js
// backfill-ownerid.mjs — run: node backfill-ownerid.mjs <uid>
import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import serviceAccount from './serviceAccountKey.json' with { type: 'json' };

const OWNER_UID = process.argv[2];
if (!OWNER_UID) throw new Error('pass the uid that should own the legacy data');

initializeApp({ credential: cert(serviceAccount) });
const db = getFirestore();

const COLLECTIONS = [
  'sessions', 'crypto_holdings', 'stock_holdings',
  'forex_holdings', 'settings', 'user_preferences', 'storyboards',
];

for (const name of COLLECTIONS) {
  const snap = await db.collection(name).get();
  let updated = 0;
  const batchSize = 400;
  let batch = db.batch();
  let inBatch = 0;

  for (const doc of snap.docs) {
    if (doc.data().ownerId) continue;
    batch.update(doc.ref, { ownerId: OWNER_UID });
    updated++;
    if (++inBatch >= batchSize) {
      await batch.commit();
      batch = db.batch();
      inBatch = 0;
    }
  }
  if (inBatch) await batch.commit();
  console.log(`${name}: stamped ${updated}/${snap.size}`);
}
```

This assumes a single existing user. If you already have multiple real users in
Firestore, group documents by some other signal before stamping — otherwise every
document ends up owned by one account.

### 2. Test against the emulator

```bash
firebase emulators:start --only firestore
# then, from a browser session signed in anonymously:
#   - write a session            → succeeds
#   - read it back               → succeeds
#   - read another uid's session → denied (permission-denied)
```

The emulator has a rules playground where you can simulate requests without
writing any code.

### 3. Deploy

```bash
firebase deploy --only firestore:rules
```

## Known limitations

- **Anonymous uids are device-scoped.** Clearing site data or switching devices
  means a new uid, so the user loses cloud access to documents from the old uid.
  Migrating to email/Google auth is the durable fix — the rules need no change,
  because they key on `request.auth.uid` rather than the sign-in method.
- **`test/{documentId}` remains world-readable** because `services/firebase.ts`
  uses a connectivity probe at startup. It holds no user data. If you'd rather
  close it, remove the probe and set the rule to `if false`.
- **No `emailVerified` gate.** Anonymous accounts have no email; if you add real
  auth, consider requiring `request.auth.token.email_verified == true` for writes.
