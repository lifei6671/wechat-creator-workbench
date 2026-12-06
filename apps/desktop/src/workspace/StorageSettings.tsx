import { useEffect, useRef, useState } from "react";
import { Button, Dialog } from "@radix-ui/themes";
import { FolderInput, LoaderCircle } from "lucide-react";
import { desktop, errorMessage, type StorageStage, type StorageStatus } from "../desktop";
import { ActionError, useButtonFeedback } from "../button-feedback";
import "../styles/storage-settings.css";

const stages: Record<StorageStage, string> = {
  wait: "正在等待后台任务结束…",
  copy: "正在迁移数据库和素材…",
  verify: "正在校验迁移数据…",
  restart: "正在重启工作台…",
};

export function StorageSettings({ blocked = false, onMigrate }: {
  blocked?: boolean;
  onMigrate(directory: string): Promise<void>;
}) {
  const [status, setStatus] = useState<StorageStatus>();
  const [destination, setDestination] = useState<string>();
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [migrating, setMigrating] = useState(false);
  const [stage, setStage] = useState<StorageStage>();
  const busy = useRef(false);
  const buttons = useButtonFeedback();
  const disabled = blocked || migrating || status?.busy === true;

  useEffect(() => {
    let live = true;
    const subscription = desktop.onStorageProgress(value => { if (live) setStage(value); });
    void Promise.all([desktop.storageStatus(), subscription]).then(([current]) => {
      if (live) setStatus(current);
    }, failure => { if (live) setError(errorMessage(failure)); });
    return () => { live = false; void subscription.then(unlisten => unlisten(), () => {}); };
  }, []);

  async function choose() {
    if (disabled || !buttons.start("choose")) return;
    setError("");
    try {
      const selected = await desktop.chooseStorageDirectory();
      if (selected) setDestination(selected);
      buttons.finish("choose", selected ? true : undefined);
    } catch (failure) {
      buttons.finish("choose", false);
      setError(errorMessage(failure));
    }
  }

  async function migrate() {
    if (disabled || busy.current || !destination || !buttons.start("migrate")) return;
    busy.current = true;
    setConfirm(false);
    setMigrating(true);
    setStage(undefined);
    setError("");
    try {
      await onMigrate(destination);
    } catch (failure) {
      buttons.finish("migrate", false);
      setError(errorMessage(failure));
      setMigrating(false);
      busy.current = false;
    }
  }

  return <div className="settings-card storage-settings" aria-busy={migrating || undefined}>
    <div className="storage-current-row">
      <div><div className="storage-label">当前目录</div><div className="storage-path">{status?.directory ?? (error ? "" : "正在读取…")}</div></div>
      <Button variant="soft" color="gray" {...buttons.props("choose", disabled || !status)} onClick={() => { void choose(); }}>
        {buttons.icon("choose", <FolderInput size={15} />)}
        {buttons.label("choose", "选择目录", "已选择")}
      </Button>
    </div>
    {destination && <div className="storage-destination">
      <div className="storage-label">新目录</div><div className="storage-path">{destination}</div>
      <p className="setting-hint">将在所选目录内自动创建“微信创作工作台”文件夹。</p>
      <div id="storage-migration-progress" className="storage-progress-slot" tabIndex={-1} role="status" aria-live="polite">
        {migrating && <><div className="storage-progress-text"><LoaderCircle size={15} className="storage-spinner" />{stage ? stages[stage] : "正在保存当前内容…"}</div>
          <div className="storage-progress-track" role="progressbar" aria-label="迁移本地数据" />
          <p className="setting-hint">迁移期间无法更改目录或使用工作区，请勿退出应用。</p></>}
      </div>
      <div className="storage-actions">
        <Button variant="soft" color="gray" disabled={disabled} onClick={() => { setDestination(undefined); setError(""); }}>取消</Button>
        <Button id="storage-migrate-trigger" {...buttons.props("migrate", disabled || buttons.status("choose") === "pending")} onClick={() => setConfirm(true)}>
          {buttons.label("migrate", migrating ? "迁移中…" : "迁移并重启", "迁移并重启", "迁移失败")}
        </Button>
      </div>
    </div>}
    <ActionError error={error} />
    <Dialog.Root open={confirm} onOpenChange={setConfirm}>
      <Dialog.Content maxWidth="440px" onOpenAutoFocus={event => { event.preventDefault(); document.getElementById("storage-confirm-cancel")?.focus(); }}
        onCloseAutoFocus={event => { event.preventDefault(); document.getElementById(busy.current ? "storage-migration-progress" : "storage-migrate-trigger")?.focus(); }}>
        <Dialog.Title>迁移本地数据？</Dialog.Title>
        <Dialog.Description>将数据库和本地素材迁移到新目录，完成后自动重启工作台。迁移期间暂停编辑，无法再次更改目录。</Dialog.Description>
        <p className="storage-path">{destination}</p>
        <div className="dialog-actions">
          <Dialog.Close><Button id="storage-confirm-cancel" variant="soft" color="gray">取消</Button></Dialog.Close>
          <Button disabled={disabled} onClick={() => { void migrate(); }}>迁移并重启</Button>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  </div>;
}
