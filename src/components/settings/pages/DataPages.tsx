import { t } from "@/lib/i18n";
import { placeListsPeople } from "../../../../shared/people-list";
import { ActivitySection } from "../../ActivitySection";
import { AdminOnly } from "../../AdminOnly";
import { ApprovalHistorySetting } from "../../ApprovalHistorySetting";
import { AttachmentStorageSettings } from "../../AttachmentStorageSettings";
import { AccessOverview } from "../../bot-access/AccessOverview";
import { CloneServerSettings } from "../../CloneServerSettings";
import { CompanyBackupSettings } from "../../CompanyBackupSettings";
import { ImportSettings } from "../../ImportSettings";
import { LinkedAgentsSettings } from "../../LinkedAgentsSettings";
import { PeopleSection } from "../../PeopleSection";
import { ShareComputerCard } from "../../ShareComputerCard";
import { StorageReportSettings } from "../../StorageReport";
import { SettingsGroup, SettingsRows } from "../../SettingsPrimitives";
import { ThreadCleanupSettings } from "../../ThreadCleanupSettings";
import { TrashSettings } from "../../TrashSettings";
import { UsageSection } from "../../UsageSection";
import { VaultSettings } from "../../VaultSettings";
import { WorkspaceBackupSettings } from "../../WorkspaceBackupSettings";
import { WorkspacesSection } from "../../WorkspacesSection";
import { useSettingsShell } from "../settings-shell";
import { MoveSection } from "./PlacePages";

export function VaultPage() {
  return <div data-settings-block="saved" className="flex flex-col gap-6"><VaultSettings /></div>;
}

export function SpendingPage() {
  return <div data-settings-block="summary" className="flex flex-col gap-6"><AdminOnly note="settings.adminOnly.usage"><UsageSection /></AdminOnly></div>;
}

export function ImportExportPage() {
  const { ctx, place, anchor } = useSettingsShell();
  return <AdminOnly>
    <WorkspaceBackupSettings layout={({ importRow, exportRow, checklist }) => <>
      <SettingsGroup label={t("settings.data.bringIn")} block="bring-in">
        <ImportSettings>{importRow}</ImportSettings>
      </SettingsGroup>
      {checklist}
      <SettingsGroup label={t("settings.data.takeOut")} block="take-out">
        <SettingsRows>{exportRow}</SettingsRows>
        <CompanyBackupSettings />
      </SettingsGroup>
      <MoveSection />
      {place.kind === "server" && ctx.admin && !ctx.client && <CloneServerSettings sought={anchor === "clone"} quiet={!ctx.advanced} />}
    </>} />
  </AdminOnly>;
}

export function DataPage() {
  const { ctx } = useSettingsShell();
  const manages = !ctx.team || ctx.admin;
  return <>
    {manages && <SettingsGroup label={t("settings.data.storage")} block="storage">
      <SettingsRows><AttachmentStorageSettings /></SettingsRows>
    </SettingsGroup>}
    {manages && <StorageReportSettings />}
    {manages && ctx.advanced && <><ThreadCleanupSettings /><ApprovalHistorySetting /></>}
    <TrashSettings />
    {!ctx.desktop && ctx.admin && <ActivitySection />}
  </>;
}

export function PeoplePage() {
  const { ctx } = useSettingsShell();
  const members = placeListsPeople(ctx);
  return <>
    {ctx.here && <ShareComputerCard controls={ctx.shareComputer} />}
    {members && <SettingsGroup label={t("settings.people.members")} block="members"><PeopleSection /></SettingsGroup>}
    {members && ctx.admin && <LinkedAgentsSettings />}
    {ctx.team && <SettingsGroup label={t("settings.section.botAccess")} block="bot-access"
      footnote={!ctx.desktop ? t("settings.people.activityIn") : undefined}><AccessOverview /></SettingsGroup>}
  </>;
}

export function InstallationsPage() {
  return <WorkspacesSection />;
}
