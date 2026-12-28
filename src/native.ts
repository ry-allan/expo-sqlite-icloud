import { type NativeModule, requireOptionalNativeModule } from 'expo';

export type Place = { container: string; zone: string; account?: string };

/** One row, as it travels. Without data it was deleted. */
export type Item = { item: string; at: number; data: string };

/** What an error has as its `code`. */
export type Trouble =
  /** Somebody deleted what the app keeps in iCloud. */
  | 'Gone'
  /** Somebody reset their encrypted data, and it can't be read any more. */
  | 'Reset'
  /** Too long ago to say what is new since. */
  | 'Expired'
  /** Another device was first. */
  | 'Changed'
  /** Too much at once. */
  | 'TooLarge'
  /** No room in their iCloud. */
  | 'Full'
  /** No connection, or iCloud is busy. */
  | 'Later'
  | 'Unexpected';

declare class ICloudModule extends NativeModule<{ onICloudChange(): void; onICloudAccountChange(): void }> {
  account(place: Place): Promise<string | null>;
  prepare(place: Place): Promise<void>;
  subscribe(place: Place): Promise<void>;
  remove(place: Place): Promise<void>;
  pull(
    place: Place,
    token: string | null,
  ): Promise<{ items: Item[]; token: string; more: boolean; malformed?: number }>;
  push(place: Place, items: Item[]): Promise<void>;
  finish(outcome: 'noData' | 'newData' | 'failed'): Promise<void>;
}

/** Not there on Android and the web. */
export default requireOptionalNativeModule<ICloudModule>('ExpoSqliteIcloud');
