// Replacements for Expo, the phone lifecycle, and native callbacks only.
// Use the application's SQLite schema, transactions, and repository operations.
import { DatabaseSync } from 'node:sqlite';

let db;
export async function openDatabaseAsync() {
  db = new DatabaseSync(':memory:');
  return {
    async execAsync(sql) {
      db.exec(sql);
    },
    async runAsync(sql, ...args) {
      return db.prepare(sql).run(...args);
    },
    async getFirstAsync(sql, ...args) {
      return db.prepare(sql).get(...args);
    },
    async getAllAsync(sql, ...args) {
      return db.prepare(sql).all(...args);
    },
    async withExclusiveTransactionAsync(write) {
      db.exec('BEGIN EXCLUSIVE');
      try {
        await write(this);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    async closeAsync() {
      closeDatabase();
    }
  };
}
export function closeDatabase() {
  db?.close();
  db = undefined;
}

const app = new Set();
const listeners = new Set();
const network = new Set();
let transport;
export function installTransport(send) {
  transport = send;
}
export function requestCavalryCloudKit(payload) {
  return transport(payload);
}
export function addCavalryCloudKitListener(handler) {
  listeners.add(handler);
  return { remove: () => listeners.delete(handler) };
}
export function notifyPhone(workbookId) {
  for (const handler of listeners) handler({ reason: 'workbook_changed', workbookId });
}
export const AppState = {
  currentState: 'active',
  addEventListener(type, handler) {
    app.add(handler);
    return { remove: () => app.delete(handler) };
  }
};
export function lifecycle(state) {
  AppState.currentState = state;
  for (const handler of app) handler(state);
}
export function reachability(connected) {
  for (const handler of network) {
    handler({ isConnected: connected, isInternetReachable: connected });
  }
}
export default {
  addEventListener(handler) {
    network.add(handler);
    return () => network.delete(handler);
  }
};
export async function ensureCurrentInstallationSecrets() {}
