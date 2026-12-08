import "./workspace-resize";
import { desktop, type StorageStage } from "../src/desktop";

const calls: string[] = [];
let progress: (stage: StorageStage) => void = () => {};
let rejectMigration: (error: Error) => void = () => {};
let databaseClosed = false;
let syncReads = 0;
const listeners = new Set<() => void>();
const notifySync = () => { for (const listener of listeners) listener(); };
let releaseManualSync: () => void = () => {};
let manualSyncStarted = false;
desktop.syncRun = async () => {
  manualSyncStarted = true;
  return new Promise<void>(resolve => { releaseManualSync = resolve; });
};
Object.assign(window, { releaseManualStorageSync: () => releaseManualSync(), manualStorageSyncStarted: () => manualSyncStarted });
Object.assign(window, { notifyStorageSync: notifySync, storageSyncReads: () => syncReads });
desktop.syncStatus = async () => {
  syncReads++;
  if (databaseClosed) throw { code: "EXIT_PENDING", message: "数据库已关闭，应用正在重启" };
  return { url: "https://sync.example.test/", instanceId: "instance", epoch: "epoch", deviceId: "local", paused: false };
};
desktop.syncActivity = async () => {
  if (databaseClosed) throw { code: "EXIT_PENDING", message: "数据库已关闭，应用正在重启" };
  return { phase: "idle", error: null, lastExchangeAt: 1, hasLocalContent: true, initialized: true, pending: false, incoming: false, issues: 0 };
};
desktop.syncDevices = async () => ({ currentDeviceId: "local", devices: [{ deviceId: "local", name: "测试设备", createdAt: 1, revokedAt: null }] });
desktop.syncConflicts = async () => [];
desktop.syncWake = async () => {};
desktop.onSyncStatusChanged = async callback => { listeners.add(callback); return () => { listeners.delete(callback); }; };
Object.assign(window, { storageCalls: calls, failStorageMigration: () => rejectMigration(new Error("磁盘空间不足，请选择其他目录后重试")) });
desktop.storageStatus = async () => ({ directory: "C:\\原始数据\\workspace", busy: false });
desktop.chooseStorageDirectory = async () => "D:\\创作数据\\微信创作工作台";
desktop.onStorageProgress = async callback => { progress = callback; return () => {}; };
desktop.beginExit = async () => { calls.push("save-and-stop"); };
desktop.cancelExit = async () => { databaseClosed = false; calls.push("resume"); };
desktop.commitStorageMigration = async directory => {
  calls.push(directory);
  databaseClosed = true;
  notifySync();
  progress("copy");
  return new Promise<void>((_resolve, reject) => { rejectMigration = reject; });
};
