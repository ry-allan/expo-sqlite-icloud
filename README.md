# expo-sqlite-icloud

Keeps the tables of an [expo-sqlite](https://docs.expo.dev/versions/latest/sdk/sqlite/) database the same on all of somebody's iPhones and iPads, through their own iCloud. No server, no account to make, and you never see what is in it.

Your database stays in charge. The app reads and writes it as it always did, with or without a connection, and this keeps a copy in step.

- **Any tables.** Triggers in the database notice what changes, so there is nothing to call after a write.
- **Straight away.** Changes are sent a second after they are made, and iOS tells the other devices.
- **Nothing newer is written over.** The last change to a row wins, however long a device was offline. Or your app decides.
- **Private.** Rows are kept in CloudKit's encrypted fields, and the names of records are hashes, so they say nothing either.
- **One schema, for good.** A new table or column needs nothing in the CloudKit console.

iOS only: on Android and the web the state is always `off`, and nothing else happens. It needs Expo SDK 59 and a build of your own: Expo Go can't load it.

## Why records, not files?

Putting a live SQLite file in iCloud Drive risks file-locking errors, corruption while writing, and whole-file conflicts where one device overwrites the other. Syncing individual rows as CloudKit records keeps your database strictly local, merges offline edits row by row (or lets `resolve` decide), keeps payloads in CloudKit's encrypted fields without managing your own keys, and wakes other devices with quiet pushes. A file in iCloud Drive is fine for a manual backup or export; for automatic multi-device sync, use records.

## Set up

```sh
npx expo install expo-sqlite expo-sqlite-icloud
```

```json
{
  "plugins": [["expo-sqlite-icloud", { "container": "iCloud.com.example.app" }]]
}
```

This adds the iCloud and push entitlements and the background mode for quiet notifications. Every build uses CloudKit's production environment, unless you give `"environment": "Development"`. If expo-notifications is in your plugins with a `mode`, check `aps-environment` in what `npx expo prebuild` makes, as the order of the two decides who sets it.

Then, once for each app:

1. In [the developer portal](https://developer.apple.com/account/resources/identifiers/list/cloudContainer) make the container. Under your app's identifier turn on iCloud (with CloudKit) and Push Notifications, and choose the container.
2. In [the CloudKit console](https://icloud.developer.apple.com/) make a management token under your account's settings, and put in the schema:

   ```sh
   xcrun cktool save-token --type management
   xcrun cktool import-schema --team-id TEAM --container-id iCloud.com.example.app --environment development --file node_modules/expo-sqlite-icloud/icloud.ckdb
   ```

   Is there already something in your container? The file replaces the schema, so don't import it as it is: `xcrun cktool export-schema` what you have, add the `Item` record type from `icloud.ckdb`, and import the result.

3. In the console choose **Deploy Schema Changes**. Until then nothing syncs, except in a build with the `Development` environment.

## Use

```ts
import { openDatabaseSync } from 'expo-sqlite';
import { createCloudSync, useCloudState } from 'expo-sqlite-icloud';

const db = openDatabaseSync('notes.db', { enableChangeListener: true });
db.execSync('CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, text TEXT NOT NULL)');

export const cloud = createCloudSync({
  database: db,
  container: 'iCloud.com.example.app',
  tables: { notes: { key: ['id'] } },
  onReceive: (tables) => {
    /* Read them again. */
  },
});
```

```tsx
export default function RootLayout() {
  useEffect(() => cloud.start(), []);
  const state = useCloudState(cloud);
  // …
}
```

### Options

|             |                                                                                                                                                                 |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `database`  | Opened with `enableChangeListener: true`. Without it changes are sent when the app opens or closes. Make its tables, and change them, before `createCloudSync`. |
| `container` | As in the plugin.                                                                                                                                               |
| `zone`      | What it is kept under in the container. Use a separate SQLite database for each zone.                                                                           |
| `tables`    | For each table its `key`: the columns of its primary key or another unique index. `only: { column: [values] }` leaves out the other rows.                       |
| `resolve`   | Decides between two versions of a row, see below.                                                                                                               |
| `onReceive` | Called with the names of the tables that other devices changed.                                                                                                 |
| `onError`   | For sync errors outside ordinary connection and account issues. Messages contain no row data.                                                                   |

### What you get

|                                                     |                                                                                                                                                             |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start()`                                           | Syncs now, when the app opens or closes, after changes and when iOS says so. Gives back what stops it.                                                      |
| `sync()`                                            | Syncs now. It never throws.                                                                                                                                 |
| `setEnabled(on)`                                    | Remembered. Off leaves both the device and iCloud as they are.                                                                                              |
| `deleteCopy({ requireAccount: true })`              | Deletes the iCloud copy and turns sync off on every device. Local rows stay. With `requireAccount: true`, rejects when signed out or iCloud is unsupported. |
| `getDiagnostic()`, `useCloudDiagnostic(cloud)`      | A short support code for the last unsuccessful sync (no account or row data), or `null`.                                                                    |
| `getState()`, `subscribe()`, `useCloudState(cloud)` | One of these:                                                                                                                                               |

| State       |                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------- |
| `checking`  | Hasn't heard from iCloud yet since the app opened.                                                            |
| `synced`    | Both have the same.                                                                                           |
| `signedOut` | Nobody is signed in to iCloud.                                                                                |
| `waiting`   | iCloud can't be reached. It tries again by itself.                                                            |
| `full`      | There is no room in their iCloud. It tries again by itself.                                                   |
| `off`       | Turned off, or somebody deleted the app's data in Settings → iCloud. It isn't put back until they turn it on. |

### Two versions of a row

The last change wins, for the whole row. `resolve` can say otherwise. It is asked about every row from another device that differs from the one here:

```ts
resolve({ table, key, mine, theirs, mineIs, newer }) {
  // The earliest day anywhere.
  if (table === 'settings' && mine && theirs) return mine.value < theirs.value ? 'mine' : 'theirs';
  // Both, where two devices wrote something apart.
  if (table === 'notes' && mine && theirs && mineIs !== 'synced') return { ...theirs, text: `${theirs.text}\n${mine.text}` };
}
```

- `mine` or `theirs` is `null` when there is no such row on that side.
- `mineIs` is `synced` when nothing was changed here, so theirs only follows on from it; `changed` when both were; and `unknown` when this device has never compared the row, as when it first meets an iCloud that has something.
- `newer` says whether the change here is the later one.

Return `'mine'`, `'theirs'`, a row made of both, or nothing for the usual: the last change, or iCloud's where it is `unknown`. It has to come to the same answer on every device, or they will go on correcting each other.

## Good to know

- **Keys have to differ between devices.** Use random text, not `AUTOINCREMENT`, or two new rows become one.
- **Foreign keys.** With foreign keys enabled, changes that would leave a broken reference wait until related changes arrive. Cascading deletes on the source device are sent as individual row deletions.
- **A row that can't be put in**, such as when another has its unique value, is kept aside, told to `onError` once and tried again each time. Everything else goes on.
- **Your own transactions**: it waits for one that is open on the same connection. While it puts rows in, for a moment, a write you make with `runAsync` is part of its transaction, and doesn't cascade. Writes with `runSync` can't get in between.
- **Clocks**: a change made after hearing of another always counts as later than it. Between devices that are both offline it is their clocks that decide.
- **Deleted rows** leave an empty record behind, so that a device that was away hears of it.
- **Blobs** can't be synced: a `BLOB` column is refused, and a blob in another column left out. A row has to stay under about 1 MB, and whole numbers under 2⁵³.
- **`INSERT OR REPLACE`** that replaces a row with _another_ key, because of a second unique index, isn't noticed as a delete unless `PRAGMA recursive_triggers` is on.
- **Another Apple Account** on the same device gets everything that is on the device.
- **A new table or column** works by itself: the app asks for everything once more. An older version of the app ignores what it doesn't know, and what it leaves out is added again by the others.
- **A row that stops matching `only`** stays here. This device removes the shared copy when it syncs, including stale edits from other devices. To share it again, make it match `only` on this device.
- **In the background** iOS decides when to pass on a quiet notification, and doesn't to an app somebody has swiped away. The app always looks when it opens.
- It keeps four small tables and some triggers, whose names begin with `_icloud_`.
- A simulator syncs once it is signed in to iCloud, but gets no quiet notifications from others: it looks when the app opens.

## Licence

MIT © Ryan Allan

## Testing

Run `pnpm test` for the SQLite suite, `pnpm test:oracle` for the privacy oracle and its gap report, and `pnpm test:swift` on macOS for the native CloudKit record tests.
