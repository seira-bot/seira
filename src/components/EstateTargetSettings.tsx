import { useEffect, useRef, useState } from "react";
import type { EstateConnectionStatus } from "../../shared/estate-connection";
import type { EstateTarget, EstateTargetStatus } from "../../shared/estate-target";
import { t } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import { api } from "@/state/store";
import { EstateConnectionSettings } from "./EstateConnectionSettings";
import { Segmented, SettingRow, SettingsEmptyRow, SettingsGroup, SettingsRows } from "./SettingsPrimitives";
import { SettingsSkeletonRows } from "./settings/SettingsStates";

const PATH = "/api/estates/target";

/** Where new Estates of a self-hosted server go, for its admins. `connection` is read again whenever it changes. */
export function EstateTargetSettings({ connection }: { connection: EstateConnectionStatus["state"] | null }) {
  const [status, setStatus] = useState<EstateTargetStatus | null>(null);
  const [blocked, setBlocked] = useState<"hidden" | "unread" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Counts what this page asked for. An answer to an older question is not shown. */
  const asked = useRef(0);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const read = async () => {
    const mine = ++asked.current;
    try {
      const next: EstateTargetStatus = await api(PATH);
      if (!alive.current || mine !== asked.current) return;
      setStatus(next);
      setBlocked(null);
    } catch (cause) {
      if (!alive.current || mine !== asked.current) return;
      const code = cause instanceof ApiError ? cause.status : 0;
      // The connection above says who may use this section; an older server has no such route.
      setBlocked(code === 403 || code === 404 ? "hidden" : "unread");
    }
  };
  const connected = connection === "connected";
  useEffect(() => { void read(); }, [connected]);

  const choose = async (target: EstateTarget) => {
    if (busy || target === status?.chosen) return;
    const mine = ++asked.current;
    setBusy(true);
    setError(null);
    try {
      const next: EstateTargetStatus = await api(PATH, { method: "PUT", body: JSON.stringify({ target }) });
      if (alive.current && mine === asked.current) setStatus(next);
    } catch {
      await read();
      if (alive.current) setError(t("estateTarget.failed"));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  if (blocked === "hidden") return null;
  const server = status?.server ?? null;
  const onServer = server && <>
    <span className="break-all">{server.address}</span><br />
    {t(server.audience === "tailnet" ? "estateTarget.tailnet" : "estateTarget.anyone")}
  </>;
  const row = () => {
    if (!status) return null;
    const { link, target, chosen, lost } = status;
    if (server && link && target) {
      return (
        <SettingRow title={t("estateTarget.choose")} subtitle={target === "link" ? t("estateTarget.linkLine") : onServer} message={t("estateTarget.stays")}>
          <Segmented label={t("estateTarget.choose")} value={target} disabled={busy} onChange={(next) => void choose(next)}
            options={[{ value: "server", label: t("estateTarget.server") }, { value: "link", label: t("estateTarget.link") }]} />
        </SettingRow>
      );
    }
    if (!server && !link) return <SettingRow title={t("estateTarget.none")} subtitle={t("estateTarget.noneLine")}>{null}</SettingRow>;
    if (target === null) {
      return (
        <SettingRow title={t(lost ? "estateTarget.lost" : chosen === "link" ? "estateTarget.linkDown" : "estateTarget.serverDown")} subtitle={t(lost ? "estateTarget.lostLine" : "estateTarget.waiting")} message={t("estateTarget.stays")}>
          {server && <button type="button" disabled={busy} onClick={() => void choose("server")} className="ui-button">{t("estateTarget.useServer")}</button>}
          {link && <button type="button" disabled={busy} onClick={() => void choose("link")} className="ui-button">{t("estateTarget.useLink")}</button>}
        </SettingRow>
      );
    }
    return server
      ? <SettingRow title={t("estateTarget.onServer")} subtitle={onServer}>{null}</SettingRow>
      : <SettingRow title={t("estateTarget.onLink")} subtitle={t("estateTarget.linkLine")}>{null}</SettingRow>;
  };
  return (
    <SettingsGroup label={t("estateTarget.title")} block="estates-target">
      <SettingsRows>
        {!status && !blocked && <SettingsSkeletonRows />}
        {blocked === "unread" && (
          <SettingRow title={t("estateTarget.unread")}>
            <button type="button" onClick={() => void read()} className="ui-button">{t("common.tryAgain")}</button>
          </SettingRow>
        )}
        {!blocked && row()}
        {error && <SettingsEmptyRow><span role="alert" className="text-danger">{error}</span></SettingsEmptyRow>}
      </SettingsRows>
    </SettingsGroup>
  );
}

/** The Estates part of Overview: this server's connection, then where new Estates go. */
export function EstatesSettings() {
  const [connection, setConnection] = useState<EstateConnectionStatus["state"] | null>(null);
  return <>
    <EstateConnectionSettings onState={setConnection} />
    <EstateTargetSettings connection={connection} />
  </>;
}
